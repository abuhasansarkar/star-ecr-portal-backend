/**
 * Ingestion and checks of SKAT fiscal records signed on the till (tables skat_*).
 *
 * Rules, from starpay-skat-backend-postgres-guide.md:
 * - A receipt, its lines and its payments are stored in one database transaction.
 * - Resending a record (same client id) is safe: it answers ALREADY_SYNCED.
 * - A record whose signature does not verify is refused and reported in skat_fiscal_audit_logs.
 * - A validly signed record is always stored. Gaps or breaks in the chain are reported, not refused.
 */
import { and, asc, desc, eq, getTableColumns, gt, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import {
  branches,
  posRegisters,
  skatElectronicJournal,
  skatFiscalAuditLogs,
  skatTransactionLines,
  skatTransactionPayments,
  skatTransactions,
  skatZReports,
} from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { getRequestActorId } from "../utils/requestContext.js";
import {
  SKAT_GENESIS,
  algorithmForKey,
  buildCanonicalEvent,
  buildCanonicalTransaction,
  buildCanonicalZReport,
  normalizeSerial,
  parseSkatCertificate,
  verifySkatSignature,
} from "../utils/skatSignature.js";

const NO_CVR = "00000000";
const CERTIFICATE_CATEGORIES = ["CERTIFICATE_REGISTERED", "CERTIFICATE_ROTATED"];
const audit = skatFiscalAuditLogs;

const lockDevice = (tx, deviceId) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('skat_device:' || ${deviceId}))`);

// ---------------------------------------------------------------------------
// Checks on the content of a record
// ---------------------------------------------------------------------------

/** "40.0000" as whole ten-thousandths, so sums are exact. */
const units = (value) => BigInt(String(value).replace(".", ""));
const sum = (rows, key) => rows.reduce((total, row) => total + units(row[key]), 0n);
const ROUNDING_TOLERANCE = 100n; // 0.01: VAT may be rounded per line or on the total
const differs = (a, b) => {
  const diff = a - b;
  return (diff < 0n ? -diff : diff) > ROUNDING_TOLERANCE;
};

/**
 * Header totals against the lines. Bottle deposits (DEPOSIT) may be in the net total or not: the
 * guide's own example leaves them out.
 */
export function findTotalsMismatch(payload) {
  const net = units(payload.totalNetAmount);
  const withoutDeposits = payload.lines.filter((l) => l.lineType !== "DEPOSIT");
  return (
    differs(sum(payload.lines, "lineGrossAmount"), units(payload.totalGrossAmount)) ||
    differs(sum(payload.lines, "lineVatAmount"), units(payload.totalVatAmount)) ||
    (differs(sum(payload.lines, "lineNetAmount"), net) && differs(sum(withoutDeposits, "lineNetAmount"), net))
  );
}

/** Compares a record with the closest earlier one in the same chain (`previous`, or null). */
export function findChainProblems({ sequence, previousSignature }, previous) {
  if (sequence === 1) {
    // Either "GENESIS" or the Base64 SHA-256 of the register's initialisation (44 characters).
    const valid = previousSignature === SKAT_GENESIS || /^[A-Za-z0-9+/]{43}=$/.test(previousSignature);
    return { hasGap: false, chainBroken: !valid };
  }
  return {
    hasGap: !previous || previous.sequence !== sequence - 1,
    chainBroken: Boolean(previous) && previous.signature !== previousSignature,
  };
}

// ---------------------------------------------------------------------------
// The three chains a register signs
// ---------------------------------------------------------------------------

const CHAINS = {
  TRANSACTION: {
    table: skatTransactions,
    clientId: "clientTransactionId",
    sequence: "sequenceNumber",
    number: "receiptNumber",
    signedAt: "ecrTransactionAt",
    resultId: "transactionId",
    build: buildCanonicalTransaction,
  },
  EVENT: {
    table: skatElectronicJournal,
    clientId: "clientEventId",
    sequence: "eventSequenceNumber",
    number: "eventNumberFormatted",
    signedAt: "ecrEventAt",
    resultId: "eventId",
    build: buildCanonicalEvent,
  },
  Z_REPORT: {
    table: skatZReports,
    clientId: "clientZReportId",
    sequence: "zReportNumber",
    number: "zReportFormatted",
    signedAt: "ecrGeneratedAt",
    resultId: "zReportId",
    build: buildCanonicalZReport,
  },
};

const DATE_FIELDS = new Set(["ecrTransactionAt", "ecrEventAt", "periodStartAt", "periodEndAt", "ecrGeneratedAt"]);

/** Request payload to table row: the field names are the same, dates are parsed. */
function toRow(table, payload) {
  const row = {};
  for (const key of Object.keys(getTableColumns(table))) {
    if (payload[key] !== undefined) row[key] = DATE_FIELDS.has(key) ? new Date(payload[key]) : payload[key];
  }
  return row;
}

async function findCertificates(executor, merchantId, deviceId) {
  return executor
    .select({
      serial: audit.certificateSerialNumber,
      publicKeyPem: audit.certificatePublicKeyPem,
      validFrom: audit.certificateValidFrom,
      validTo: audit.certificateValidTo,
    })
    .from(audit)
    .where(
      and(eq(audit.merchantId, merchantId), eq(audit.deviceId, deviceId), inArray(audit.auditCategory, CERTIFICATE_CATEGORIES))
    )
    .orderBy(asc(audit.recordedAt));
}

/** CVR numbers the merchant has signed under: the current one first, then earlier snapshots. */
async function findCvrs(executor, merchant) {
  const rows = await executor
    .selectDistinct({ cvr: audit.merchantCvr })
    .from(audit)
    .where(and(eq(audit.merchantId, merchant.id), eq(audit.auditCategory, "MERCHANT_CVR_SNAPSHOT")));
  return [...new Set([merchant.cvr || NO_CVR, ...rows.map((r) => r.cvr).filter(Boolean)])];
}

async function branchAddress(executor, branchId) {
  if (!branchId) return null;
  const [branch] = await executor
    .select({
      name: branches.name,
      addressStreet: branches.addressStreet,
      addressPostal: branches.addressPostal,
      addressCity: branches.addressCity,
    })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  return branch ?? null;
}

/** Stores the company details whenever CVR or name changed, so old signatures stay verifiable. */
async function snapshotMerchant(tx, merchant, device) {
  const cvr = merchant.cvr || NO_CVR;
  const name = merchant.companyName ? String(merchant.companyName).slice(0, 255) : null;
  const [known] = await tx
    .select({ cvr: audit.merchantCvr, name: audit.merchantCompanyName })
    .from(audit)
    .where(and(eq(audit.merchantId, merchant.id), eq(audit.auditCategory, "MERCHANT_CVR_SNAPSHOT")))
    .orderBy(desc(audit.recordedAt))
    .limit(1);
  if (known && known.cvr === cvr && known.name === name) return;
  await tx.insert(audit).values({
    merchantId: merchant.id,
    branchId: device.branchId,
    deviceId: device.registerId,
    auditCategory: "MERCHANT_CVR_SNAPSHOT",
    merchantCvr: cvr,
    merchantCompanyName: name,
    branchAddressSnapshot: await branchAddress(tx, device.branchId),
    auditDetails: {
      addressStreet: merchant.addressStreet ?? null,
      addressNumber: merchant.addressNumber ?? null,
      postCode: merchant.postCode ?? null,
      city: merchant.city ?? null,
    },
  });
}

/** Logs each software version the first time this register uses it. */
async function recordSoftwareVersion(tx, merchantId, device, softwareVersion) {
  const [known] = await tx
    .select({ id: audit.id })
    .from(audit)
    .where(
      and(
        eq(audit.merchantId, merchantId),
        eq(audit.deviceId, device.registerId),
        inArray(audit.auditCategory, ["REGISTER_INITIALIZED", "SOFTWARE_VERSION_UPDATE"]),
        sql`${audit.auditDetails}->>'softwareVersion' = ${softwareVersion}`
      )
    )
    .limit(1);
  if (known) return;
  await tx.insert(audit).values({
    merchantId,
    branchId: device.branchId,
    deviceId: device.registerId,
    auditCategory: "SOFTWARE_VERSION_UPDATE",
    auditDetails: { softwareVersion },
  });
}

// ---------------------------------------------------------------------------
// Register certificate
// ---------------------------------------------------------------------------

/** Till: registers the X.509 certificate whose private key signs this register's records. */
export async function registerSkatCertificate({ merchant, device }, { certificatePem, softwareVersion }) {
  let certificate;
  try {
    certificate = parseSkatCertificate(certificatePem);
  } catch (error) {
    throw new ApiError(400, error.message);
  }
  if (certificate.validTo < new Date()) throw new ApiError(400, "This certificate has expired.");

  const result = {
    certificateSerialNumber: certificate.serialNumber,
    signatureAlgorithm: certificate.algorithm,
    validFrom: certificate.validFrom,
    validTo: certificate.validTo,
  };

  return db.transaction(async (tx) => {
    await lockDevice(tx, device.registerId);
    const registered = await findCertificates(tx, merchant.id, device.registerId);
    const same = registered.find((c) => c.serial === certificate.serialNumber);
    if (same && same.publicKeyPem !== certificate.publicKeyPem) {
      throw new ApiError(409, "Another certificate with this serial number is already registered for this register.");
    }
    if (same) return { status: "ALREADY_REGISTERED", ...result };

    const isFirst = registered.length === 0;
    const base = { merchantId: merchant.id, branchId: device.branchId, deviceId: device.registerId };
    if (isFirst) {
      await tx.insert(audit).values({
        ...base,
        auditCategory: "REGISTER_INITIALIZED",
        branchAddressSnapshot: await branchAddress(tx, device.branchId),
        auditDetails: { softwareVersion, registerPrefix: device.registerPrefix, terminalId: device.terminalId },
      });
    } else {
      await recordSoftwareVersion(tx, merchant.id, device, softwareVersion);
    }
    await snapshotMerchant(tx, merchant, device);
    await tx.insert(audit).values({
      ...base,
      auditCategory: isFirst ? "CERTIFICATE_REGISTERED" : "CERTIFICATE_ROTATED",
      certificateSerialNumber: certificate.serialNumber,
      certificatePublicKeyPem: certificate.publicKeyPem,
      certificateValidFrom: certificate.validFrom,
      certificateValidTo: certificate.validTo,
      auditDetails: {
        certificatePem,
        signatureAlgorithm: certificate.algorithm,
        subject: certificate.subject,
        issuer: certificate.issuer,
        selfSigned: certificate.selfSigned,
        fingerprint: certificate.fingerprint,
        previousSerialNumber: registered.at(-1)?.serial ?? null,
      },
    });
    return { status: "REGISTERED", ...result };
  });
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

/** Reports a refused signature once per record: a till retries the same record many times. */
async function reportInvalidSignature(chainName, { merchant, device }, payload) {
  const chain = CHAINS[chainName];
  await db.transaction(async (tx) => {
    await lockDevice(tx, device.registerId);
    const [known] = await tx
      .select({ id: audit.id })
      .from(audit)
      .where(
        and(
          eq(audit.deviceId, device.registerId),
          eq(audit.auditCategory, "SIGNATURE_CHAIN_GAP_ALERT"),
          sql`${audit.auditDetails}->>'clientId' = ${payload[chain.clientId]}`,
          sql`${audit.auditDetails}->>'stored' = 'false'`
        )
      )
      .limit(1);
    if (known) return;
    await tx.insert(audit).values({
      merchantId: merchant.id,
      branchId: device.branchId,
      deviceId: device.registerId,
      auditCategory: "SIGNATURE_CHAIN_GAP_ALERT",
      auditDetails: {
        chain: chainName,
        reasons: ["INVALID_SIGNATURE"],
        stored: false,
        clientId: payload[chain.clientId],
        incomingSequence: payload[chain.sequence],
        receiptNumber: payload[chain.number],
      },
    });
  });
}

async function ingest(chainName, ctx, payload, { extraReasons = () => [], afterInsert } = {}) {
  const chain = CHAINS[chainName];
  const { table } = chain;
  const { merchant, device } = ctx;
  const deviceId = device.registerId;
  const sequence = payload[chain.sequence];

  if (payload.merchantId !== merchant.id || payload.deviceId !== deviceId) {
    throw new ApiError(403, "merchantId and deviceId must be those of the paired register (see GET /skat/state).");
  }

  const result = await db.transaction(async (tx) => {
    await lockDevice(tx, deviceId);

    // 1. Idempotency: a retry of a stored record is answered, not stored again.
    const [existing] = await tx
      .select({ id: table.id, deviceId: table.deviceId, signature: table.signature, syncedAt: table.syncedAt })
      .from(table)
      .where(eq(table[chain.clientId], payload[chain.clientId]))
      .limit(1);
    if (existing) {
      if (existing.deviceId !== deviceId || existing.signature !== payload.signature) {
        throw new ApiError(409, `${chain.clientId} is already used by another record.`);
      }
      return { status: "ALREADY_SYNCED", [chain.resultId]: existing.id, syncedAt: existing.syncedAt, alerts: [] };
    }

    // 2. Signature, with the certificate named in the record.
    const serial = normalizeSerial(payload.certificateSerialNumber);
    const certificate = (await findCertificates(tx, merchant.id, deviceId)).find((c) => c.serial === serial);
    if (!certificate) {
      throw new ApiError(409, "This certificate is not registered for the register. Send it to POST /skat/certificates first.");
    }
    if (payload.signatureAlgorithm && payload.signatureAlgorithm !== algorithmForKey(certificate.publicKeyPem)) {
      throw new ApiError(400, "signatureAlgorithm does not match the key in the certificate.");
    }
    const cvrs = await findCvrs(tx, merchant);
    if (!cvrs.some((cvr) => verifySkatSignature(chain.build(payload, cvr), payload.signature, certificate.publicKeyPem))) {
      return { invalidSignature: true };
    }

    const [branch] = await tx
      .select({ id: branches.id })
      .from(branches)
      .where(and(eq(branches.id, payload.branchId), eq(branches.merchantId, merchant.id)))
      .limit(1);
    if (!branch) throw new ApiError(400, "branchId is not a branch of this merchant.");

    // 3. Chain continuity against the preceding record of this register.
    const [previous = null] = await tx
      .select({ sequence: table[chain.sequence], signature: table.signature })
      .from(table)
      .where(and(eq(table.deviceId, deviceId), lt(table[chain.sequence], sequence)))
      .orderBy(desc(table[chain.sequence]))
      .limit(1);
    const { hasGap, chainBroken } = findChainProblems({ sequence, previousSignature: payload.previousSignature }, previous);
    const signedAt = new Date(payload[chain.signedAt]);
    const reasons = [
      ...(hasGap ? ["SEQUENCE_GAP"] : []),
      ...(chainBroken ? ["CHAIN_BROKEN"] : []),
      ...(signedAt < certificate.validFrom || signedAt > certificate.validTo ? ["CERTIFICATE_NOT_VALID_AT_SIGNING"] : []),
      ...(await extraReasons(tx, hasGap)),
    ];
    if (reasons.length > 0) {
      await tx.insert(audit).values({
        merchantId: merchant.id,
        branchId: payload.branchId,
        deviceId,
        auditCategory: "SIGNATURE_CHAIN_GAP_ALERT",
        auditDetails: {
          chain: chainName,
          reasons,
          stored: true,
          clientId: payload[chain.clientId],
          incomingSequence: sequence,
          receiptNumber: payload[chain.number],
          expectedPrevSequence: sequence - 1,
          actualPrevSequence: previous?.sequence ?? null,
          chainBroken,
        },
      });
    }

    await snapshotMerchant(tx, merchant, device);
    await recordSoftwareVersion(tx, merchant.id, device, payload.softwareVersion);

    // 4. The record itself.
    const [inserted] = await tx
      .insert(table)
      .values(toRow(table, payload))
      .returning({ id: table.id, syncedAt: table.syncedAt });
    if (afterInsert) await afterInsert(tx, inserted.id);
    return { status: "CREATED", [chain.resultId]: inserted.id, syncedAt: inserted.syncedAt, alerts: reasons };
  });

  if (result.invalidSignature) {
    await reportInvalidSignature(chainName, ctx, payload);
    throw new ApiError(422, "The signature does not match the record. Check the canonical string, the CVR and the certificate.");
  }
  return result;
}

export async function ingestSkatTransaction(ctx, body) {
  const expectedNumber = `${ctx.device.registerPrefix}-${String(body.sequenceNumber).padStart(6, "0")}`;
  if (body.receiptNumber !== expectedNumber) {
    throw new ApiError(400, `receiptNumber must be ${expectedNumber} for this register and sequenceNumber.`);
  }
  return ingest("TRANSACTION", ctx, body, {
    extraReasons: () => (findTotalsMismatch(body) ? ["TOTALS_MISMATCH"] : []),
    afterInsert: async (tx, transactionId) => {
      await tx.insert(skatTransactionLines).values(body.lines.map((line) => ({ ...line, transactionId })));
      if (body.payments.length > 0) {
        await tx.insert(skatTransactionPayments).values(body.payments.map((payment) => ({ ...payment, transactionId })));
      }
    },
  });
}

export async function ingestSkatEvent(ctx, body) {
  return ingest("EVENT", ctx, body);
}

export async function ingestSkatZReport(ctx, body) {
  return ingest("Z_REPORT", ctx, body, {
    // Grand totals are lifetime counters: the previous Z-report plus this period.
    extraReasons: async (tx, hasGap) => {
      if (hasGap) return [];
      const [previous] = await tx
        .select({ sales: skatZReports.grandTotalGrossSales, returns: skatZReports.grandTotalGrossReturns })
        .from(skatZReports)
        .where(and(eq(skatZReports.deviceId, ctx.device.registerId), eq(skatZReports.zReportNumber, body.zReportNumber - 1)))
        .limit(1);
      const salesOk = units(previous?.sales ?? "0.0000") + units(body.periodGrossSales) === units(body.grandTotalGrossSales);
      const returnsOk =
        units(previous?.returns ?? "0.0000") + units(body.periodGrossReturns) === units(body.grandTotalGrossReturns);
      return salesOk && returnsOk ? [] : ["GRAND_TOTAL_MISMATCH"];
    },
  });
}

// ---------------------------------------------------------------------------
// Register state: what a till needs after pairing, or to continue its chains after a reinstall
// ---------------------------------------------------------------------------

async function lastInChain(chain, deviceId) {
  const [row] = await db
    .select({ sequence: chain.table[chain.sequence], signature: chain.table.signature })
    .from(chain.table)
    .where(eq(chain.table.deviceId, deviceId))
    .orderBy(desc(chain.table[chain.sequence]))
    .limit(1);
  return { sequence: row?.sequence ?? 0, signature: row?.signature ?? SKAT_GENESIS };
}

export async function getSkatState({ merchant, device }) {
  const deviceId = device.registerId;
  const [tx, event, z, certificates, [lastZ]] = await Promise.all([
    lastInChain(CHAINS.TRANSACTION, deviceId),
    lastInChain(CHAINS.EVENT, deviceId),
    lastInChain(CHAINS.Z_REPORT, deviceId),
    findCertificates(db, merchant.id, deviceId),
    db
      .select({ sales: skatZReports.grandTotalGrossSales, returns: skatZReports.grandTotalGrossReturns })
      .from(skatZReports)
      .where(eq(skatZReports.deviceId, deviceId))
      .orderBy(desc(skatZReports.zReportNumber))
      .limit(1),
  ]);
  // Receipts of the day that is still open are not in the grand totals of the last Z-report.
  const grossOf = (type) =>
    sql`COALESCE(SUM(${skatTransactions.totalGrossAmount}) FILTER (WHERE ${skatTransactions.transactionType} = ${type}), 0)::numeric(16,4)::text`;
  const [openPeriod] = await db
    .select({ grossSales: grossOf("SALE"), grossReturns: grossOf("RETURN") })
    .from(skatTransactions)
    .where(and(eq(skatTransactions.deviceId, deviceId), gt(skatTransactions.zReportNumber, z.sequence)));

  return {
    merchantId: merchant.id,
    merchantCvr: merchant.cvr || NO_CVR,
    deviceId,
    branchId: device.branchId,
    registerPrefix: device.registerPrefix,
    lastTxSequence: tx.sequence,
    lastTxSignature: tx.signature,
    lastEventSequence: event.sequence,
    lastEventSignature: event.signature,
    currentZReportNumber: z.sequence + 1,
    lastZReportSignature: z.signature,
    grandTotalGrossSales: lastZ?.sales ?? "0.0000",
    grandTotalGrossReturns: lastZ?.returns ?? "0.0000",
    openPeriod,
    certificateSerialNumber: certificates.at(-1)?.serial ?? null,
  };
}

// ---------------------------------------------------------------------------
// Portal: lists and chain verification
// ---------------------------------------------------------------------------

async function listRows(table, merchantId, orderColumns, { page, limit, deviceId, category }) {
  const where = and(
    eq(table.merchantId, merchantId),
    deviceId ? eq(table.deviceId, deviceId) : undefined,
    category ? eq(table.auditCategory, category) : undefined
  );
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        ...getTableColumns(table),
        registerName: posRegisters.name,
        registerPrefix: posRegisters.registerPrefix,
      })
      .from(table)
      .leftJoin(posRegisters, and(eq(posRegisters.id, table.deviceId), eq(posRegisters.merchantId, merchantId)))
      .where(where)
      .orderBy(...orderColumns)
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ total: sql`COUNT(*)::int` }).from(table).where(where),
  ]);
  return { items: rows, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

export function listSkatTransactions(merchantId, query) {
  return listRows(skatTransactions, merchantId, [desc(skatTransactions.ecrTransactionAt), desc(skatTransactions.id)], query);
}

export function listSkatEvents(merchantId, query) {
  return listRows(skatElectronicJournal, merchantId, [desc(skatElectronicJournal.ecrEventAt), desc(skatElectronicJournal.id)], query);
}

export function listSkatZReports(merchantId, query) {
  return listRows(skatZReports, merchantId, [desc(skatZReports.ecrGeneratedAt), desc(skatZReports.id)], query);
}

export function listSkatAuditLogs(merchantId, query) {
  return listRows(audit, merchantId, [desc(audit.recordedAt), desc(audit.id)], query);
}

/** Adds lines and payments to transactions, keeping the order. */
async function withChildren(transactions) {
  const ids = transactions.map((t) => t.id);
  const [lines, payments] = await Promise.all([
    db
      .select()
      .from(skatTransactionLines)
      .where(inArray(skatTransactionLines.transactionId, ids))
      .orderBy(asc(skatTransactionLines.lineNumber)),
    db
      .select()
      .from(skatTransactionPayments)
      .where(inArray(skatTransactionPayments.transactionId, ids))
      .orderBy(asc(skatTransactionPayments.paymentSequence)),
  ]);
  const byId = new Map(transactions.map((t) => [t.id, { ...t, lines: [], payments: [] }]));
  for (const line of lines) byId.get(line.transactionId).lines.push(line);
  for (const payment of payments) byId.get(payment.transactionId).payments.push(payment);
  return [...byId.values()];
}

export async function getSkatTransaction(merchantId, id) {
  const rows = await db
    .select()
    .from(skatTransactions)
    .where(and(eq(skatTransactions.id, id), eq(skatTransactions.merchantId, merchantId)))
    .limit(1);
  if (rows.length === 0) throw new ApiError(404, "Transaction not found.");
  const [transaction] = await withChildren(rows);
  return transaction;
}

async function verifyChain(chainName, deviceId, certificates, cvrs, batchSize) {
  const chain = CHAINS[chainName];
  const { table } = chain;
  const isSignedCorrectly = (row) => {
    const serial = normalizeSerial(row.certificateSerialNumber);
    const key = certificates.find((c) => c.serial === serial)?.publicKeyPem;
    return Boolean(key) && cvrs.some((cvr) => verifySkatSignature(chain.build(row, cvr), row.signature, key));
  };

  let previous = null;
  let checked = 0;
  for (;;) {
    const batch = await db
      .select()
      .from(table)
      .where(and(eq(table.deviceId, deviceId), gt(table[chain.sequence], previous?.sequence ?? 0)))
      .orderBy(asc(table[chain.sequence]))
      .limit(batchSize);
    if (batch.length === 0) break;
    const rows = chainName === "TRANSACTION" ? await withChildren(batch) : batch;
    for (const row of rows) {
      const sequence = row[chain.sequence];
      const { hasGap, chainBroken } = findChainProblems({ sequence, previousSignature: row.previousSignature }, previous);
      let reason = null;
      if (hasGap) reason = "SEQUENCE_GAP";
      else if (chainBroken) reason = "CHAIN_BROKEN";
      else if (!isSignedCorrectly(row)) reason = "INVALID_SIGNATURE";
      if (reason) return { valid: false, checked, brokenAt: { sequence, number: row[chain.number], reason } };
      previous = { sequence, signature: row.signature };
      checked += 1;
    }
    if (batch.length < batchSize) break;
  }
  return { valid: true, checked, brokenAt: null };
}

/** Re-checks every stored signature and chain link, per register. Stops a chain at its first problem. */
export async function verifySkatChains(merchant, { deviceId, batchSize = 500 } = {}) {
  const registers = await db
    .select({ id: posRegisters.id, name: posRegisters.name, registerPrefix: posRegisters.registerPrefix })
    .from(posRegisters)
    .where(and(eq(posRegisters.merchantId, merchant.id), deviceId ? eq(posRegisters.id, deviceId) : undefined))
    .orderBy(asc(posRegisters.createdAt));
  const cvrs = await findCvrs(db, merchant);
  const results = [];
  for (const register of registers) {
    const certificates = await findCertificates(db, merchant.id, register.id);
    // Without a certificate the register has never been able to store a record.
    if (certificates.length === 0) continue;
    results.push({
      deviceId: register.id,
      registerName: register.name,
      registerPrefix: register.registerPrefix,
      transactions: await verifyChain("TRANSACTION", register.id, certificates, cvrs, batchSize),
      events: await verifyChain("EVENT", register.id, certificates, cvrs, batchSize),
      zReports: await verifyChain("Z_REPORT", register.id, certificates, cvrs, batchSize),
    });
  }
  return {
    valid: results.every((r) => r.transactions.valid && r.events.valid && r.zReports.valid),
    registers: results,
  };
}

// ---------------------------------------------------------------------------
// Used by other services
// ---------------------------------------------------------------------------

/** Logs a VAT rate change. Call inside the transaction that makes the change. */
export async function recordSkatTaxChange(tx, merchantId, action, tax) {
  await tx.insert(audit).values({
    merchantId,
    actorUserId: getRequestActorId() || merchantId,
    auditCategory: "TAX_RATE_CONFIG_CHANGE",
    auditDetails: {
      action,
      taxId: tax.id,
      name: tax.name,
      code: tax.code,
      rateBps: tax.rateBps,
      isDefault: tax.isDefault,
      isActive: tax.isActive,
    },
  });
}

/** True when a branch or register appears in signed records, which must keep their origin. */
export async function hasSkatHistory(merchantId, id) {
  for (const table of [skatTransactions, skatElectronicJournal, skatZReports]) {
    const [row] = await db
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.merchantId, merchantId), or(eq(table.branchId, id), eq(table.deviceId, id))))
      .limit(1);
    if (row) return true;
  }
  return false;
}
