import crypto from "crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { posRegisters, zReports } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { appendJournalEvent, JOURNAL_GENESIS_HASH } from "../utils/journal.js";
import { lockMerchantReceipts } from "./transaction.service.js";

export const WEB_SCOPE = "web";

function rowsOf(result) {
  return result?.rows ?? result ?? [];
}

/**
 * Resolves a report scope: a register owned by the merchant, or the portal web terminal
 * (sales recorded without a device). Returns { scopeKey, deviceId, branchId, label }.
 */
export async function resolveScope(executor, merchantId, deviceId) {
  if (!deviceId || deviceId === WEB_SCOPE) {
    return { scopeKey: WEB_SCOPE, deviceId: null, branchId: null, label: "Portal web terminal" };
  }
  const [register] = await executor
    .select({ id: posRegisters.id, branchId: posRegisters.branchId, name: posRegisters.name, terminalId: posRegisters.terminalId })
    .from(posRegisters)
    .where(and(eq(posRegisters.id, deviceId), eq(posRegisters.merchantId, merchantId)))
    .limit(1);
  if (!register) throw new ApiError(404, "POS register not found.");
  return {
    scopeKey: register.id,
    deviceId: register.id,
    branchId: register.branchId ?? null,
    label: `${register.terminalId} (${register.name})`,
  };
}

async function lastZReport(executor, merchantId, scopeKey) {
  const [last] = await executor
    .select()
    .from(zReports)
    .where(and(eq(zReports.merchantId, merchantId), eq(zReports.scopeKey, scopeKey)))
    .orderBy(desc(zReports.zNumber))
    .limit(1);
  return last || null;
}

/**
 * Aggregates every receipt of the scope above the previous Z watermark up to the current
 * merchant-wide maximum receipt numbers. Must run while holding the receipt lock when the
 * result is persisted (Z), so the watermarks are final.
 */
