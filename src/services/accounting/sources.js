/**
 * What a voucher is made from ("source"): a Z-report, or one day of stock adjustments. Loading a source, its facts and
 * its voucher lines, the reference that finds a voucher again, and the Bilag of a delivery.
 *
 * References are unique per source, kind and revision, and none is contained in another (vouchers are found again by
 * searching their text for the reference):
 *   SP-<16 hex of the Z-report id>     the Z-report's voucher (unchanged since the first version)
 *   SPC2-<...>                         a correction, revision 2
 *   SPX0-<...>                         the reversal of revision 0
 *   SPI-<yyyymmdd><6 hex of merchant>  a day of stock adjustments (SPIC1-..., SPIX0-... likewise)
 */
import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "../../config/db.js";
import { accountingDeliveries, branches, posRegisters, user, zReports } from "../../db/schema.js";
import { ApiError } from "../../utils/ApiError.js";
import { localDateString } from "../../utils/localDate.js";
import { renderBilag } from "./bilag.js";
import { PROVIDERS, settingsOf } from "./connection.js";
import { sidesOf } from "./dineroVoucher.js";
import { loadInventoryDayFacts, loadZReportFacts } from "./facts.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function loadZSource(merchantId, zReportId) {
  const [row] = await db
    .select({ z: zReports, registerName: posRegisters.name })
    .from(zReports)
    .leftJoin(posRegisters, eq(posRegisters.id, zReports.deviceId))
    .where(and(eq(zReports.id, zReportId), eq(zReports.merchantId, merchantId)))
    .limit(1);
  if (!row) throw new ApiError(404, "Z-report not found.");
  return { type: "z_report", merchantId, zReport: row.z, registerName: row.registerName ?? null };
}

export function inventorySource(merchantId, day) {
  if (!DAY.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) throw new ApiError(400, "Invalid date.");
  if (day >= localDateString()) throw new ApiError(409, "A day of stock adjustments can be booked when the day is over.");
  return { type: "inventory_day", merchantId, day };
}

/** The source of an existing delivery. */
export async function sourceOfDelivery(delivery) {
  return delivery.sourceType === "z_report" ? loadZSource(delivery.merchantId, delivery.zReportId) : { type: "inventory_day", merchantId: delivery.merchantId, day: delivery.sourceKey };
}

/** Columns that tie a delivery to its source. */
export const sourceColumns = (source) =>
  source.type === "z_report" ? { sourceType: "z_report", sourceKey: null, zReportId: source.zReport.id } : { sourceType: "inventory_day", sourceKey: source.day, zReportId: null };

export const sourceWhere = (source) =>
  source.type === "z_report"
    ? and(eq(accountingDeliveries.sourceType, "z_report"), eq(accountingDeliveries.zReportId, source.zReport.id))
    : and(eq(accountingDeliveries.sourceType, "inventory_day"), eq(accountingDeliveries.sourceKey, source.day));

const tag = (merchantId) => crypto.createHash("sha256").update(merchantId).digest("hex").slice(0, 6);

export function referenceFor(source, kind = "original", revision = 0) {
  const z = source.type === "z_report";
  const base = z ? source.zReport.id.replace(/-/g, "").slice(0, 16) : `${source.day.replace(/-/g, "")}${tag(source.merchantId)}`;
  const prefix = z ? "SP" : "SPI";
  if (kind === "reversal") return `${prefix}X${revision}-${base}`;
  return revision > 0 ? `${prefix}C${revision}-${base}` : `${prefix}-${base}`;
}

/** The start of every voucher text. */
export const labelFor = (source) =>
  source.type === "z_report" ? `StarPay Z-${source.zReport.zNumber}${source.registerName ? ` ${source.registerName}` : ""}` : `StarPay lager ${source.day}`;

/** People read this in notifications and errors. */
export const sourceTitle = (source) => (source.type === "z_report" ? `Z-report ${source.zReport.zNumber}` : `Stock adjustments of ${source.day}`);

/** Cost of goods sold is booked for reports made after the merchant turned on stock bookkeeping. */
export function withStockFor(connection) {
  const s = settingsOf(connection);
  const from = s.inventory && s.inventoryFrom ? new Date(s.inventoryFrom) : null;
  return (z) => Boolean(from && new Date(z.createdAt) >= from);
}

