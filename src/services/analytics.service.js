import { sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";

const DEFAULT_TZ = "Europe/Copenhagen";
const MAX_RANGE_DAYS = 400;
const ore = (v) => Math.round(Number(v || 0)) / 100;

/** Validates YYYY-MM-DD bounds; the period is whole local days in the merchant's time zone. */
function periodFilter(from, to, timeZone = DEFAULT_TZ) {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new ApiError(400, "Invalid period.");
  if (end < start) throw new ApiError(400, "The period end must be on or after the start.");
  if ((end - start) / 86_400_000 > MAX_RANGE_DAYS) throw new ApiError(400, `Choose a period of at most ${MAX_RANGE_DAYS} days.`);
  return sql`t.transaction_datetime >= ((${from}::date)::timestamp AT TIME ZONE ${timeZone})
    AND t.transaction_datetime < (((${to}::date) + 1)::timestamp AT TIME ZONE ${timeZone})`;
}

const GROUPS = {
  product: (tz) => ({
    from: sql`transaction_lines l JOIN pos_transactions t ON t.id = l.transaction_id`,
    key: sql`COALESCE(l.product_id::text, l.product_code, l.product_name)`,
    label: sql`MAX(l.product_name)`,
    order: sql`gross DESC`,
    lineLevel: true,
    tz,
  }),
  category: (tz) => ({
    from: sql`transaction_lines l JOIN pos_transactions t ON t.id = l.transaction_id
      LEFT JOIN products p ON p.id = l.product_id
      LEFT JOIN product_categories c ON c.id = p.category_id`,
    key: sql`COALESCE(c.id::text, 'none')`,
    label: sql`COALESCE(MAX(c.name), 'Uncategorised')`,
    order: sql`gross DESC`,
    lineLevel: true,
    tz,
  }),
  day: (tz) => ({
    from: sql`pos_transactions t`,
    key: sql`to_char(t.transaction_datetime AT TIME ZONE ${tz}, 'YYYY-MM-DD')`,
    label: sql`to_char(MIN(t.transaction_datetime) AT TIME ZONE ${tz}, 'YYYY-MM-DD')`,
    order: sql`key ASC`,
    lineLevel: false,
  }),
  hour: (tz) => ({
    from: sql`pos_transactions t`,
    key: sql`lpad(extract(hour FROM t.transaction_datetime AT TIME ZONE ${tz})::int::text, 2, '0')`,
    label: sql`lpad(MIN(extract(hour FROM t.transaction_datetime AT TIME ZONE ${tz}))::int::text, 2, '0') || ':00'`,
    order: sql`key ASC`,
    lineLevel: false,
  }),
  staff: () => ({
    from: sql`pos_transactions t LEFT JOIN pos_staff_accounts s ON s.id = t.staff_user_id`,
    key: sql`COALESCE(t.staff_user_id::text, 'none')`,
    label: sql`COALESCE(MAX(s.username), 'No staff member')`,
    order: sql`gross DESC`,
    lineLevel: false,
  }),
  branch: () => ({
    from: sql`pos_transactions t LEFT JOIN branches b ON b.id = t.branch_id`,
    key: sql`COALESCE(t.branch_id::text, 'none')`,
    label: sql`COALESCE(MAX(b.name), 'No branch')`,
    order: sql`gross DESC`,
    lineLevel: false,
  }),
};

const SCREEN_ROW_LIMIT = 500;

/**
 * Sales grouped by product, category, day, hour of day, staff member, branch or payment method.
 * Live receipts only (training excluded). Refunds count negative, so figures are net of returns.
 * Groups of whole receipts (not products) also show sales and refunds apart.
 */
export async function getSalesAnalytics(merchantId, { from, to, groupBy = "product", timeZone = DEFAULT_TZ, allRows = false }) {
  const period = periodFilter(from, to, timeZone);
  const base = sql`t.merchant_id = ${merchantId} AND NOT t.is_training AND ${period}`;
  let rows;
  let rowCount = null;

  if (groupBy === "payment") {
    const result = await db.execute(sql`
      SELECT pm.id::text AS key, MAX(pm.code) AS code, MAX(pm.description) AS label,
        COUNT(DISTINCT t.id)::int AS transaction_count,
        COUNT(DISTINCT t.id) FILTER (WHERE t.original_transaction_id IS NULL AND NOT p.is_change)::int AS sale_count,
        COUNT(DISTINCT t.id) FILTER (WHERE t.original_transaction_id IS NOT NULL AND NOT p.is_change)::int AS refund_count,
        COALESCE(SUM(p.amount_ore) FILTER (WHERE t.original_transaction_id IS NULL), 0)::bigint AS sale_gross,
        COALESCE(SUM(p.amount_ore) FILTER (WHERE t.original_transaction_id IS NOT NULL), 0)::bigint AS refund_gross,
        COALESCE(SUM(p.amount_ore), 0)::bigint AS gross
      FROM transaction_payments p
      JOIN pos_transactions t ON t.id = p.transaction_id
      JOIN payment_methods pm ON pm.id = p.payment_method_id
      WHERE ${base}
      GROUP BY pm.id
      ORDER BY gross DESC`);
    rows = result.rows.map((r) => ({
      key: r.key,
      label: r.label ? `${r.label} (${r.code})` : r.code,
      code: r.code,
      transactionCount: r.transaction_count,
      saleCount: r.sale_count,
      refundCount: r.refund_count,
      // Money taken in and paid back by this method (refunds negative); grossAmount = the net of both.
      saleAmount: ore(r.sale_gross),
      refundAmount: ore(r.refund_gross),
      grossAmount: ore(r.gross),
    }));
  } else {
    const def = GROUPS[groupBy]?.(timeZone);
    if (!def) throw new ApiError(400, "Unknown grouping.");
    const measures = def.lineLevel
      ? sql`COALESCE(SUM(l.quantity_milli), 0)::bigint AS quantity_milli,
          COALESCE(SUM(l.line_net_ore), 0)::bigint AS net,
          COALESCE(SUM(l.line_vat_ore), 0)::bigint AS vat,
          COALESCE(SUM(l.line_gross_ore), 0)::bigint AS gross`
      : sql`NULL::bigint AS quantity_milli,
          COUNT(*) FILTER (WHERE t.original_transaction_id IS NULL)::int AS sale_count,
          COUNT(*) FILTER (WHERE t.original_transaction_id IS NOT NULL)::int AS refund_count,
          COALESCE(SUM(t.gross_amount_ore) FILTER (WHERE t.original_transaction_id IS NULL), 0)::bigint AS sale_gross,
          COALESCE(SUM(t.gross_amount_ore) FILTER (WHERE t.original_transaction_id IS NOT NULL), 0)::bigint AS refund_gross,
          COALESCE(SUM(t.net_amount_ore), 0)::bigint AS net,
          COALESCE(SUM(t.total_vat_amount_ore), 0)::bigint AS vat,
          COALESCE(SUM(t.gross_amount_ore), 0)::bigint AS gross`;
    const result = await db.execute(sql`
      SELECT ${def.key} AS key, ${def.label} AS label,
        COUNT(DISTINCT t.id)::int AS transaction_count,
        ${measures}
      FROM ${def.from}
      WHERE ${base}
      GROUP BY 1
      ORDER BY ${def.order}`);
    rowCount = result.rows.length;
    // The screen shows the largest groups; the CSV file always has every row.
    rows = (allRows ? result.rows : result.rows.slice(0, SCREEN_ROW_LIMIT)).map((r) => ({
      key: r.key,
      label: r.label,
      transactionCount: r.transaction_count,
      ...(def.lineLevel
        ? { quantity: Number(r.quantity_milli) / 1000 }
        : { saleCount: r.sale_count, refundCount: r.refund_count, saleAmount: ore(r.sale_gross), refundAmount: ore(r.refund_gross) }),
      netAmount: ore(r.net),
      vatAmount: ore(r.vat),
      grossAmount: ore(r.gross),
    }));
  }

  const totalsResult = await db.execute(sql`
    SELECT COUNT(*) FILTER (WHERE t.original_transaction_id IS NULL)::int AS sale_count,
      COUNT(*) FILTER (WHERE t.original_transaction_id IS NOT NULL)::int AS refund_count,
      COALESCE(SUM(t.net_amount_ore), 0)::bigint AS net,
      COALESCE(SUM(t.total_vat_amount_ore), 0)::bigint AS vat,
      COALESCE(SUM(t.gross_amount_ore), 0)::bigint AS gross,
      COALESCE(SUM(t.gross_amount_ore) FILTER (WHERE t.original_transaction_id IS NULL), 0)::bigint AS sales_gross
    FROM pos_transactions t
    WHERE ${base}`);
  const t = totalsResult.rows[0];
  const saleCount = t.sale_count;
  return {
    groupBy,
    period: { from, to, timeZone },
    rows,
    /** All groups in the period; larger than rows.length when the list was shortened. */
    rowCount: rowCount ?? rows.length,
    totals: {
      saleCount,
      refundCount: t.refund_count,
      netAmount: ore(t.net),
      vatAmount: ore(t.vat),
      grossAmount: ore(t.gross),
      averageSale: saleCount ? ore(Number(t.sales_gross) / saleCount) : 0,
    },
  };
}

/**
 * VAT (moms) summary for the VAT return: output VAT per rate, split into sales and refunds.
 * Live receipts only. The figure to report as "Salgsmoms" is totals.vatAmount.
 */
export async function getVatReport(merchantId, { from, to, timeZone = DEFAULT_TZ }) {
  const period = periodFilter(from, to, timeZone);
  const result = await db.execute(sql`
    SELECT l.line_vat_rate_bps AS rate_bps,
      COALESCE(SUM(l.line_net_ore) FILTER (WHERE t.original_transaction_id IS NULL), 0)::bigint AS sales_net,
      COALESCE(SUM(l.line_vat_ore) FILTER (WHERE t.original_transaction_id IS NULL), 0)::bigint AS sales_vat,
      COALESCE(SUM(l.line_net_ore) FILTER (WHERE t.original_transaction_id IS NOT NULL), 0)::bigint AS refund_net,
      COALESCE(SUM(l.line_vat_ore) FILTER (WHERE t.original_transaction_id IS NOT NULL), 0)::bigint AS refund_vat
    FROM transaction_lines l
    JOIN pos_transactions t ON t.id = l.transaction_id
    WHERE t.merchant_id = ${merchantId} AND NOT t.is_training AND ${period}
    GROUP BY l.line_vat_rate_bps
    ORDER BY l.line_vat_rate_bps DESC`);

  const rates = result.rows.map((r) => {
    const salesNet = Number(r.sales_net);
    const salesVat = Number(r.sales_vat);
    const refundNet = Number(r.refund_net);
    const refundVat = Number(r.refund_vat);
    return {
      rate: Number(r.rate_bps) / 100,
      salesNet: ore(salesNet),
      salesVat: ore(salesVat),
      refundNet: ore(refundNet),
      refundVat: ore(refundVat),
      netAmount: ore(salesNet + refundNet),
      vatAmount: ore(salesVat + refundVat),
      grossAmount: ore(salesNet + refundNet + salesVat + refundVat),
    };
  });
  const sumOre = (field) => Math.round(rates.reduce((s, r) => s + r[field] * 100, 0));
  const zeroRated = rates.filter((r) => r.rate === 0).reduce((s, r) => s + Math.round(r.netAmount * 100), 0);
  return {
    period: { from, to, timeZone },
    rates,
    totals: {
      netAmount: ore(sumOre("netAmount")),
      vatAmount: ore(sumOre("vatAmount")),
      grossAmount: ore(sumOre("grossAmount")),
      zeroRatedNet: ore(zeroRated),
    },
  };
}

/** Marks a DKK amount so it is always written with two decimals. */
const money = (v) => ({ money: Number(v || 0) });

const csvCell = (v) => {
  if (v === null || v === undefined) return "";
  if (typeof v === "object" && "money" in v) return v.money.toFixed(2).replace(".", ",");
  if (typeof v === "number") return String(v).replace(".", ",");
  const s = String(v);
  // Neutralise spreadsheet formulas in text cells, and quote when needed.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[";\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Danish Excel-friendly CSV: semicolon separated, decimal comma, UTF-8 BOM. */
export function toCsv(headers, rows) {
  return `\uFEFF${[headers, ...rows].map((r) => r.map(csvCell).join(";")).join("\r\n")}\r\n`;
}

export function salesAnalyticsCsv(report) {
  const lineLevel = report.rows.some((r) => "quantity" in r);
  const isPayment = report.groupBy === "payment";
  const headers = isPayment
    ? ["Betalingsmiddel", "Antal salg", "Salg (DKK)", "Antal returer", "Retur (DKK)", "Netto (DKK)"]
    : ["Gruppe", "Antal kvitteringer", ...(lineLevel ? ["Antal"] : []), "Netto (DKK)", "Moms (DKK)", "Brutto (DKK)"];
  const rows = report.rows.map((r) =>
    isPayment
      ? [r.label, r.saleCount, money(r.saleAmount), r.refundCount, money(r.refundAmount), money(r.grossAmount)]
      : [r.label, r.transactionCount, ...(lineLevel ? [r.quantity] : []), money(r.netAmount), money(r.vatAmount), money(r.grossAmount)]
  );
  return toCsv(headers, rows);
}

export function vatReportCsv(report) {
  return toCsv(
    ["Momssats (%)", "Salg netto", "Salg moms", "Retur netto", "Retur moms", "Netto i alt", "Moms i alt", "Brutto i alt"],
    [
      ...report.rates.map((r) =>
        [r.rate, ...[r.salesNet, r.salesVat, r.refundNet, r.refundVat, r.netAmount, r.vatAmount, r.grossAmount].map(money)]
      ),
      ["I alt", "", "", "", "", money(report.totals.netAmount), money(report.totals.vatAmount), money(report.totals.grossAmount)],
    ]
  );
}
