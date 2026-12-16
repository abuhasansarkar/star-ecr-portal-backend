/**
 * Signature format of the SKAT fiscal records a till signs itself (Topwise T1).
 * Source: topwise-t1-ecr-skat-signing-guide-Postgres_tabels.md.
 *
 * The till signs a pipe-delimited UTF-8 string with SHA256withRSA (or SHA256withECDSA) and sends the
 * Base64 signature; the server rebuilds the same string from the payload and verifies it with the
 * register's certificate. This is separate from utils/saftSignature.js, which signs sales recorded
 * by the server in SKAT's SAF-T format (RSA-SHA512).
 */
import crypto from "crypto";

export const SKAT_GENESIS = "GENESIS";
export const SKAT_ALGORITHMS = { rsa: "SHA256withRSA", ec: "SHA256withECDSA" };

const iso = (value) => new Date(value).toISOString();
const orEmpty = (value) => (value === null || value === undefined ? "" : String(value));

/** TX|cvr|device|seq|receipt|z|type|time|currency|net|vat|gross|LINES:...|PAYMENTS:...|PREV:... */
export function buildCanonicalTransaction(tx, merchantCvr) {
  const lines = [...tx.lines]
    .sort((a, b) => a.lineNumber - b.lineNumber)
    .map((l) =>
      [
        l.lineNumber,
        l.lineType,
        l.productCode,
        l.revenueAccountCode,
        l.quantity,
        l.unitPrice,
        l.taxCode,
        l.vatRate,
        l.discountAmount,
        l.lineNetAmount,
        l.lineVatAmount,
        l.lineGrossAmount,
      ].join(",")
    )
    .join(";");
  const payments = [...tx.payments]
    .sort((a, b) => a.paymentSequence - b.paymentSequence)
    .map((p) =>
      [
        p.paymentSequence,
        p.paymentTypeSaftCode,
        p.currencyCode,
        p.amount,
        p.tenderedAmount,
        p.changeAmount,
        p.roundingAmount,
        orEmpty(p.externalReference),
      ].join(",")
    )
    .join(";");
  return [
    "TX",
    merchantCvr,
    tx.deviceId,
    tx.sequenceNumber,
    tx.receiptNumber,
    tx.zReportNumber,
    tx.transactionType,
    iso(tx.ecrTransactionAt),
    tx.currencyCode,
    tx.totalNetAmount,
    tx.totalVatAmount,
    tx.totalGrossAmount,
    `LINES:${lines}`,
    `PAYMENTS:${payments}`,
    `PREV:${tx.previousSignature}`,
  ].join("|");
}

/** JSON without whitespace and with object keys sorted at every level (by UTF-16 code unit, as Kotlin sorts). */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** EVT|cvr|device|seq|number|type|time|json|PREV:... */
export function buildCanonicalEvent(event, merchantCvr) {
  return [
    "EVT",
    merchantCvr,
    event.deviceId,
    event.eventSequenceNumber,
    event.eventNumberFormatted,
    event.eventType,
    iso(event.ecrEventAt),
    canonicalJson(event.eventPayload),
    `PREV:${event.previousSignature}`,
  ].join("|");
}

/** ZREP|cvr|device|z|number|period start|period end|generated|...counts|...totals|PREV:... */
export function buildCanonicalZReport(z, merchantCvr) {
  return [
    "ZREP",
    merchantCvr,
    z.deviceId,
    z.zReportNumber,
    z.zReportFormatted,
    iso(z.periodStartAt),
    iso(z.periodEndAt),
    iso(z.ecrGeneratedAt),
    orEmpty(z.startTransactionSeq),
    orEmpty(z.endTransactionSeq),
    z.transactionCount,
    z.returnCount,
    z.voidCount,
    z.drawerOpenCount,
    z.periodNetSales,
    z.periodVatSales,
    z.periodGrossSales,
    z.periodGrossReturns,
    z.periodRoundingTotal,
    z.grandTotalGrossSales,
    z.grandTotalGrossReturns,
    z.grandTotalNetCumulative,
    `PREV:${z.previousSignature}`,
  ].join("|");
}

/** Verifies a Base64 signature. ECDSA signatures are DER, as Java's SHA256withECDSA produces them. */
export function verifySkatSignature(canonical, signatureB64, publicKeyPem) {
  try {
    return crypto.verify(
      "sha256",
      Buffer.from(canonical, "utf8"),
      crypto.createPublicKey(publicKeyPem),
      Buffer.from(signatureB64, "base64")
    );
  } catch {
    return false;
  }
}

/** "0A:1B", "0a1b" and "A1B" are the same serial: Java and OpenSSL print it differently. */
export function normalizeSerial(serial) {
  return String(serial || "")
    .replace(/[^0-9a-fA-F]/g, "")
    .toLowerCase()
    .replace(/^0+(?=.)/, "");
}

/** Signature algorithm that belongs to a public key (PEM). */
export function algorithmForKey(publicKeyPem) {
  return SKAT_ALGORITHMS[crypto.createPublicKey(publicKeyPem).asymmetricKeyType];
}

/** Reads the register's X.509 certificate. Throws an Error with a readable message when unusable. */
export function parseSkatCertificate(pem) {
  let certificate;
  try {
    certificate = new crypto.X509Certificate(pem);
  } catch {
    throw new Error("certificatePem is not a valid X.509 certificate in PEM format.");
  }
  const { publicKey } = certificate;
  const type = publicKey.asymmetricKeyType;
  if (!SKAT_ALGORITHMS[type]) throw new Error("The certificate must hold an RSA or elliptic-curve key.");
  if (type === "rsa" && publicKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error("The RSA key in the certificate must be at least 2048 bits.");
  }
  return {
    serialNumber: normalizeSerial(certificate.serialNumber),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString().trim(),
    algorithm: SKAT_ALGORITHMS[type],
    validFrom: new Date(certificate.validFrom),
    validTo: new Date(certificate.validTo),
    subject: certificate.subject,
    issuer: certificate.issuer,
    selfSigned: certificate.subject === certificate.issuer,
    fingerprint: certificate.fingerprint256,
  };
}