export async function loadFacts(source, connection, { withStock } = {}) {
  if (source.type === "inventory_day") return loadInventoryDayFacts(source.merchantId, source.day);
  const z = source.zReport;
  const facts = await loadZReportFacts([z], { registerNames: new Map([[z.id, source.registerName]]), withStock: withStock ?? withStockFor(connection) });
  return facts.get(z.id);
}

/** The day the sales happened: a Z-report is often made the next morning, and VAT belongs to the day of the sale. */
export function originalDateOf(facts) {
  if (facts.source.type === "inventory_day") return facts.source.date;
  const last = facts.transactions.reduce((latest, t) => (t.at && (!latest || t.at > latest) ? t.at : latest), null);
  return localDateString(last ?? facts.source.periodEnd);
}

/** The lines a delivery sent. Rows from before migration 0029 have them only in the request (e-conomic or Dinero). */
export function linesOf(delivery) {
  if (Array.isArray(delivery.lines)) return delivery.lines;
  if (Array.isArray(delivery.payload?.Lines)) return sidesOf(delivery.payload.Lines);
  return (delivery.payload?.entries?.financeVouchers || []).map((v) => ({
    kind: "sent",
    text: String(v.text || "").replace(/ \(SP[^)]*\)$/, ""),
    accountNumber: v.account?.accountNumber ?? null,
    vatCode: v.vatAccount?.vatCode ?? null,
    rateBps: null,
    amountOre: Math.round(Number(v.amount || 0) * 100),
  }));
}

async function businessOf(merchantId, branchId) {
  const [merchant] = await db
    .select({ name: user.name, companyName: user.companyName, cvr: user.cvr, addressStreet: user.addressStreet, addressNumber: user.addressNumber, postCode: user.postCode, city: user.city })
    .from(user)
    .where(eq(user.id, merchantId))
    .limit(1);
  const [branch] = branchId
    ? await db
        .select({ name: branches.name, addressStreet: branches.addressStreet, addressPostal: branches.addressPostal, addressCity: branches.addressCity })
        .from(branches)
        .where(eq(branches.id, branchId))
        .limit(1)
    : [];
  return { merchant: merchant ?? {}, branch: branch ?? null };
}

/** The Bilag of a delivery, exactly as it is (or will be) attached. */
export async function renderDeliveryBilag(delivery) {
  const source = await sourceOfDelivery(delivery);
  const lines = linesOf(delivery);
  const facts = await loadFacts(source, null, { withStock: () => lines.some((l) => l.kind === "cogs") });
  const { merchant, branch } = await businessOf(delivery.merchantId, source.zReport?.branchId ?? null);
  const [reverses] = delivery.reversesDeliveryId
    ? await db
        .select({ voucherNumber: accountingDeliveries.voucherNumber, reference: accountingDeliveries.reference })
        .from(accountingDeliveries)
        .where(eq(accountingDeliveries.id, delivery.reversesDeliveryId))
        .limit(1)
    : [];
  return renderBilag({
    merchant,
    branch,
    facts,
    lines,
    reference: delivery.reference,
    // Dinero gets the Bilag before the voucher exists, so its Bilag never carries Dinero's number.
    voucherNumber: delivery.provider === "dinero" ? null : delivery.voucherNumber,
    entryDate: delivery.entryDate ?? originalDateOf(facts),
    originalDate: delivery.originalDate ?? null,
    providerLabel: PROVIDERS[delivery.provider].label,
    kind: delivery.kind,
    revision: delivery.revision,
    correctionReason: delivery.correctionReason,
    reverses: reverses ?? null,
  });
}

/** A preview of the Bilag before anything is sent: the lines as they would be booked today. */
export async function renderPreviewBilag(source, connection, lines, facts) {
  const { merchant, branch } = await businessOf(source.merchantId, source.zReport?.branchId ?? null);
  return renderBilag({
    merchant,
    branch,
    facts,
    lines,
    reference: referenceFor(source),
    voucherNumber: null,
    entryDate: originalDateOf(facts),
    originalDate: null,
    providerLabel: PROVIDERS[connection?.provider ?? "economic"].label,
    kind: "original",
  });
}