async function computeTotals(executor, merchantId, scope, previous) {
  const deviceFilter = scope.deviceId
    ? sql`t.device_id = ${scope.deviceId}`
    : sql`t.device_id IS NULL`;

  const [marks] = rowsOf(
    await executor.execute(sql`
      SELECT
        COALESCE(MAX(receipt_number) FILTER (WHERE NOT is_training), 0)::int AS live_max,
        COALESCE(MAX(receipt_number) FILTER (WHERE is_training), 0)::int AS training_max
      FROM pos_transactions WHERE merchant_id = ${merchantId}`)
  );
  const fromLive = previous?.receiptWatermark ?? 0;
  const fromTraining = previous?.trainingWatermark ?? 0;
  const liveRange = sql`t.merchant_id = ${merchantId} AND NOT t.is_training AND ${deviceFilter}
    AND t.receipt_number > ${fromLive} AND t.receipt_number <= ${marks.live_max}`;

  const [totals] = rowsOf(
    await executor.execute(sql`
      SELECT
        COUNT(*)::int AS transaction_count,
        COUNT(*) FILTER (WHERE t.original_transaction_id IS NULL)::int AS sale_count,
        COUNT(*) FILTER (WHERE t.original_transaction_id IS NOT NULL)::int AS refund_count,
        COALESCE(SUM(t.gross_amount_ore) FILTER (WHERE t.original_transaction_id IS NULL), 0)::bigint AS gross_sales_ore,
        COALESCE(SUM(t.gross_amount_ore) FILTER (WHERE t.original_transaction_id IS NOT NULL), 0)::bigint AS refunds_ore,
        COALESCE(SUM(t.net_amount_ore), 0)::bigint AS net_ore,
        COALESCE(SUM(t.total_vat_amount_ore), 0)::bigint AS vat_ore,
        COALESCE(SUM(t.gross_amount_ore), 0)::bigint AS gross_ore,
        COALESCE(SUM(t.rounding_ore), 0)::bigint AS rounding_ore,
        MIN(t.receipt_number)::int AS from_receipt,
        MAX(t.receipt_number)::int AS to_receipt,
        MIN(t.transaction_datetime) AS first_at
      FROM pos_transactions t WHERE ${liveRange}`)
  );

  const vatRows = rowsOf(
    await executor.execute(sql`
      SELECT l.line_vat_rate_bps AS rate_bps,
        SUM(l.line_net_ore)::bigint AS net_ore, SUM(l.line_vat_ore)::bigint AS vat_ore, SUM(l.line_gross_ore)::bigint AS gross_ore
      FROM transaction_lines l JOIN pos_transactions t ON t.id = l.transaction_id
      WHERE ${liveRange}
      GROUP BY l.line_vat_rate_bps ORDER BY l.line_vat_rate_bps DESC`)
  );

  const paymentRows = rowsOf(
    await executor.execute(sql`
      SELECT COALESCE(pm.code, 'UNKNOWN') AS code, COALESCE(pm.description, 'Unknown') AS description,
        COALESCE(pm.is_digital, false) AS is_digital,
        SUM(p.amount_ore)::bigint AS amount_ore,
        COALESCE(SUM(p.amount_ore) FILTER (WHERE t.original_transaction_id IS NULL), 0)::bigint AS sale_ore,
        COALESCE(SUM(p.amount_ore) FILTER (WHERE t.original_transaction_id IS NOT NULL), 0)::bigint AS refund_ore,
        COUNT(DISTINCT p.transaction_id) FILTER (WHERE NOT p.is_change AND t.original_transaction_id IS NULL)::int AS sale_count,
        COUNT(DISTINCT p.transaction_id) FILTER (WHERE NOT p.is_change AND t.original_transaction_id IS NOT NULL)::int AS refund_count,
        COUNT(DISTINCT p.transaction_id) FILTER (WHERE NOT p.is_change)::int AS count
      FROM transaction_payments p
      JOIN pos_transactions t ON t.id = p.transaction_id
      LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
      WHERE ${liveRange}
      GROUP BY pm.code, pm.description, pm.is_digital ORDER BY pm.code`)
  );

  const [training] = rowsOf(
    await executor.execute(sql`
      SELECT COUNT(*)::int AS training_count, COALESCE(SUM(t.gross_amount_ore), 0)::bigint AS training_gross_ore
      FROM pos_transactions t
      WHERE t.merchant_id = ${merchantId} AND t.is_training AND ${deviceFilter}
        AND t.receipt_number > ${fromTraining} AND t.receipt_number <= ${marks.training_max}`)
  );

  // Cash in / cash out since the previous Z of this scope (older Z-reports have no watermark: 0).
  const movementScope = scope.deviceId ? sql`m.device_id = ${scope.deviceId}` : sql`m.device_id IS NULL`;
  const fromMovement = previous?.cashMovementWatermark ?? 0;
  const [movements] = rowsOf(
    await executor.execute(sql`
      WITH mark AS (SELECT COALESCE(MAX(movement_number), 0)::int AS max FROM cash_movements WHERE merchant_id = ${merchantId})
      SELECT mark.max AS watermark,
        COUNT(m.id)::int AS count,
        COALESCE(SUM(m.amount_ore) FILTER (WHERE m.type = 'cash_in'), 0)::bigint AS in_ore,
        COALESCE(SUM(m.amount_ore) FILTER (WHERE m.type = 'cash_out'), 0)::bigint AS out_ore
      FROM mark LEFT JOIN cash_movements m ON m.merchant_id = ${merchantId} AND ${movementScope}
        AND m.movement_number > ${fromMovement} AND m.movement_number <= mark.max
      GROUP BY mark.max`)
  );

  const n = (v) => Number(v || 0);
  const grossSalesOre = n(totals.gross_sales_ore);
  const refundsOre = n(totals.refunds_ore);
  const grossOre = n(totals.gross_ore);

  return {
    periodStart: previous?.periodEnd ?? (totals.first_at ? new Date(totals.first_at) : null),
    receiptWatermark: n(marks.live_max),
    trainingWatermark: n(marks.training_max),
    fromReceiptNumber: totals.from_receipt ?? null,
    toReceiptNumber: totals.to_receipt ?? null,
    transactionCount: n(totals.transaction_count),
    saleCount: n(totals.sale_count),
    refundCount: n(totals.refund_count),
    grossSalesOre,
    refundsOre,
    netOre: n(totals.net_ore),
    vatOre: n(totals.vat_ore),
    grossOre,
    roundingOre: n(totals.rounding_ore),
    trainingCount: n(training.training_count),
    trainingGrossOre: n(training.training_gross_ore),
    vatBreakdown: vatRows.map((r) => ({
      rateBps: n(r.rate_bps), netOre: n(r.net_ore), vatOre: n(r.vat_ore), grossOre: n(r.gross_ore),
    })),
    paymentBreakdown: paymentRows.map((r) => ({
      code: r.code, description: r.description, isDigital: Boolean(r.is_digital), amountOre: n(r.amount_ore), count: n(r.count),
      saleOre: n(r.sale_ore), refundOre: n(r.refund_ore), saleCount: n(r.sale_count), refundCount: n(r.refund_count),
    })),
    grandTotalSalesOre: n(previous?.grandTotalSalesOre) + grossSalesOre,
    grandTotalRefundsOre: n(previous?.grandTotalRefundsOre) + refundsOre,
    grandTotalOre: n(previous?.grandTotalOre) + grossOre,
    cashMovementWatermark: n(movements.watermark),
    cashMovementCount: n(movements.count),
    cashInOre: n(movements.in_ore),
    cashOutOre: n(movements.out_ore),
  };
}

