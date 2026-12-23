/**
 * The "facts" a voucher is made from, read from records that never change: the receipts a Z-report covers (its
 * receipt range on its register, training left out), the cash put in or taken out, the cash differences counted at
 * shift close, and (when the portal manages stock) the cost of the goods sold. A day of stock adjustments is a
 * second kind of source.
 *
 * The receipts are added up again and must give exactly the totals stored on the Z-report (VAT per rate, payments per
 * method, rounding, cash in/out). If not, the problem `facts_mismatch` stops the report from being sent: the voucher
 * must match the fiscal data. All amounts are in øre; refunds are negative.
 */
import { sql } from "drizzle-orm";
import { db } from "../../config/db.js";
import { env } from "../../config/env.js";
import { endOfLocalDay, localDateString, startOfLocalDay } from "../../utils/localDate.js";

const num = (value) => Number(value || 0);
const parse = (value) => (typeof value === "string" ? JSON.parse(value) : value) || [];
const rowsOf = (result) => result.rows ?? result;
const at = (value) => (value ? new Date(value) : null);

/** Stock movements that change the value of stock without a purchase: waste, counts and corrections. */
export const ADJUSTMENT_KINDS = ["waste", "count", "adjust"];
/** The first count when stock tracking is turned on is the opening stock, not a loss or a gain. */
const OPENING_COUNT = "Opening count";

/** An empty set of facts for one Z-report, filled by loadZReportFacts. */
function emptyFacts(z, registerName) {
  return {
    source: {
      type: "z_report",
      id: z.id,
      merchantId: z.merchantId,
      branchId: z.branchId ?? null,
      zNumber: z.zNumber,
      registerName: registerName ?? null,
      periodStart: at(z.periodStart),
      periodEnd: at(z.periodEnd),
      fromReceipt: z.fromReceiptNumber ?? null,
      toReceipt: z.toReceiptNumber ?? null,
      hash: z.hash,
      createdAt: at(z.createdAt),
    },
    transactions: [],
    lines: [],
    payments: [],
    vat: [],
    roundingOre: 0,
    cashMovements: [],
    cashDifferences: [],
    stock: null,
    problems: [],
  };
}

/** VALUES rows for the receipt ranges, so all reports of a page are read with one query per kind of record. */
function rangeValues(reports) {
  return sql.join(
    reports.map((z) => sql`(${z.id}::uuid, ${z.merchantId}::text, ${z.deviceId ?? null}::uuid, ${z.fromReceiptNumber}::int, ${z.toReceiptNumber}::int)`),
    sql`, `
  );
}
const ids = (reports) => sql.join(reports.map((z) => sql`${z.id}::uuid`), sql`, `);

/**
 * Facts for each Z-report, by id. `registerNames`: Map of report id → register name. `withStock(z)`: whether the
 * cost of goods sold is booked for this report (the merchant turned on stock bookkeeping before the report was made).
 */
