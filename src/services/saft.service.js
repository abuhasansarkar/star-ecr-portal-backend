/**
 * Danish SAF-T Cash Register export (Skattestyrelsen).
 *
 * Format: urn:StandardAuditFile-Taxation-CashRegister:DK, XSD v1.0.4 (compliance/saft/SAF-T.xsd),
 * technical description v2.0, code list v1.3.0, signature guideline v1.5.2. Element names and order
 * follow the XSD exactly; optional elements without data are left out (empty tags are errors).
 *
 * Signatures are never created here: every transaction was signed when it was completed
 * (utils/saftSignature.js). The exporter writes the stored values, after checking that they
 * still reproduce the signed string.
 */
import fs from "fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { endOfLocalDay, startOfLocalDay } from "../utils/localDate.js";
import { existsSync } from "fs";
import path from "path";
import crypto from "crypto";
import { and, asc, desc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { env } from "../config/env.js";
import {
  user as userTable,
  branches,
  posRegisters,
  posStaffAccounts,
  paymentMethods,
  taxes,
  products,
  productCategories,
  posTransactions,
  transactionLines,
  transactionPayments,
  saftExports,
  saftCertificates,
  zReports,
  electronicJournalEvents,
} from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { APP_VERSION } from "../utils/version.js";
import { assertMerchantRefsOwned } from "../utils/ownership.js";
import { appendJournalEvent } from "../utils/journal.js";
import { oreToDkk } from "../utils/pricing.js";
import {
  OWNER_EMP_ID,
  SAFT_NO_CVR,
  SAFT_TRANS_TYPE,
  WEB_REGISTER_ID,
  buildSaftSignedData,
  danishDateTime,
  saftAbsAmount,
  saftAmountType,
  verifySaftSignature,
} from "../utils/saftSignature.js";

export const SAFT_NAMESPACE = "urn:StandardAuditFile-Taxation-CashRegister:DK";
const SAFT_EXPORT_DIR = path.resolve(env.SAFT_STORAGE_DIR);
const WEB_SCOPE = "web";
const HQ_LOCATION = "HQ";

const BASIC = {
  ARTICLE_GROUP: "04",
  LINE_TYPE: "05",
  DISCOUNT: "08",
  TRANSACTION: "11",
  PAYMENT: "12",
  EVENT: "13",
};
const LINE_SALE = "L-SALE";
const LINE_RETURN = "L-RETURN";
const DISCOUNT_LINE = "D-LINE";
const EVENT_Z_REPORT = "E-ZREPORT";
const EVENT_X_REPORT = "E-XREPORT";

/**
 * Journal event type -> SAF-T event basic (code list v1.3.0, basicType 13). Z_REPORT is not
 * mapped: Z-reports are exported from z_reports with their full report (13009).
 */
const JOURNAL_EVENTS = {
  STAFF_LOGIN: { id: "E-LOGIN", code: "13003", desc: "Medarbejder logget ind" },
  STAFF_LOGOUT: { id: "E-LOGOUT", code: "13004", desc: "Medarbejder logget ud" },
  SHIFT_OPEN: { id: "E-SHIFTOPEN", code: "13999", desc: "Vagt åbnet (byttepenge talt op)" },
  SHIFT_CLOSE: { id: "E-SHIFTCLOSE", code: "13999", desc: "Vagt lukket (kasse optalt)" },
  CASH_IN: { id: "E-CASHIN", code: "13999", desc: "Kontant indbetaling i kassen" },
  CASH_OUT: { id: "E-CASHOUT", code: "13999", desc: "Kontant udbetaling fra kassen" },
  SALE: { id: "E-SALESRECEIPT", code: "13012", desc: "Salgskvittering udskrevet" },
  REFUND: { id: "E-RETURNRECEIPT", code: "13013", desc: "Returkvittering udskrevet" },
  TRAINING_SALE: { id: "E-TRAINING", code: "13017", desc: "Træningskvittering" },
  TRAINING_REFUND: { id: "E-TRAINING", code: "13017", desc: "Træningskvittering" },
  RECEIPT_COPY: { id: "E-COPY", code: "13014", desc: "Kopikvittering udskrevet" },
  RECEIPT_EMAIL: { id: "E-COPYEMAIL", code: "13014", desc: "Kopikvittering sendt pr. e-mail" },
  X_REPORT: { id: EVENT_X_REPORT, code: "13008", desc: "X-rapport" },
  SAFT_EXPORT: { id: "E-JOURNALEXPORT", code: "13020", desc: "SAF-T eksport af elektronisk journal" },
  SAFT_SIGNATURE_BACKFILL: { id: "E-SIGNBACKFILL", code: "13999", desc: "SAF-T signering af tidligere transaktioner" },
};

function journalEventSpec(eventType) {
  const known = JOURNAL_EVENTS[eventType];
  if (known) return known;
  const type = String(eventType || "EVENT").toUpperCase().replace(/[^A-Z0-9_]/g, "");
  return { id: clip(`E-${type || "EVENT"}`, 36), code: "13999", desc: `Hændelse: ${eventType || "ukendt"}` };
}

function parseJson(value) {
  if (value === null || value === undefined || value === "") return {};
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function journalEventText(e, data) {
  switch (e.eventType) {
    case "SALE":
    case "TRAINING_SALE":
      return data.receiptNumber != null ? `Kvittering nr. ${data.receiptNumber}` : null;
    case "REFUND":
    case "TRAINING_REFUND":
      return data.refundReceiptNumber != null
        ? `Returkvittering nr. ${data.refundReceiptNumber} (retur af nr. ${data.originalReceiptNumber})`
        : null;
    case "RECEIPT_COPY":
    case "RECEIPT_EMAIL":
      return data.receiptNumber != null ? `Kopi af kvittering nr. ${data.receiptNumber}` : null;
    case "X_REPORT":
      return data.nextZNumber != null ? `X-rapport før Z-rapport nr. ${data.nextZNumber}` : "X-rapport";
    case "CASH_IN":
    case "CASH_OUT":
      return data.amount != null ? `${data.amount} DKK: ${String(data.reason || "").slice(0, 150)}` : null;
    case "SAFT_EXPORT":
      return data.periodStart ? `Eksport ${data.periodStart} - ${data.periodEnd}` : null;
    default:
      return null;
  }
}
const GROUP_MISC = "G-MISC";
const NONE = "NONE";

const SOFTWARE_VERSION = APP_VERSION;

// ---------------------------------------------------------------- formatting helpers

// Characters XML 1.0 does not allow, not even escaped (a barcode scanner or an import can leave them in a name).
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

function escapeXml(value) {
  return String(value ?? "")
    .toWellFormed()
    .replace(NOT_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function clip(value, max) {
  const s = String(value ?? "").trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** Signed Amount2decimals (e.g. paid amounts, rounding, report totals). */
function amount(ore) {
  const v = Number(ore || 0) / 100;
  return (Object.is(v, -0) ? 0 : v).toFixed(2);
}

function vatPercent(rateBps) {
  return (Number(rateBps || 0) / 100).toFixed(2);
}

function vatCodeFor(rateBps) {
  return `MOMS${Number(rateBps || 0) / 100}`;
}

function articleGroupId(categoryId) {
  return categoryId ? `G-${categoryId.replace(/-/g, "").slice(0, 16)}` : GROUP_MISC;
}

function paymentBasicId(code) {
  return clip(`P-${String(code || "UNKNOWN").toUpperCase()}`, 36);
}

/** Maps the merchant's payment method code to SKAT's predefined payment code (code list v1.3.0). */
function predefinedPaymentCode(code) {
  const c = String(code || "").toUpperCase();
  if (c === "CASH" || c === "KONTANT") return "12001";
  // Before the cards: GIFTCARD, GAVEKORT and CREDITNOTE contain CARD, KORT and CREDIT.
  if (/GIFT|GAVEKORT/.test(c)) return "12005";
  if (/CREDIT_?-?NOTE|TILGODE/.test(c)) return "12010";
  if (/MOBILEPAY|VIPPS|MOBILE|APPLEPAY|GOOGLEPAY/.test(c)) return "12011";
  if (/CREDIT|VISA|MASTERCARD|AMEX|DINERS/.test(c)) return "12003";
  if (/DANKORT|DEBIT|CARD|KORT/.test(c)) return "12002";
  if (/BANK|TRANSFER|OVERFORSEL/.test(c)) return "12004";
  if (/CHECK|CHEQUE/.test(c)) return "12009";
  if (/DEPOSIT|PANT/.test(c)) return "12008";
  return "12999";
}

/** "Vestergade 12, 2. th." -> { streetname: "Vestergade", number: "12", additional: "2. th." } */
function splitStreet(street, number) {
  const s = String(street || "").trim();
  if (number) return { streetname: s || "-", number: String(number).trim(), additional: null };
  const m = s.match(/^(.*?\S)\s+(\d+\s?[A-Za-z]?)(?:\s*,\s*(.+))?$/);
  if (m) return { streetname: m[1], number: m[2].replace(/\s+/g, ""), additional: m[3] || null };
  return { streetname: s || "-", number: "-", additional: null };
}

function rowsOf(result) {
  return result?.rows ?? result ?? [];
}

/** Indented XML writer that leaves out optional elements without a value. */
class XmlWriter {
  constructor() {
    this.lines = ['<?xml version="1.0" encoding="UTF-8"?>'];
    this.depth = 0;
  }
  open(name, attrs = "") {
    this.lines.push(`${"  ".repeat(this.depth)}<${name}${attrs}>`);
    this.depth++;
  }
  close(name) {
    this.depth--;
    this.lines.push(`${"  ".repeat(this.depth)}</${name}>`);
  }
  el(name, value) {
    if (value === null || value === undefined || value === "") return;
    this.lines.push(`${"  ".repeat(this.depth)}<${name}>${escapeXml(value)}</${name}>`);
  }
  toString() {
    return `${this.lines.join("\n")}\n`;
  }
}

function writeAddress(x, tag, a) {
  x.open(tag);
  x.el("streetname", clip(a.streetname || "-", 100));
  x.el("number", clip(a.number || "-", 20));
  x.el("additionalAddressDetails", a.additional ? clip(a.additional, 20) : null);
  x.el("city", clip(a.city || "-", 50));
  x.el("postalCode", clip(a.postalCode || "-", 20));
  x.el("country", "DK");
  x.close(tag);
}

// ---------------------------------------------------------------- data loading

/**
 * Figures of an X- or Z-report that the report row does not store. `r` is
 * { scopeKey, fromLive, toLive, periodStart, periodEnd, copiesFrom }: the live receipts are those
 * numbered fromLive < n <= toLive in the scope; receipt copies are counted by when they were made,
 * after the previous Z-report (copiesFrom) up to this report.
 */
async function loadReportBreakdown(merchantId, r) {
  const deviceFilter = r.scopeKey === WEB_SCOPE ? sql`t.device_id IS NULL` : sql`t.device_id = ${r.scopeKey}`;
  const range = sql`t.merchant_id = ${merchantId} AND NOT t.is_training AND ${deviceFilter}
    AND t.receipt_number > ${r.fromLive} AND t.receipt_number <= ${r.toLive}`;
  const shiftDevice = r.scopeKey === WEB_SCOPE ? sql`s.device_id IS NULL` : sql`s.device_id = ${r.scopeKey}`;
  const shiftFrom = r.periodStart ? sql`AND s.start_time > ${new Date(r.periodStart)}` : sql``;
  const copiesFrom = r.copiesFrom ? sql`AND e.event_datetime > ${new Date(r.copiesFrom)}` : sql``;

  const [artGroups, empArtGroups, empPayments, [misc], [cashBox], [voided], floats, [copies]] = await Promise.all([
    db.execute(sql`
      SELECT p.category_id AS category_id, COUNT(DISTINCT t.id)::int AS num, COALESCE(SUM(l.line_gross_ore), 0)::bigint AS amount
      FROM transaction_lines l JOIN pos_transactions t ON t.id = l.transaction_id
      LEFT JOIN products p ON p.id = l.product_id
      WHERE ${range} AND t.original_transaction_id IS NULL
      GROUP BY p.category_id`),
    db.execute(sql`
      SELECT t.staff_user_id AS staff_id, p.category_id AS category_id, COUNT(DISTINCT t.id)::int AS num,
        COALESCE(SUM(l.line_gross_ore), 0)::bigint AS amount
      FROM transaction_lines l JOIN pos_transactions t ON t.id = l.transaction_id
      LEFT JOIN products p ON p.id = l.product_id
      WHERE ${range} AND t.original_transaction_id IS NULL
      GROUP BY t.staff_user_id, p.category_id`),
    db.execute(sql`
      SELECT t.staff_user_id AS staff_id, COALESCE(pm.code, 'UNKNOWN') AS code,
        COUNT(DISTINCT p.transaction_id) FILTER (WHERE NOT p.is_change)::int AS num, COALESCE(SUM(p.amount_ore), 0)::bigint AS amount
      FROM transaction_payments p JOIN pos_transactions t ON t.id = p.transaction_id
      LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
      WHERE ${range}
      GROUP BY t.staff_user_id, pm.code ORDER BY pm.code`),
    db.execute(sql`
      SELECT COUNT(*) FILTER (WHERE l.line_discount_ore <> 0)::int AS discount_num,
        COALESCE(SUM(l.line_discount_ore) FILTER (WHERE l.line_discount_ore <> 0), 0)::bigint AS discount_amount
      FROM transaction_lines l JOIN pos_transactions t ON t.id = l.transaction_id
      WHERE ${range} AND t.original_transaction_id IS NULL`).then(rowsOf),
    db.execute(sql`
      SELECT COUNT(DISTINCT t.id)::int AS num
      FROM pos_transactions t JOIN transaction_payments p ON p.transaction_id = t.id
      JOIN payment_methods pm ON pm.id = p.payment_method_id
      WHERE ${range} AND pm.is_digital = false`).then(rowsOf),
    db.execute(sql`
      SELECT COUNT(*)::int AS num, COALESCE(SUM(t.gross_amount_ore), 0)::bigint AS amount
      FROM pos_transactions t WHERE ${range} AND t.status = 'voided'`).then(rowsOf),
    db.execute(sql`
      SELECT s.staff_user_id AS staff_id, COALESCE(SUM(s.opening_float_ore), 0)::bigint AS amount
      FROM shifts s WHERE s.merchant_id = ${merchantId} AND ${shiftDevice}
        AND s.start_time <= ${new Date(r.periodEnd)} ${shiftFrom}
      GROUP BY s.staff_user_id`).then(rowsOf),
    db.execute(sql`
      SELECT COUNT(*)::int AS num, COALESCE(SUM(t.gross_amount_ore), 0)::bigint AS amount
      FROM electronic_journal_events e JOIN pos_transactions t ON t.id = e.transaction_id
      WHERE e.merchant_id = ${merchantId} AND e.event_type IN ('RECEIPT_COPY', 'RECEIPT_EMAIL')
        AND NOT t.is_training AND ${deviceFilter}
        AND e.event_datetime <= ${new Date(r.periodEnd)} ${copiesFrom}`).then(rowsOf),
  ]);

  const empFloats = floats.map((f) => ({ staffId: f.staff_id, amountOre: Number(f.amount) }));

  return {
    artGroups: rowsOf(artGroups).map((r) => ({ categoryId: r.category_id, num: Number(r.num), amountOre: Number(r.amount) })),
    empArtGroups: rowsOf(empArtGroups).map((g) => ({ staffId: g.staff_id, categoryId: g.category_id, num: Number(g.num), amountOre: Number(g.amount) })),
    empPayments: rowsOf(empPayments).map((p) => ({ staffId: p.staff_id, code: p.code, num: Number(p.num), amountOre: Number(p.amount) })),
    discountNum: Number(misc?.discount_num || 0),
    discountOre: Number(misc?.discount_amount || 0),
    cashBoxNum: Number(cashBox?.num || 0),
    voidNum: Number(voided?.num || 0),
    voidOre: Number(voided?.amount || 0),
    openingFloatOre: empFloats.reduce((sum, f) => sum + f.amountOre, 0),
    empFloats: empFloats.filter((f) => f.amountOre !== 0),
    copyNum: Number(copies?.num || 0),
    copyOre: Number(copies?.amount || 0),
  };
}

function groupBy(rows, keyOf) {
  const map = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

/** Runs a lookup in portions: PostgreSQL accepts at most 65,535 parameters in one query. */
async function inChunks(ids, load, size = 5000) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) {
    for (const row of await load(ids.slice(i, i + size))) out.push(row);
  }
  return out;
}

async function loadExportData(merchantId, { branchId, deviceId, start, end }) {
  const conditions = [
    eq(posTransactions.merchantId, merchantId),
    gte(posTransactions.transactionDatetime, start),
    lte(posTransactions.transactionDatetime, end),
  ];
  if (branchId) conditions.push(eq(posTransactions.branchId, branchId));
  if (deviceId) conditions.push(eq(posTransactions.deviceId, deviceId));

  const [txs, [merchant], branchRows, registerRows, staffRows, methodRows, taxRows, allZ, journalRows] = await Promise.all([
    db
      .select()
      .from(posTransactions)
      .where(and(...conditions))
      .orderBy(asc(posTransactions.saftRegisterId), asc(posTransactions.saftChainSeq), asc(posTransactions.receiptNumber)),
    db.select().from(userTable).where(eq(userTable.id, merchantId)).limit(1),
    db.select().from(branches).where(eq(branches.merchantId, merchantId)),
    db.select().from(posRegisters).where(eq(posRegisters.merchantId, merchantId)),
    db.select().from(posStaffAccounts).where(eq(posStaffAccounts.merchantId, merchantId)),
    db.select().from(paymentMethods).where(eq(paymentMethods.merchantId, merchantId)),
    db.select().from(taxes).where(eq(taxes.merchantId, merchantId)),
    db.select().from(zReports).where(eq(zReports.merchantId, merchantId)).orderBy(asc(zReports.scopeKey), asc(zReports.zNumber)),
    db
      .select()
      .from(electronicJournalEvents)
      .where(
        and(
          eq(electronicJournalEvents.merchantId, merchantId),
          gte(electronicJournalEvents.eventDatetime, start),
          lte(electronicJournalEvents.eventDatetime, end),
          ne(electronicJournalEvents.eventType, "Z_REPORT")
        )
      )
      .orderBy(asc(electronicJournalEvents.eventDatetime), asc(electronicJournalEvents.chainSeq)),
  ]);

  const unsigned = txs.filter((t) => !t.saftSignature || !t.saftSignedData);
  if (unsigned.length) {
    throw new ApiError(
      409,
      `${unsigned.length} transaction(s) in this period have no SAF-T signature (recorded before signing was introduced). Run "npm run saft:backfill-signatures" once before exporting.`
    );
  }

  const txIds = txs.map((t) => t.id);
  const [allLines, allPayments] = txIds.length
    ? await Promise.all([
        inChunks(txIds, (ids) => db.select().from(transactionLines).where(inArray(transactionLines.transactionId, ids)).orderBy(asc(transactionLines.sequenceNo))),
        inChunks(txIds, (ids) => db.select().from(transactionPayments).where(inArray(transactionPayments.transactionId, ids))),
      ])
    : [[], []];

  const productIds = [...new Set(allLines.map((l) => l.productId).filter(Boolean))];
  const productRows = productIds.length
    ? await inChunks(productIds, (ids) =>
        db.select({ id: products.id, categoryId: products.categoryId, createdAt: products.createdAt }).from(products).where(inArray(products.id, ids))
      )
    : [];

  // Z-reports taken in the period, for the registers this export covers.
  const registerById = new Map(registerRows.map((r) => [r.id, r]));
  const prevZByKey = new Map();
  const zInPeriod = [];
  const exportsWeb = !deviceId && (!branchId || txs.some((t) => t.saftRegisterId === WEB_REGISTER_ID));
  const inScope = (scopeKey) => {
    if (deviceId && scopeKey !== deviceId) return false;
    if (branchId && scopeKey !== WEB_SCOPE && registerById.get(scopeKey)?.branchId !== branchId) return false;
    if (scopeKey === WEB_SCOPE && !exportsWeb) return false;
    return true;
  };
  const zLast = new Map();
  for (const z of allZ) {
    const previous = zLast.get(z.scopeKey) || null;
    zLast.set(z.scopeKey, z);
    if (z.createdAt < start || z.createdAt > end) continue;
    if (!inScope(z.scopeKey)) continue;
    prevZByKey.set(z.id, previous);
    zInPeriod.push(z);
  }
  const reportBreakdowns = new Map();
  for (const z of zInPeriod) {
    const previous = prevZByKey.get(z.id);
    reportBreakdowns.set(
      z.id,
      await loadReportBreakdown(merchantId, {
        scopeKey: z.scopeKey,
        fromLive: previous?.receiptWatermark ?? 0,
        toLive: z.receiptWatermark,
        periodStart: z.periodStart,
        periodEnd: z.periodEnd,
        copiesFrom: previous?.createdAt ?? null,
      })
    );
  }

  // Cash register events from the electronic journal. Printed X-reports carry their figures.
  const zById = new Map(allZ.map((z) => [z.id, z]));
  const journalEvents = journalRows
    .filter((e) => inScope(e.deviceId || WEB_SCOPE))
    .map((e) => ({ ...e, parsed: parseJson(e.data) }));
  for (const e of journalEvents) {
    const d = e.parsed;
    if (e.eventType !== "X_REPORT" || d.receiptWatermark === undefined || !Array.isArray(d.vatBreakdown)) continue;
    const previousZ = d.previousZReportId ? zById.get(d.previousZReportId) : null;
    reportBreakdowns.set(
      `journal:${e.id}`,
      await loadReportBreakdown(merchantId, {
        scopeKey: d.scope || e.deviceId || WEB_SCOPE,
        fromLive: Number(d.previousReceiptWatermark || 0),
        toLive: Number(d.receiptWatermark || 0),
        periodStart: d.periodStart || null,
        periodEnd: e.eventDatetime,
        copiesFrom: previousZ?.createdAt ?? null,
      })
    );
  }

  const categoryIds = new Set(productRows.map((p) => p.categoryId).filter(Boolean));
  for (const b of reportBreakdowns.values()) {
    for (const g of [...b.artGroups, ...b.empArtGroups]) if (g.categoryId) categoryIds.add(g.categoryId);
  }
  const categoryRows = categoryIds.size
    ? await db
        .select({ id: productCategories.id, name: productCategories.name })
        .from(productCategories)
        .where(inArray(productCategories.id, [...categoryIds]))
    : [];

  const keyVersions = [...new Set(txs.map((t) => t.saftKeyVersion).filter(Boolean))];
  const certificateRows = keyVersions.length
    ? await db.select().from(saftCertificates).where(inArray(saftCertificates.keyVersion, keyVersions))
    : [];
  const certificateByVersion = new Map(certificateRows.map((c) => [c.keyVersion, c]));
  const missingCert = keyVersions.find((v) => !certificateByVersion.has(v));
  if (missingCert) throw new ApiError(500, `No certificate stored for SAF-T key version ${missingCert}.`);

  return {
    merchant,
    branchId,
    txs,
    linesByTx: groupBy(allLines, (l) => l.transactionId),
    paymentsByTx: groupBy(allPayments, (p) => p.transactionId),
    branchRows,
    registerRows,
    staffRows,
    methodRows,
    taxRows,
    productById: new Map(productRows.map((p) => [p.id, p])),
    categoryById: new Map(categoryRows.map((c) => [c.id, c])),
    zInPeriod,
    journalEvents,
    reportBreakdowns,
    certificateByVersion,
    start,
    end,
  };
}

// ---------------------------------------------------------------- XML

/** Re-creates the signed string from the stored columns; a mismatch means the row was altered. */
function assertSignatureInputsIntact(t) {
  const signedParts = t.saftSignedData.split(";");
  const rebuilt = buildSaftSignedData({
    previousSignature: signedParts[0],
    nr: t.saftNr,
    transID: t.id,
    transType: t.saftTransType,
    transDate: t.saftTransDate,
    transTime: t.saftTransTime,
    empID: t.saftEmpId,
    transAmntIn: saftAbsAmount(t.grossAmountOre),
    transAmntEx: saftAbsAmount(t.netAmountOre),
    registerID: t.saftRegisterId,
    companyIdent: signedParts[signedParts.length - 1],
  });
  if (rebuilt !== t.saftSignedData) {
    throw new ApiError(500, `Transaction ${t.id} no longer matches its SAF-T signature input. The electronic journal may have been altered.`);
  }
  return signedParts[signedParts.length - 1];
}

export function buildSaftXml(data, generatedAt) {
  const { merchant, txs, linesByTx, paymentsByTx, staffRows, methodRows, taxRows, registerRows, branchRows } = data;
  const cvr = merchant?.cvr || SAFT_NO_CVR;
  const companyName = clip(merchant?.companyName || merchant?.name || "-", 100);
  const warnings = [];

  const methodById = new Map(methodRows.map((m) => [m.id, m]));
  const methodByCode = new Map(methodRows.map((m) => [m.code.toUpperCase(), m]));
  const staffById = new Map(staffRows.map((s) => [s.id, s]));
  const registerById = new Map(registerRows.map((r) => [r.id, r]));
  const registerByTerminal = new Map(registerRows.map((r) => [r.terminalId, r]));
  const branchById = new Map(branchRows.map((b) => [b.id, b]));

  // ---- master data collected from what the file references
  const basics = new Map();
  const addBasic = (basicType, basicID, basicDesc, predefinedBasicID = null) => {
    if (!basics.has(basicID)) basics.set(basicID, { basicType, basicID, predefinedBasicID, basicDesc: clip(basicDesc || basicID, 999) });
    return basicID;
  };
  addBasic(BASIC.TRANSACTION, SAFT_TRANS_TYPE.SALE, "Kontantsalg", "11001");
  addBasic(BASIC.TRANSACTION, SAFT_TRANS_TYPE.RETURN, "Varer retur", "11013");
  addBasic(BASIC.LINE_TYPE, LINE_SALE, "Salg");
  addBasic(BASIC.LINE_TYPE, LINE_RETURN, "Retur");
  addBasic(BASIC.ARTICLE_GROUP, GROUP_MISC, "Øvrige varer");
  const paymentType = (code) => {
    const method = methodByCode.get(String(code || "").toUpperCase());
    return addBasic(BASIC.PAYMENT, paymentBasicId(code), method?.description || code || "Ukendt betalingsform", predefinedPaymentCode(code));
  };
  const articleGroup = (categoryId) => {
    if (!categoryId) return GROUP_MISC;
    return addBasic(BASIC.ARTICLE_GROUP, articleGroupId(categoryId), data.categoryById.get(categoryId)?.name || "Varegruppe");
  };

  const employeeIds = new Set();
  const employeeFor = (staffId) => {
    const id = staffId || OWNER_EMP_ID;
    employeeIds.add(id);
    return id;
  };

  const vatRates = new Map();
  const addVatRate = (rateBps, enteredAt) => {
    const key = Number(rateBps || 0);
    const date = enteredAt ? danishDateTime(enteredAt).date : danishDateTime(data.start).date;
    const known = vatRates.get(key);
    if (!known || date < known) vatRates.set(key, date);
    return vatCodeFor(key);
  };
  for (const t of taxRows) if (t.isActive) addVatRate(t.rateBps, t.createdAt);

  const articles = new Map();
  const seenPaymentRefs = new Set();

  // ---- registers and locations
  const registers = new Map();
  const locationKeyFor = (registerId, deviceId) => {
    if (registerId === WEB_REGISTER_ID) return data.branchId || HQ_LOCATION;
    const device = (deviceId && registerById.get(deviceId)) || registerByTerminal.get(registerId);
    return device?.branchId || HQ_LOCATION;
  };
  const registerFor = (registerId, deviceId) => {
    if (!registers.has(registerId)) {
      const device = (deviceId && registerById.get(deviceId)) || registerByTerminal.get(registerId);
      registers.set(registerId, {
        registerID: registerId,
        regDesc: registerId === WEB_REGISTER_ID ? "Portal web terminal" : device?.name || null,
        locationKey: locationKeyFor(registerId, deviceId),
        events: [],
        transactions: [],
      });
    }
    return registers.get(registerId);
  };

  const totals = { netOre: 0, vatOre: 0, grossOre: 0, transactionCount: 0, trainingCount: 0 };
  let devSigned = false;
  let eventCount = 0;
  const unnamedStaff = new Set();
  let cvrMismatch = 0;
  const verificationKeys = new Map();

  for (const t of txs) {
    const signedCvr = assertSignatureInputsIntact(t);
    if (signedCvr !== cvr) cvrMismatch++;
    const certificate = data.certificateByVersion.get(t.saftKeyVersion);
    if (!certificate?.certificatePem) throw new ApiError(500, "Missing SAF-T verification certificate.");
    if (!verificationKeys.has(t.saftKeyVersion)) {
      verificationKeys.set(t.saftKeyVersion, crypto.createPublicKey(certificate.certificatePem));
    }
    if (!verifySaftSignature(t.saftSignedData, t.saftSignature, verificationKeys.get(t.saftKeyVersion))) {
      throw new ApiError(500, `Invalid SAF-T signature for transaction ${t.id}.`);
    }
    if (certificate.isDevelopmentKey) devSigned = true;
    registerFor(t.saftRegisterId, t.deviceId).transactions.push(t);
    employeeFor(t.saftEmpId === OWNER_EMP_ID ? null : t.saftEmpId);
    if (t.isTraining) {
      totals.trainingCount++;
    } else {
      totals.transactionCount++;
      totals.netOre += t.netAmountOre;
      totals.vatOre += t.totalVatAmountOre;
      totals.grossOre += t.grossAmountOre;
    }
  }
  if (cvrMismatch) {
    warnings.push(`${cvrMismatch} transaction(s) were signed with another CVR than ${cvr}; SKAT's verification will reject their signatures.`);
  }
  if (devSigned) {
    warnings.push("Some transactions were signed with a development key, not an OCES3 certificate. SKAT will not accept this file.");
  }

  const registerIdForDevice = (deviceId) => (deviceId ? registerById.get(deviceId)?.terminalId || deviceId : WEB_REGISTER_ID);
  for (const z of data.zInPeriod) {
    const deviceId = z.scopeKey === WEB_SCOPE ? null : z.scopeKey;
    registerFor(registerIdForDevice(deviceId), deviceId).events.push({ at: z.createdAt, z });
  }
  for (const e of data.journalEvents || []) {
    registerFor(registerIdForDevice(e.deviceId), e.deviceId).events.push({ at: e.eventDatetime, e });
  }
  for (const reg of registers.values()) reg.events.sort((a, b) => new Date(a.at) - new Date(b.at));
  if (!registers.size) registerFor(WEB_REGISTER_ID, null);

  const x = new XmlWriter();
  const created = danishDateTime(generatedAt);
  const from = danishDateTime(data.start);
  const to = danishDateTime(data.end);
  const startYear = from.date.slice(0, 4);
  const endYear = to.date.slice(0, 4);

  x.open("auditfile", ` xmlns="${SAFT_NAMESPACE}"`);

  // ---- header
  x.open("header");
  x.el("fiscalYear", startYear === endYear ? startYear : `${startYear}-${endYear}`);
  x.el("startDate", `${startYear}-01-01`);
  x.el("endDate", `${endYear}-12-31`);
  x.el("curCode", env.DEFAULT_CURRENCY);
  x.el("dateCreated", created.date);
  x.el("timeCreated", created.time);
  x.el("softwareDesc", "StarPay Portal");
  x.el("softwareVersion", clip(SOFTWARE_VERSION, 20));
  x.el("softwareCompanyName", "StarPay");
  x.el("auditfileVersion", env.SAFT_VERSION);
  x.el("headerComment", `Udtræk ${from.date} ${from.time} - ${to.date} ${to.time}`);
  x.close("header");

  // ---- company (master data is written after the transactions are walked, so build the body first)
  const body = new XmlWriter();
  body.lines = [];
  body.depth = 2;

  const locations = new Map();
  for (const reg of registers.values()) {
    if (!locations.has(reg.locationKey)) locations.set(reg.locationKey, []);
    locations.get(reg.locationKey).push(reg);
  }
  const locationKeys = [...locations.keys()].sort((a, b) => (a === HQ_LOCATION ? -1 : b === HQ_LOCATION ? 1 : 0));

  const merchantAddress = {
    ...splitStreet(merchant?.addressStreet, merchant?.addressNumber),
    city: merchant?.city,
    postalCode: merchant?.postCode,
  };

  for (const key of locationKeys) {
    const branch = key === HQ_LOCATION ? null : branchById.get(key);
    body.open("location");
    body.el("name", clip(branch?.name || companyName, 100));
    writeAddress(
      body,
      "streetAddress",
      branch && (branch.addressStreet || branch.addressCity)
        ? { ...splitStreet(branch.addressStreet), city: branch.addressCity, postalCode: branch.addressPostal }
        : merchantAddress
    );

    for (const reg of locations.get(key).sort((a, b) => a.registerID.localeCompare(b.registerID))) {
      body.open("cashregister");
      body.el("registerID", clip(reg.registerID, 100));
      body.el("regDesc", reg.regDesc ? clip(reg.regDesc, 999) : null);

      const reportCtx = { reg, cvr, companyName, paymentType, articleGroup, employeeFor, addVatRate, addBasic };
      for (const ev of reg.events) {
        const at = danishDateTime(ev.at);
        if (ev.z) {
          const z = ev.z;
          addBasic(BASIC.EVENT, EVENT_Z_REPORT, "Z-rapport", "13009");
          body.open("event");
          body.el("eventID", z.id);
          body.el("eventType", EVENT_Z_REPORT);
          body.el("empID", employeeFor(null));
          body.el("eventDate", at.date);
          body.el("eventTime", at.time);
          body.el("eventText", `Z-rapport nr. ${z.zNumber}`);
          writeReport(body, { ...reportCtx, type: "Z report", reportID: String(z.zNumber), r: z, b: data.reportBreakdowns.get(z.id), at });
          body.close("event");
          continue;
        }
        const e = ev.e;
        const spec = journalEventSpec(e.eventType);
        addBasic(BASIC.EVENT, spec.id, spec.desc, spec.code);
        body.open("event");
        body.el("eventID", String(e.id));
        body.el("eventType", spec.id);
        body.el("transID", e.transactionId || null);
        body.el("empID", employeeFor(e.staffUserId && staffById.has(e.staffUserId) ? e.staffUserId : null));
        body.el("eventDate", at.date);
        body.el("eventTime", at.time);
        const text = journalEventText(e, e.parsed);
        body.el("eventText", text ? clip(text, 9999) : null);
        const xBreakdown = data.reportBreakdowns.get(`journal:${e.id}`);
        if (e.eventType === "X_REPORT" && xBreakdown) {
          writeReport(body, { ...reportCtx, type: "X report", reportID: `X-${e.id}`, r: e.parsed, b: xBreakdown, at });
        }
        body.close("event");
        eventCount++;
      }

      for (const t of reg.transactions) {
        writeCashTransaction(body, t, {
          lines: linesByTx.get(t.id) || [],
          payments: paymentsByTx.get(t.id) || [],
          methodById,
          paymentType,
          articleGroup,
          articles,
          productById: data.productById,
          addVatRate,
          addBasic,
          seenPaymentRefs,
          certificate: data.certificateByVersion.get(t.saftKeyVersion),
        });
      }
      body.close("cashregister");
    }
    body.close("location");
  }

  x.open("company");
  x.el("companyIdent", cvr);
  x.el("companyName", companyName);
  x.el("taxRegistrationCountry", "DK");
  x.el("taxRegIdent", cvr);
  writeAddress(x, "streetAddress", merchantAddress);

  if (!vatRates.size) addVatRate(env.DEFAULT_VAT_RATE_BPS, null);
  x.open("vatCodeDetails");
  for (const [rateBps, dateOfEntry] of [...vatRates.entries()].sort((a, b) => b[0] - a[0])) {
    x.open("vatCodeDetail");
    x.el("vatCode", vatCodeFor(rateBps));
    x.el("dateOfEntry", dateOfEntry);
    x.el("vatDesc", `Salgsmoms ${rateBps / 100} %`);
    x.el("standardVatCode", rateBps > 0 ? "1" : "0");
    x.close("vatCodeDetail");
  }
  x.close("vatCodeDetails");

  x.open("periods");
  x.open("period");
  x.el("periodDesc", "Udtræksperiode");
  x.el("startDatePeriod", from.date);
  x.el("startTimePeriod", from.time);
  x.el("endDatePeriod", to.date);
  x.el("endTimePeriod", to.time);
  x.close("period");
  x.close("periods");

  x.open("employees");
  employeeIds.add(OWNER_EMP_ID);
  for (const empID of [...employeeIds].sort()) {
    const staff = staffById.get(empID);
    const ownerName = String(merchant?.name || companyName).trim().split(/\s+/);
    const entered = danishDateTime(staff?.createdAt || merchant?.createdAt || data.start);
    x.open("employee");
    x.el("empID", empID);
    x.el("dateOfEntry", entered.date);
    x.el("timeOfEntry", entered.time);
    if (staff) {
      if (!staff.firstName || !staff.lastName) unnamedStaff.add(staff.username);
      x.el("firstName", clip(staff.firstName || staff.username, 50));
      x.el("surName", clip(staff.lastName || "-", 100));
    } else if (empID === OWNER_EMP_ID) {
      x.el("firstName", clip(ownerName[0] || "Ejer", 50));
      x.el("surName", clip(ownerName.slice(1).join(" ") || "-", 100));
    } else {
      x.el("firstName", clip(empID, 50));
      x.el("surName", "-");
    }
    x.open("employeeRole");
    x.el("roleType", staff ? "Cashier" : "Owner");
    x.close("employeeRole");
    x.close("employee");
  }
  x.close("employees");
  if (unnamedStaff.size) {
    warnings.push(
      `Staff without first and last name (the username is used instead): ${[...unnamedStaff].sort().join(", ")}. SKAT expects the employee's real name; add it under Staff.`
    );
  }

  x.open("articles");
  if (!articles.size) {
    articles.set("MISC", { artID: "MISC", dateOfEntry: from.date, artGroupID: GROUP_MISC, artDesc: "Øvrige varer" });
  }
  for (const a of articles.values()) {
    x.open("article");
    x.el("artID", a.artID);
    x.el("dateOfEntry", a.dateOfEntry);
    x.el("artGroupID", a.artGroupID);
    x.el("artDesc", clip(a.artDesc || a.artID, 999));
    x.close("article");
  }
  x.close("articles");

  x.open("basics");
  const typeOrder = (b) => Number(b.basicType);
  for (const b of [...basics.values()].sort((a, c) => typeOrder(a) - typeOrder(c) || a.basicID.localeCompare(c.basicID))) {
    x.open("basic");
    x.el("basicType", b.basicType);
    x.el("basicID", b.basicID);
    x.el("predefinedBasicID", b.predefinedBasicID);
    x.el("basicDesc", b.basicDesc);
    x.close("basic");
  }
  x.close("basics");

  x.lines.push(...body.lines);
  x.close("company");
  x.close("auditfile");

  return {
    xml: x.toString(),
    summary: {
      saftVersion: env.SAFT_VERSION,
      currency: env.DEFAULT_CURRENCY,
      transactionCount: totals.transactionCount,
      trainingCount: totals.trainingCount,
      netAmount: oreToDkk(totals.netOre),
      vatAmount: oreToDkk(totals.vatOre),
      grossAmount: oreToDkk(totals.grossOre),
      zReportCount: data.zInPeriod.length,
      eventCount: eventCount + data.zInPeriod.length,
      registerCount: registers.size,
      keyVersions: [...data.certificateByVersion.keys()],
      warnings,
    },
  };
}

function writeCashTransaction(x, t, ctx) {
  const { lines, payments, methodById, paymentType, articleGroup, articles, productById, addVatRate, addBasic, seenPaymentRefs, certificate } = ctx;
  x.open("cashtransaction");
  x.el("nr", t.saftNr);
  x.el("transID", t.id);
  x.el("transType", t.saftTransType);
  x.el("transAmntIn", saftAbsAmount(t.grossAmountOre));
  x.el("transAmntEx", saftAbsAmount(t.netAmountOre));
  x.el("amntTp", saftAmountType(t.grossAmountOre));
  x.el("empID", t.saftEmpId);
  x.el("transDate", t.saftTransDate);
  x.el("transTime", t.saftTransTime);
  x.el("refID", t.customerReference ? clip(t.customerReference, 9999) : null);
  x.el("desc", t.originalTransactionId ? `Retur af transaktion ${t.originalTransactionId}` : null);

  for (const l of lines) {
    const product = l.productId ? productById.get(l.productId) : null;
    const artGroupID = articleGroup(product?.categoryId || null);
    const artID = clip(l.productCode || l.productId || "MISC", 36);
    if (!articles.has(artID)) {
      articles.set(artID, {
        artID,
        dateOfEntry: danishDateTime(product?.createdAt || t.transactionDatetime).date,
        artGroupID,
        artDesc: l.productName,
      });
    }
    const isReturn = l.lineGrossOre < 0 || l.quantityMilli < 0;
    const lineSign = l.lineGrossOre !== 0 ? l.lineGrossOre : l.quantityMilli;
    x.open("ctLine");
    x.el("nr", t.saftNr);
    x.el("lineID", String(l.sequenceNo));
    x.el("lineType", isReturn ? LINE_RETURN : LINE_SALE);
    x.el("artGroupID", artGroupID);
    x.el("artID", artID);
    x.el("qnt", (Math.abs(l.quantityMilli) / 1000).toFixed(3));
    x.el("lineAmntIn", saftAbsAmount(l.lineGrossOre));
    x.el("lineAmntEx", saftAbsAmount(l.lineNetOre));
    x.el("amntTp", saftAmountType(lineSign));
    x.el("empID", t.saftEmpId);
    x.el("cashTransLineDescr", clip(l.productName, 9999));
    x.open("vat");
    x.el("vatCode", addVatRate(l.lineVatRateBps, null));
    x.el("vatPerc", vatPercent(l.lineVatRateBps));
    x.el("vatAmnt", saftAbsAmount(l.lineVatOre));
    x.el("vatAmntTp", saftAmountType(lineSign));
    x.el("vatBasAmnt", saftAbsAmount(l.lineNetOre));
    x.close("vat");
    if (l.lineDiscountOre) {
      addBasic(BASIC.DISCOUNT, DISCOUNT_LINE, "Linjerabat");
      x.open("discount");
      x.el("dscTp", DISCOUNT_LINE);
      x.el("dscAmnt", saftAbsAmount(l.lineDiscountOre));
      x.el("empID", t.saftEmpId);
      x.close("discount");
    }
    x.close("ctLine");
  }

  if (t.roundingOre) {
    x.open("rounding");
    x.el("roundingAmnt", amount(t.roundingOre));
    x.close("rounding");
  }

  for (const p of payments) {
    const method = p.paymentMethodId ? methodById.get(p.paymentMethodId) : null;
    const ref = p.externalReference && !seenPaymentRefs.has(p.externalReference) ? p.externalReference : null;
    if (ref) seenPaymentRefs.add(ref);
    x.open("payment");
    x.el("paymentType", paymentType(method?.code || "UNKNOWN"));
    x.el("paidAmnt", amount(p.amountOre));
    x.el("empID", t.saftEmpId);
    x.el("curCode", p.currency);
    x.el("paymentRefID", ref ? clip(ref, 999) : null);
    x.close("payment");
  }

  x.el("signature", t.saftSignature);
  x.el("keyVersion", t.saftKeyVersion);
  x.el("certificateData", certificate.certificatePem);
  x.el("receiptNum", "1");
  x.el("voidTransaction", t.status === "voided" ? "true" : "false");
  x.el("trainingID", t.isTraining ? "true" : "false");
  x.close("cashtransaction");
}

/**
 * eventReport of a Z-report (z_reports row) or a printed X-report (X_REPORT journal data); both
 * carry the same totals. `b` holds the figures from loadReportBreakdown.
 */
function writeReport(x, { type, reportID, r: z, b, at, reg, cvr, companyName, paymentType, articleGroup, employeeFor, addVatRate, addBasic }) {
  const noPayments = () => addBasic(BASIC.PAYMENT, NONE, "Ingen betalinger", "12999");
  const vatRows = typeof z.vatBreakdown === "string" ? JSON.parse(z.vatBreakdown) : z.vatBreakdown || [];
  const paymentRows = typeof z.paymentBreakdown === "string" ? JSON.parse(z.paymentBreakdown) : z.paymentBreakdown || [];

  x.open("eventReport");
  x.el("reportID", clip(reportID, 36));
  x.el("reportType", type);
  x.el("companyIdent", cvr);
  x.el("companyName", companyName);
  x.el("reportDate", at.date);
  x.el("reportTime", at.time);
  x.el("registerID", clip(reg.registerID, 100));

  x.open("reportTotalCashSales");
  x.el("totalCashSaleAmnt", amount(z.grossSalesOre));
  x.close("reportTotalCashSales");

  x.open("reportArtGroups");
  const groups = b.artGroups.length ? b.artGroups : [{ categoryId: null, num: 0, amountOre: 0 }];
  for (const g of groups) {
    x.open("reportArtGroup");
    x.el("artGroupID", articleGroup(g.categoryId));
    x.el("artGroupNum", String(g.num));
    x.el("artGroupAmnt", amount(g.amountOre));
    x.close("reportArtGroup");
  }
  x.close("reportArtGroups");

  if (b.empArtGroups.length) {
    x.open("reportEmpArtGroups");
    for (const g of b.empArtGroups) {
      x.open("reportEmpArtGroup");
      x.el("empID", employeeFor(g.staffId));
      x.el("artGroupID", articleGroup(g.categoryId));
      x.el("artGroupNum", String(g.num));
      x.el("artGroupAmnt", amount(g.amountOre));
      x.close("reportEmpArtGroup");
    }
    x.close("reportEmpArtGroups");
  }

  x.open("reportPayments");
  if (!paymentRows.length) {
    noPayments();
    x.open("reportPayment");
    x.el("paymentType", NONE);
    x.el("paymentNum", "0");
    x.el("paymentAmnt", "0.00");
    x.close("reportPayment");
  }
  for (const p of paymentRows) {
    x.open("reportPayment");
    x.el("paymentType", paymentType(p.code));
    x.el("paymentNum", String(p.count || 0));
    x.el("paymentAmnt", amount(p.amountOre));
    x.close("reportPayment");
  }
  x.close("reportPayments");

  x.open("reportEmpPayments");
  if (!b.empPayments.length) {
    noPayments();
    x.open("reportEmpPayment");
    x.el("empID", employeeFor(null));
    x.el("paymentType", NONE);
    x.el("paymentNum", "0");
    x.el("paymentAmnt", "0.00");
    x.close("reportEmpPayment");
  }
  for (const p of b.empPayments) {
    x.open("reportEmpPayment");
    x.el("empID", employeeFor(p.staffId));
    x.el("paymentType", paymentType(p.code));
    x.el("paymentNum", String(p.num));
    x.el("paymentAmnt", amount(p.amountOre));
    x.close("reportEmpPayment");
  }
  x.close("reportEmpPayments");

  x.open("reportCashSalesVat");
  const vats = vatRows.length ? vatRows : [{ rateBps: 0, netOre: 0, vatOre: 0 }];
  for (const v of vats) {
    x.open("reportCashSaleVat");
    x.el("vatCode", addVatRate(v.rateBps, null));
    x.el("vatPerc", vatPercent(v.rateBps));
    x.el("cashSaleAmnt", amount(v.netOre));
    x.el("vatAmnt", amount(v.vatOre));
    x.el("vatAmntTp", saftAmountType(v.vatOre));
    x.close("reportCashSaleVat");
  }
  x.close("reportCashSalesVat");

  x.el("reportOpeningChangeFloat", amount(b.openingFloatOre));
  if (b.empFloats.length) {
    x.open("reportEmpOpeningChangeFloats");
    for (const f of b.empFloats) {
      x.open("reportEmpOpeningChangeFloat");
      x.el("empID", employeeFor(f.staffId));
      x.el("openingChangeFloatAmnt", amount(f.amountOre));
      x.close("reportEmpOpeningChangeFloat");
    }
    x.close("reportEmpOpeningChangeFloats");
  }
  x.el("reportReceiptNum", String(z.saleCount));
  x.el("reportOpenCashBoxNum", String(b.cashBoxNum));
  // Proforma, delivery, price look-up and line-correction functions do not exist in StarPay: always 0.
  x.el("reportReceiptCopyNum", String(b.copyNum));
  x.el("reportReceiptCopyAmnt", saftAbsAmount(b.copyOre));
  x.el("reportReceiptProformaNum", "0");
  x.el("reportReceiptProformaAmnt", "0.00");
  x.el("reportReturnNum", String(z.refundCount));
  x.el("reportReturnAmnt", saftAbsAmount(z.refundsOre));
  x.el("reportDiscountNum", String(b.discountNum));
  x.el("reportDiscountAmnt", saftAbsAmount(b.discountOre));
  x.el("reportVoidTransNum", String(b.voidNum));
  x.el("reportVoidTransAmnt", saftAbsAmount(b.voidOre));

  x.open("reportCorrLines");
  x.open("reportCorrLine");
  x.el("corrLineType", NONE);
  x.el("corrLineNum", "0");
  x.el("corrLineAmnt", "0.00");
  x.close("reportCorrLine");
  x.close("reportCorrLines");

  x.open("reportPriceInquiries");
  x.open("reportPriceInquiry");
  x.el("priceInquiryGroup", GROUP_MISC);
  x.el("priceInquiryNum", "0");
  x.el("priceInquiryAmnt", "0.00");
  x.close("reportPriceInquiry");
  x.close("reportPriceInquiries");

  x.open("reportOtherCorrs");
  x.open("reportOtherCorr");
  x.el("otherCorrType", NONE);
  x.el("otherCorrNum", "0");
  x.el("otherCorrAmnt", "0.00");
  x.close("reportOtherCorr");
  x.close("reportOtherCorrs");

  x.el("reportReceiptDeliveryNum", "0");
  x.el("reportReceiptDeliveryAmnt", "0.00");
  x.el("reportTrainingNum", String(z.trainingCount));
  x.el("reportTrainingAmnt", amount(z.trainingGrossOre));
  x.el("reportGrandTotalSales", amount(z.grandTotalSalesOre));
  x.el("reportGrandTotalReturn", saftAbsAmount(z.grandTotalRefundsOre));
  x.el("reportGrandTotalSalesNet", amount(z.grandTotalOre));
  x.close("eventReport");
}

// ---------------------------------------------------------------- export records

/** SKAT name standard: SAF-T Cash Register_<CVR>_<YYYYMMDDhhmmss>_<filenumber>_<total>.xml */
async function exportFilename(cvr, generatedAt) {
  const { date, time } = danishDateTime(generatedAt);
  const stamp = `${date.replace(/-/g, "")}${time.replace(/:/g, "")}`;
  const base = `SAF-T Cash Register_${cvr}_${stamp}_1_1`;
  let name = `${base}.xml`;
  for (let n = 2; existsSync(path.join(SAFT_EXPORT_DIR, name)); n++) name = `${base} (${n}).xml`;
  return name;
}

export async function generateSaftExport(merchantId, { branchId = null, deviceId = null, exportType = "PERIODIC", periodStart, periodEnd }, actorUserId) {
  await assertMerchantRefsOwned(db, merchantId, { branchId, deviceId });

  const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  const start = isDay(periodStart) ? startOfLocalDay(periodStart) : new Date(periodStart);
  const end = isDay(periodEnd) ? endOfLocalDay(periodEnd) : new Date(periodEnd);
  if (start >= end) {
    throw new ApiError(400, "periodStart must be earlier than periodEnd.");
  }

  const data = await loadExportData(merchantId, { branchId, deviceId, start, end });
  const generatedAt = new Date();
  const { xml, summary } = buildSaftXml(data, generatedAt);

  const fileHash = crypto.createHash("sha256").update(xml, "utf8").digest("hex");
  await fs.mkdir(SAFT_EXPORT_DIR, { recursive: true });
  let filename;
  for (;;) {
    filename = await exportFilename(data.merchant?.cvr || SAFT_NO_CVR, generatedAt);
    try {
      await fs.writeFile(path.join(SAFT_EXPORT_DIR, filename), xml, { encoding: "utf8", flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  let schemaStatus = "passed";
  try {
    const validator = fileURLToPath(new URL("../../scripts/validate-saft.js", import.meta.url));
    await promisify(execFile)(process.execPath, [validator, "--strict", path.join(SAFT_EXPORT_DIR, filename)],
      { timeout: 30000, windowsHide: true });
  } catch (error) {
    schemaStatus = error.code === 1 && /INVALID|validation failed/i.test(error.stderr || "") ? "failed" : "unverified";
    summary.warnings.push("SAF-T schema validation did not complete successfully. Review the XML and validator configuration.");
    console.error("[saft] Schema check unsuccessful", { code: error.code, signal: error.signal });
  }
  summary.validation = {
    schemaStatus,
    signatureStatus: data.txs.length ? "passed" : "unverified",
    reconciliationStatus: "unverified",
    validatedAt: new Date().toISOString(),
  };

  const [created] = await db
    .insert(saftExports)
    .values({
      merchantId,
      branchId,
      deviceId,
      exportType,
      saftVersion: env.SAFT_VERSION,
      periodStart: start,
      periodEnd: end,
      generatedAt,
      generatedByUserId: actorUserId,
      fileHash,
      filePath: filename,
      summaryJson: summary,
    })
    .returning();

  await appendJournalEvent(db, {
    merchantId,
    branchId,
    deviceId,
    eventType: "SAFT_EXPORT",
    data: {
      exportId: created.id,
      exportType,
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
      transactionCount: summary.transactionCount,
      trainingCount: summary.trainingCount,
      fileHash,
    },
  });

  return created;
}

export async function getSaftExportDownload(merchantId, exportId) {
  const [record] = await db
    .select()
    .from(saftExports)
    .where(and(eq(saftExports.id, exportId), eq(saftExports.merchantId, merchantId)))
    .limit(1);

  if (!record || !record.filePath) {
    throw new ApiError(404, "SAF-T export not found.");
  }

  const safeFilename = path.basename(record.filePath);
  const fullPath = path.join(SAFT_EXPORT_DIR, safeFilename);

  try {
    const xml = await fs.readFile(fullPath, "utf8");
    return { filename: safeFilename, xml };
  } catch {
    throw new ApiError(404, "SAF-T export XML file is no longer available on disk.");
  }
}

export async function listSaftExports(merchantId, { page = 1, limit = 100 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const safePage = Math.max(Number(page) || 1, 1);
  return db
    .select()
    .from(saftExports)
    .where(eq(saftExports.merchantId, merchantId))
    .orderBy(desc(saftExports.generatedAt))
    .limit(safeLimit)
    .offset((safePage - 1) * safeLimit);
}
