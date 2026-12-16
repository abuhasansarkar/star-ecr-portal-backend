/**
 * Danish SAF-T Cash Register digital signature (SKAT "Guideline for implementing digital signature
 * in Digital Cash Registers" v1.5.2).
 *
 * - RSA-SHA512 with a 3072-bit OCES3 organisation certificate, PKCS#1 v1.5 padding, Base64.
 * - Signed when the transaction is completed, inside the same DB transaction as the sale.
 * - One chain per register (registerID); the first transaction of a register uses "0" as the
 *   previous signature. `nr` is one series per CVR (the merchant receipt number).
 * - Signed string (11 fields, ";"):
 *   previous_signature;nr;transID;transType;transDate;transTime;empID;transAmntIn;transAmntEx;registerID;companyIdent
 * - Hashing follows SKAT's reference code and verifier exactly: the SHA-512 digest of the string
 *   is passed to an RSA-SHA512 sign call (so the digest is hashed again inside the signature).
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { env } from "../config/env.js";
import { posRegisters, posTransactions, saftCertificates, user as userTable } from "../db/schema.js";
import { ApiError } from "./ApiError.js";

export const WEB_REGISTER_ID = "WEB";
export const OWNER_EMP_ID = "OWNER";
export const SAFT_TRANS_TYPE = { SALE: "T-SALE", RETURN: "T-RETURN" };
export const SAFT_NO_CVR = "00000000";

const DEV_KEY_DIR = path.resolve(process.cwd(), "storage", "saft-dev-signing");
const COPENHAGEN = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Copenhagen",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** Danish local date (YYYY-MM-DD) and time (HH:MM:SS), daylight saving included, no zone suffix. */
export function danishDateTime(value) {
  const parts = Object.fromEntries(COPENHAGEN.formatToParts(new Date(value)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

/** Amount2decimals for signed fields: absolute value, "." separator, no thousands separator. */
export function saftAbsAmount(ore) {
  return (Math.abs(Number(ore || 0)) / 100).toFixed(2);
}

/** C (credit) for an increase in revenue, D (debit) for a decrease such as a return. */
export function saftAmountType(ore) {
  return Number(ore || 0) < 0 ? "D" : "C";
}

export function buildSaftSignedData(f) {
  return [
    f.previousSignature,
    f.nr,
    f.transID,
    f.transType,
    f.transDate,
    f.transTime,
    f.empID,
    f.transAmntIn,
    f.transAmntEx,
    f.registerID,
    f.companyIdent,
  ].join(";");
}

export function signSaftData(data, privateKey) {
  const digest = crypto.createHash("sha512").update(data, "utf8").digest();
  return crypto.sign("sha512", digest, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }).toString("base64");
}

export function verifySaftSignature(data, signatureB64, publicKey) {
  const digest = crypto.createHash("sha512").update(data, "utf8").digest();
  return crypto.verify(
    "sha512",
    digest,
    { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(signatureB64, "base64")
  );
}

let cachedKey = null;

function assertRsa3072(privateKey, source) {
  if (privateKey.asymmetricKeyType !== "rsa" || (privateKey.asymmetricKeyDetails?.modulusLength || 0) < 3072) {
    throw new Error(`${source}: SAF-T signing needs an RSA key of at least 3072 bits (RSA-SHA512-3072).`);
  }
}

function loadDevelopmentKey() {
  const keyPath = path.join(DEV_KEY_DIR, "dev-signing-key.pem");
  let pem;
  if (fs.existsSync(keyPath)) {
    pem = fs.readFileSync(keyPath, "utf8");
  } else {
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 3072 });
    pem = privateKey.export({ type: "pkcs8", format: "pem" });
    fs.mkdirSync(DEV_KEY_DIR, { recursive: true });
    fs.writeFileSync(keyPath, pem, { mode: 0o600 });
  }
  const privateKey = crypto.createPrivateKey(pem);
  assertRsa3072(privateKey, keyPath);
  const publicKey = crypto.createPublicKey(privateKey);
  const der = publicKey.export({ type: "spki", format: "der" });
  const fingerprint = crypto.createHash("sha256").update(der).digest("hex");
  console.warn(
    "[saft] No SAFT_SIGNING_KEY_PATH/SAFT_SIGNING_CERT_PATH configured: signing with a development key. SKAT will not accept these signatures."
  );
  return {
    privateKey,
    publicKey,
    // No OCES3 certificate exists for a development key: export its public key instead.
    certificatePem: publicKey.export({ type: "spki", format: "pem" }).toString().trim(),
    keyVersion: `DEV-${fingerprint.slice(0, 16)}`,
    fingerprint,
    isDevelopmentKey: true,
  };
}

function loadConfiguredKey() {
  const privateKey = crypto.createPrivateKey({
    key: fs.readFileSync(env.SAFT_SIGNING_KEY_PATH),
    passphrase: env.SAFT_SIGNING_KEY_PASSPHRASE || undefined,
  });
  assertRsa3072(privateKey, env.SAFT_SIGNING_KEY_PATH);
  const certificate = new crypto.X509Certificate(fs.readFileSync(env.SAFT_SIGNING_CERT_PATH));
  if (!certificate.checkPrivateKey(privateKey)) {
    throw new Error("SAFT_SIGNING_CERT_PATH does not belong to the private key in SAFT_SIGNING_KEY_PATH.");
  }
  return {
    validFrom: Date.parse(certificate.validFrom),
    validTo: Date.parse(certificate.validTo),
    privateKey,
    publicKey: certificate.publicKey,
    certificatePem: certificate.toString().trim(),
    keyVersion: (env.SAFT_KEY_VERSION || certificate.serialNumber).slice(0, 50),
    fingerprint: certificate.fingerprint256,
    isDevelopmentKey: false,
  };
}

export function isSaftSigningConfigured(e = env) {
  return Boolean(e.SAFT_SIGNING_KEY_PATH && e.SAFT_SIGNING_CERT_PATH);
}

/** The active signing key. Throws (503) in production when no OCES3 certificate is configured. */
export function getSaftSigningKey() {
  if (cachedKey) return checkSigningWindow(cachedKey);
  if (isSaftSigningConfigured()) {
    cachedKey = loadConfiguredKey();
  } else if (env.NODE_ENV !== "production" || env.SAFT_ALLOW_DEV_SIGNING_KEY) {
    cachedKey = loadDevelopmentKey();
  } else {
    throw new ApiError(
      503,
      "SAF-T signing certificate is not configured (SAFT_SIGNING_KEY_PATH / SAFT_SIGNING_CERT_PATH). Sales cannot be signed."
    );
  }
  return checkSigningWindow(cachedKey);
}

export function checkSigningWindow(key, now = Date.now()) {
  if (!key.isDevelopmentKey && !(key.validFrom <= now && now <= key.validTo)) {
    throw new ApiError(503, "The SAF-T signing certificate is outside its validity period.");
  }
  return key;
}

async function ensureCertificateRow(tx, key) {
  await tx
    .insert(saftCertificates)
    .values({
      keyVersion: key.keyVersion,
      certificatePem: key.certificatePem,
      fingerprint: key.fingerprint,
      isDevelopmentKey: key.isDevelopmentKey,
    })
    .onConflictDoNothing();
}

/** registerID as printed on the receipt: the register's terminal ID, or WEB for the portal terminal. */
export async function resolveSaftRegisterId(executor, merchantId, deviceId) {
  if (!deviceId) return WEB_REGISTER_ID;
  const [register] = await executor
    .select({ terminalId: posRegisters.terminalId })
    .from(posRegisters)
    .where(and(eq(posRegisters.id, deviceId), eq(posRegisters.merchantId, merchantId)))
    .limit(1);
  return register?.terminalId || WEB_REGISTER_ID;
}

/**
 * Signs one transaction and returns the saft_* column values to insert with it. Call inside the
 * DB transaction that inserts the row, after the receipt number is assigned (merchant receipt lock
 * held). `row` needs id, receiptNumber, isTraining, transactionDatetime, staffUserId, deviceId,
 * grossAmountOre, netAmountOre and originalTransactionId.
 */
export async function signPosTransaction(tx, merchantId, row, { key = getSaftSigningKey(), companyIdent } = {}) {
  const registerId = await resolveSaftRegisterId(tx, merchantId, row.deviceId);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('saft_chain:' || ${merchantId} || ':' || ${registerId}))`);

  let cvr = companyIdent;
  if (!cvr) {
    const [merchant] = await tx.select({ cvr: userTable.cvr }).from(userTable).where(eq(userTable.id, merchantId)).limit(1);
    cvr = merchant?.cvr || SAFT_NO_CVR;
  }

  const [previous] = await tx
    .select({ seq: posTransactions.saftChainSeq, signature: posTransactions.saftSignature })
    .from(posTransactions)
    .where(
      and(
        eq(posTransactions.merchantId, merchantId),
        eq(posTransactions.saftRegisterId, registerId),
        isNotNull(posTransactions.saftChainSeq)
      )
    )
    .orderBy(desc(posTransactions.saftChainSeq))
    .limit(1);

  await ensureCertificateRow(tx, key);

  const { date, time } = danishDateTime(row.transactionDatetime);
  const fields = {
    previousSignature: previous?.signature || "0",
    // Training receipts have their own numbering; the prefix keeps nr unique within the journal.
    nr: String(row.receiptNumber),
    transID: row.id,
    transType: row.originalTransactionId ? SAFT_TRANS_TYPE.RETURN : SAFT_TRANS_TYPE.SALE,
    transDate: date,
    transTime: time,
    empID: row.staffUserId || OWNER_EMP_ID,
    transAmntIn: saftAbsAmount(row.grossAmountOre),
    transAmntEx: saftAbsAmount(row.netAmountOre),
    registerID: registerId,
    companyIdent: cvr,
  };
  const signedData = buildSaftSignedData(fields);

  return {
    saftRegisterId: registerId,
    saftChainSeq: (previous?.seq || 0) + 1,
    saftNr: fields.nr,
    saftTransType: fields.transType,
    saftEmpId: fields.empID,
    saftTransDate: date,
    saftTransTime: time,
    saftSignedData: signedData,
    saftSignature: signSaftData(signedData, key.privateKey),
    saftKeyVersion: key.keyVersion,
  };
}