export async function loadZReportFacts(reports, { registerNames = new Map(), withStock = () => false, executor = db } = {}) {
  const facts = new Map(reports.map((z) => [z.id, emptyFacts(z, registerNames.get(z.id))]));
  if (!reports.length) return facts;
  const ranged = reports.filter((z) => z.fromReceiptNumber != null && z.toReceiptNumber != null);
  const stocked = ranged.filter(withStock);

  const receipts = (select, joins, list = ranged) =>
    list.length
      ? executor.execute(sql`
          WITH r(z_id, merchant_id, device_id, from_no, to_no) AS (VALUES ${rangeValues(list)})
          SELECT r.z_id, ${select}
          FROM r JOIN pos_transactions t
            ON t.merchant_id = r.merchant_id AND NOT t.is_training AND t.device_id IS NOT DISTINCT FROM r.device_id
           AND t.receipt_number BETWEEN r.from_no AND r.to_no
          ${joins}`)
      : Promise.resolve({ rows: [] });

  const [txRows, lineRows, paymentRows, movementRows, shiftRows, stockRows] = await Promise.all([
    receipts(
      sql`t.id, t.receipt_number, t.transaction_datetime, t.original_transaction_id IS NOT NULL AS is_refund, o.receipt_number AS original_receipt,
          t.net_amount_ore, t.total_vat_amount_ore, t.gross_amount_ore, t.rounding_ore,
          c.customer_number, CASE WHEN c.anonymized_at IS NULL THEN c.name END AS customer_name`,
      sql`LEFT JOIN pos_transactions o ON o.id = t.original_transaction_id LEFT JOIN customers c ON c.id = t.customer_id ORDER BY t.receipt_number`
    ),
    receipts(
      sql`l.transaction_id, t.original_transaction_id IS NOT NULL AS is_refund, l.sequence_no, l.product_name, l.quantity_milli,
          l.line_vat_rate_bps, l.line_gross_ore, l.line_discount_ore, l.line_net_ore, l.line_vat_ore, ra.code AS revenue_code, ra.name AS revenue_name`,
      sql`JOIN transaction_lines l ON l.transaction_id = t.id
          LEFT JOIN products p ON p.id = l.product_id LEFT JOIN revenue_accounts ra ON ra.id = p.revenue_account_id
          ORDER BY t.receipt_number, l.sequence_no`
    ),
    receipts(
      sql`p.transaction_id, COALESCE(pm.code, 'UNKNOWN') AS code, COALESCE(pm.description, 'Unknown') AS description, p.amount_ore, p.currency, p.is_change`,
      sql`JOIN transaction_payments p ON p.transaction_id = t.id LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id ORDER BY t.receipt_number`
    ),
    executor.execute(sql`
      SELECT z.id AS z_id, m.movement_number, m.type, m.amount_ore, m.reason, COALESCE(m.occurred_at, m.created_at) AS at
      FROM z_reports z
      LEFT JOIN z_reports p ON p.merchant_id = z.merchant_id AND p.scope_key = z.scope_key AND p.z_number = z.z_number - 1
      JOIN cash_movements m ON m.merchant_id = z.merchant_id AND m.device_id IS NOT DISTINCT FROM z.device_id
       AND m.movement_number > COALESCE(p.cash_movement_watermark, 0) AND m.movement_number <= z.cash_movement_watermark
      WHERE z.id IN (${ids(reports)}) AND z.cash_movement_watermark IS NOT NULL
      ORDER BY m.movement_number`),
    // Z periods of one register follow each other without gaps, so every closed shift falls in exactly one report.
    executor.execute(sql`
      SELECT z.id AS z_id, s.id, s.end_time, s.cash_difference_ore, s.closing_cash_counted_ore
      FROM z_reports z
      LEFT JOIN z_reports p ON p.merchant_id = z.merchant_id AND p.scope_key = z.scope_key AND p.z_number = z.z_number - 1
      JOIN shifts s ON s.merchant_id = z.merchant_id AND s.device_id IS NOT DISTINCT FROM z.device_id
       AND s.end_time IS NOT NULL AND s.end_time <= z.period_end AND (p.id IS NULL OR s.end_time > p.period_end)
       AND COALESCE(s.cash_difference_ore, 0) <> 0
      WHERE z.id IN (${ids(reports)})
      ORDER BY s.end_time`),
    receipts(
      sql`m.transaction_id, m.kind, m.quantity_milli, m.unit_cost_ore, pr.name AS product_name`,
      sql`JOIN stock_movements m ON m.transaction_id = t.id AND m.kind IN ('sale','refund') JOIN products pr ON pr.id = m.product_id`,
      stocked
    ),
  ]);

  const byTx = new Map();
  for (const r of rowsOf(txRows)) {
    const tx = {
      id: r.id,
      receiptNumber: num(r.receipt_number),
      at: at(r.transaction_datetime),
      isRefund: Boolean(r.is_refund),
      originalReceipt: r.original_receipt == null ? null : num(r.original_receipt),
      customer: r.customer_number == null ? null : { number: num(r.customer_number), name: r.customer_name || null },
      netOre: num(r.net_amount_ore),
      vatOre: num(r.total_vat_amount_ore),
      grossOre: num(r.gross_amount_ore),
      roundingOre: num(r.rounding_ore),
      payments: [],
    };
    byTx.set(tx.id, tx);
    facts.get(r.z_id).transactions.push(tx);
  }
  for (const r of rowsOf(lineRows)) {
    facts.get(r.z_id).lines.push({
      transactionId: r.transaction_id,
      isRefund: Boolean(r.is_refund),
      productName: r.product_name,
      quantityMilli: num(r.quantity_milli),
      rateBps: num(r.line_vat_rate_bps),
      grossOre: num(r.line_gross_ore),
      discountOre: num(r.line_discount_ore),
      netOre: num(r.line_net_ore),
      vatOre: num(r.line_vat_ore),
      revenueCode: r.revenue_code ?? null,
      revenueName: r.revenue_name ?? null,
    });
  }
  for (const r of rowsOf(paymentRows)) {
    const payment = { code: r.code, description: r.description, amountOre: num(r.amount_ore), currency: r.currency || "DKK", isChange: Boolean(r.is_change) };
    byTx.get(r.transaction_id)?.payments.push(payment);
  }
  for (const r of rowsOf(movementRows)) {
    facts.get(r.z_id).cashMovements.push({ number: num(r.movement_number), type: r.type, amountOre: num(r.amount_ore), reason: r.reason, at: at(r.at) });
  }
  for (const r of rowsOf(shiftRows)) {
    facts.get(r.z_id).cashDifferences.push({ shiftId: r.id, endTime: at(r.end_time), differenceOre: num(r.cash_difference_ore), countedOre: r.closing_cash_counted_ore == null ? null : num(r.closing_cash_counted_ore) });
  }
  for (const z of stocked) facts.get(z.id).stock = [];
  for (const r of rowsOf(stockRows)) {
    facts.get(r.z_id).stock.push({
      transactionId: r.transaction_id,
      kind: r.kind,
      productName: r.product_name,
      quantityMilli: num(r.quantity_milli),
      unitCostOre: r.unit_cost_ore == null ? null : num(r.unit_cost_ore),
    });
  }

  for (const z of reports) reconcile(facts.get(z.id), z);
  return facts;
}