/** Canonical, order-stable hash input for a Z-report (any later change breaks the per-scope chain). */
function computeZHash(record) {
  const canonical = JSON.stringify([
    record.merchantId, record.scopeKey, record.zNumber, record.prevHash,
    record.periodStart ? new Date(record.periodStart).toISOString() : null,
    new Date(record.periodEnd).toISOString(),
    record.receiptWatermark, record.trainingWatermark, record.fromReceiptNumber, record.toReceiptNumber,
    record.transactionCount, record.saleCount, record.refundCount,
    record.grossSalesOre, record.refundsOre, record.netOre, record.vatOre, record.grossOre, record.roundingOre,
    record.trainingCount, record.trainingGrossOre, record.vatBreakdown, record.paymentBreakdown,
    record.grandTotalSalesOre, record.grandTotalRefundsOre, record.grandTotalOre,
    // Reports made before cash in/out existed (migration 0027) keep the hash they were made with.
    ...(record.cashMovementWatermark == null
      ? []
      : [record.cashMovementWatermark, record.cashMovementCount, record.cashInOre, record.cashOutOre]),
  ]);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

const ore = (v) => Math.round(Number(v || 0)) / 100;

/** API shape (DKK amounts, parsed breakdowns), shared by X and Z reports. */
export function serializeReport(row, { type = "Z", scopeLabel } = {}) {
  const vat = typeof row.vatBreakdown === "string" ? JSON.parse(row.vatBreakdown) : row.vatBreakdown;
  const payments = typeof row.paymentBreakdown === "string" ? JSON.parse(row.paymentBreakdown) : row.paymentBreakdown;
  return {
    id: row.id ?? null,
    type,
    scopeKey: row.scopeKey,
    scopeLabel: scopeLabel ?? null,
    deviceId: row.deviceId ?? null,
    branchId: row.branchId ?? null,
    zNumber: row.zNumber ?? null,
    periodStart: row.periodStart ?? null,
    periodEnd: row.periodEnd,
    fromReceiptNumber: row.fromReceiptNumber ?? null,
    toReceiptNumber: row.toReceiptNumber ?? null,
    transactionCount: row.transactionCount,
    saleCount: row.saleCount,
    refundCount: row.refundCount,
    grossSales: ore(row.grossSalesOre),
    refunds: ore(row.refundsOre),
    netAmount: ore(row.netOre),
    vatAmount: ore(row.vatOre),
    grossAmount: ore(row.grossOre),
    rounding: ore(row.roundingOre),
    amountDue: ore(Number(row.grossOre) + Number(row.roundingOre)),
    trainingCount: row.trainingCount,
    trainingGross: ore(row.trainingGrossOre),
    vatBreakdown: vat.map((v) => ({ rate: v.rateBps / 100, net: ore(v.netOre), vat: ore(v.vatOre), gross: ore(v.grossOre) })),
    paymentBreakdown: payments.map((p) => ({
      code: p.code, description: p.description, isDigital: p.isDigital, amount: ore(p.amountOre), count: p.count,
      // Reports made before the split existed have no sale/refund figures (null).
      saleAmount: p.saleOre === undefined ? null : ore(p.saleOre),
      refundAmount: p.refundOre === undefined ? null : ore(p.refundOre),
      saleCount: p.saleCount ?? null,
      refundCount: p.refundCount ?? null,
    })),
    grandTotalSales: ore(row.grandTotalSalesOre),
    grandTotalRefunds: ore(row.grandTotalRefundsOre),
    grandTotal: ore(row.grandTotalOre),
    // Cash put into / taken out of the drawer (not sales). Null on reports made before this existed.
    cashMovementCount: row.cashMovementWatermark == null ? null : row.cashMovementCount,
    cashIn: row.cashMovementWatermark == null ? null : ore(row.cashInOre),
    cashOut: row.cashMovementWatermark == null ? null : ore(row.cashOutOre),
    hash: row.hash ?? null,
    prevHash: row.prevHash ?? null,
    createdAt: row.createdAt ?? null,
  };
}

/** X-report: live, non-closing preview of what the next Z-report would contain. */
export async function getXReport(merchantId, deviceId) {
  const { scope, previous, totals } = await xReportTotals(db, merchantId, deviceId);
  return serializeXReport(scope, previous, totals, new Date());
}

async function xReportTotals(executor, merchantId, deviceId) {
  const scope = await resolveScope(executor, merchantId, deviceId);
  const previous = await lastZReport(executor, merchantId, scope.scopeKey);
  const totals = await computeTotals(executor, merchantId, scope, previous);
  return { scope, previous, totals };
}

function serializeXReport(scope, previous, totals, takenAt) {
  return serializeReport(
    {
      ...totals,
      scopeKey: scope.scopeKey,
      deviceId: scope.deviceId,
      branchId: scope.branchId,
      zNumber: (previous?.zNumber ?? 0) + 1,
      periodEnd: takenAt,
      vatBreakdown: totals.vatBreakdown,
      paymentBreakdown: totals.paymentBreakdown,
    },
    { type: "X", scopeLabel: scope.label }
  );
}

/**
 * Printed X-report. Unlike the on-screen preview it is a cash register event: it is journaled
 * (X_REPORT) with the figures and watermarks the SAF-T export needs to write it as event 13008.
 */
export async function takeXReport(merchantId, deviceId, actorUserId) {
  return db.transaction(async (tx) => {
    // Same lock as a Z-report, so the watermark covers exactly the receipts on the printout.
    await lockMerchantReceipts(tx, merchantId);
    const { scope, previous, totals } = await xReportTotals(tx, merchantId, deviceId);
    const takenAt = new Date();
    await appendJournalEvent(tx, {
      merchantId,
      branchId: scope.branchId,
      deviceId: scope.deviceId,
      eventType: "X_REPORT",
      eventDatetime: takenAt,
      data: {
        scope: scope.scopeKey,
        takenByUserId: actorUserId ?? merchantId,
        nextZNumber: (previous?.zNumber ?? 0) + 1,
        previousZReportId: previous?.id ?? null,
        previousReceiptWatermark: previous?.receiptWatermark ?? 0,
        periodStart: totals.periodStart ? new Date(totals.periodStart).toISOString() : null,
        ...totals,
      },
    });
    return serializeXReport(scope, previous, totals, takenAt);
  });
}

/** Z-report: closes the period for the scope. Append-only, gap-free numbering, journaled. */
export async function createZReport(merchantId, deviceId, actorUserId) {
  return db.transaction(async (tx) => {
    const scope = await resolveScope(tx, merchantId, deviceId);
    // Holding the receipt lock freezes receipt numbering: every receipt up to the watermark is
    // committed, and any later sale gets a higher number and lands in the next report.
    await lockMerchantReceipts(tx, merchantId);
    const previous = await lastZReport(tx, merchantId, scope.scopeKey);
    const totals = await computeTotals(tx, merchantId, scope, previous);

    const record = {
      merchantId,
      branchId: scope.branchId,
      deviceId: scope.deviceId,
      scopeKey: scope.scopeKey,
      zNumber: (previous?.zNumber ?? 0) + 1,
      ...totals,
      periodEnd: new Date(),
      vatBreakdown: JSON.stringify(totals.vatBreakdown),
      paymentBreakdown: JSON.stringify(totals.paymentBreakdown),
      prevHash: previous?.hash ?? JOURNAL_GENESIS_HASH,
      generatedByUserId: actorUserId ?? merchantId,
    };
    record.hash = computeZHash(record);

    const [inserted] = await tx.insert(zReports).values(record).returning();

    await appendJournalEvent(tx, {
      merchantId,
      branchId: scope.branchId,
      deviceId: scope.deviceId,
      eventType: "Z_REPORT",
      eventDatetime: inserted.periodEnd,
      data: {
        zReportId: inserted.id,
        zNumber: inserted.zNumber,
        scope: scope.scopeKey,
        receipts: [inserted.fromReceiptNumber, inserted.toReceiptNumber],
        transactionCount: inserted.transactionCount,
        grossOre: inserted.grossOre,
        vatOre: inserted.vatOre,
        cashInOre: inserted.cashInOre,
        cashOutOre: inserted.cashOutOre,
        grandTotalOre: inserted.grandTotalOre,
        hash: inserted.hash,
      },
    });

    return serializeReport(inserted, { type: "Z", scopeLabel: scope.label });
  });
}

export async function listZReports(merchantId, { deviceId, page = 1, limit = 50 } = {}) {
  const conditions = [eq(zReports.merchantId, merchantId)];
  if (deviceId) conditions.push(eq(zReports.scopeKey, deviceId === WEB_SCOPE ? WEB_SCOPE : deviceId));
  const where = and(...conditions);
  const [rows, [{ total }]] = await Promise.all([
    db.select().from(zReports).where(where).orderBy(desc(zReports.createdAt)).limit(limit).offset((page - 1) * limit),
    db.select({ total: sql`COUNT(*)::int` }).from(zReports).where(where),
  ]);
  return {
    items: rows.map((r) => serializeReport(r)),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

export async function getZReport(merchantId, id) {
  const [row] = await db
    .select()
    .from(zReports)
    .where(and(eq(zReports.id, id), eq(zReports.merchantId, merchantId)))
    .limit(1);
  if (!row) throw new ApiError(404, "Z-report not found.");
  const scope = await resolveScope(db, merchantId, row.deviceId ?? WEB_SCOPE).catch(() => null);
  return serializeReport(row, { scopeLabel: scope?.label });
}

/** Recomputes every per-scope Z chain (hash links and contents). */
export async function verifyZReportChains(merchantId) {
  const rows = await db
    .select()
    .from(zReports)
    .where(eq(zReports.merchantId, merchantId))
    .orderBy(zReports.scopeKey, zReports.zNumber);
  const lastByScope = new Map();
  for (const row of rows) {
    const prev = lastByScope.get(row.scopeKey);
    const expectedNumber = (prev?.zNumber ?? 0) + 1;
    const expectedPrevHash = prev?.hash ?? JOURNAL_GENESIS_HASH;
    const reason =
      row.zNumber !== expectedNumber ? `missing Z-report: expected Z${expectedNumber}, found Z${row.zNumber}`
        : row.prevHash !== expectedPrevHash ? "previous-hash link does not match"
          : computeZHash(row) !== row.hash ? "report contents do not match stored hash"
            : null;
    if (reason) return { valid: false, checkedReports: rows.indexOf(row), brokenAt: { id: row.id, zNumber: row.zNumber, scopeKey: row.scopeKey, reason } };
    lastByScope.set(row.scopeKey, row);
  }
  return { valid: true, checkedReports: rows.length };
}