/** Adds up the receipts and compares them with the totals the Z-report stored when it was made. */
function reconcile(f, z) {
  const vat = new Map();
  for (const l of f.lines) {
    const v = vat.get(l.rateBps) || { rateBps: l.rateBps, netOre: 0, vatOre: 0, grossOre: 0 };
    v.netOre += l.netOre;
    v.vatOre += l.vatOre;
    v.grossOre += l.grossOre;
    vat.set(l.rateBps, v);
  }
  f.vat = [...vat.values()].sort((a, b) => b.rateBps - a.rateBps);

  const stored = parse(z.paymentBreakdown);
  const names = new Map(stored.map((p) => [p.code, p.description]));
  const payments = new Map();
  for (const tx of f.transactions) {
    for (const p of tx.payments) {
      // The name the Z-report printed, not today's name of the payment method.
      const row = payments.get(p.code) || { code: p.code, description: names.get(p.code) ?? p.description, amountOre: 0, saleOre: 0, refundOre: 0, currencies: new Set() };
      row.amountOre += p.amountOre;
      row[tx.isRefund ? "refundOre" : "saleOre"] += p.amountOre;
      row.currencies.add(p.currency);
      payments.set(p.code, row);
    }
  }
  f.payments = [...payments.values()].map(({ currencies, ...p }) => ({ ...p, currencies: [...currencies] })).sort((a, b) => a.code.localeCompare(b.code));
  f.roundingOre = f.transactions.reduce((sum, tx) => sum + tx.roundingOre, 0);

  const differences = [];
  const storedVat = new Map(parse(z.vatBreakdown).map((v) => [num(v.rateBps), v]));
  for (const rate of new Set([...storedVat.keys(), ...vat.keys()])) {
    const a = vat.get(rate) || { netOre: 0, vatOre: 0, grossOre: 0 };
    const b = storedVat.get(rate) || {};
    if (a.grossOre !== num(b.grossOre) || a.vatOre !== num(b.vatOre) || a.netOre !== num(b.netOre)) differences.push(`vat ${rate}`);
  }
  const storedPayments = new Map(stored.map((p) => [p.code, num(p.amountOre)]));
  for (const code of new Set([...storedPayments.keys(), ...payments.keys()])) {
    if ((payments.get(code)?.amountOre ?? 0) !== (storedPayments.get(code) ?? 0)) differences.push(`payment ${code}`);
  }
  if (f.roundingOre !== num(z.roundingOre)) differences.push("rounding");
  if (z.cashMovementWatermark != null) {
    const sum = (type) => f.cashMovements.filter((m) => m.type === type).reduce((s, m) => s + m.amountOre, 0);
    if (sum("cash_in") !== num(z.cashInOre) || sum("cash_out") !== num(z.cashOutOre)) differences.push("cash in/out");
  }
  if (differences.length) f.problems.push({ code: "facts_mismatch", detail: differences.join(", ") });
}

/** The waste, counts and corrections of one local day, valued at the buy price stored on each movement. */
export async function loadInventoryDayFacts(merchantId, day, { executor = db } = {}) {
  const { rows } = await executor.execute(sql`
    SELECT m.id, m.kind, m.quantity_milli, m.unit_cost_ore, m.reason, m.created_at, pr.name AS product_name
    FROM stock_movements m JOIN products pr ON pr.id = m.product_id
    WHERE m.merchant_id = ${merchantId} AND m.kind IN ('waste','count','adjust')
      AND m.created_at >= ${startOfLocalDay(day)} AND m.created_at <= ${endOfLocalDay(day)}
      AND NOT (m.kind = 'count' AND m.reason IS NOT DISTINCT FROM ${OPENING_COUNT})
    ORDER BY m.created_at, m.id`);
  return {
    source: { type: "inventory_day", key: day, merchantId, date: day, createdAt: endOfLocalDay(day) },
    movements: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      productName: r.product_name,
      quantityMilli: num(r.quantity_milli),
      unitCostOre: r.unit_cost_ore == null ? null : num(r.unit_cost_ore),
      reason: r.reason,
      at: at(r.created_at),
    })),
    problems: [],
  };
}

/** Local days, newest first, on which stock was adjusted, from `fromDay` up to yesterday. */
export async function listInventoryDays(merchantId, fromDay, { limit = 60, executor = db } = {}) {
  const yesterday = localDateString(new Date(Date.now() - 86_400_000));
  if (!fromDay || fromDay > yesterday) return [];
  const { rows } = await executor.execute(sql`
    SELECT DISTINCT to_char(m.created_at AT TIME ZONE ${env.DEFAULT_TIMEZONE}, 'YYYY-MM-DD') AS day
    FROM stock_movements m
    WHERE m.merchant_id = ${merchantId} AND m.kind IN ('waste','count','adjust')
      AND m.created_at >= ${startOfLocalDay(fromDay)} AND m.created_at <= ${endOfLocalDay(yesterday)}
      AND NOT (m.kind = 'count' AND m.reason IS NOT DISTINCT FROM ${OPENING_COUNT})
    ORDER BY day DESC
    LIMIT ${limit}`);
  return rows.map((r) => r.day);
}
