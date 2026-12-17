import { and, eq } from "drizzle-orm";
import { db } from "../config/db.js";
import { branches, paymentMethods, posRegisters, posStaffAccounts, posTransactions, user } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { appendJournalEvent } from "../utils/journal.js";
import { escapeHtml, formatBpsDa, formatDateTimeDa, formatOreDa } from "../utils/html.js";
import { sendMail } from "../config/mailer.js";
import { getPosTransactionById } from "./transaction.service.js";

const toOre = (dkk) => Math.round(Number(dkk || 0) * 100);

/** Shared 80 mm thermal-receipt stylesheet (also prints fine on A4 and in email clients). */
const RECEIPT_CSS = `
  body { margin: 0; background: #f4f4f5; font-family: "Courier New", ui-monospace, monospace; color: #111; }
  .paper { width: 76mm; max-width: 100%; margin: 12px auto; background: #fff; padding: 6mm 4mm; box-sizing: border-box; font-size: 12px; line-height: 1.35; }
  h1 { font-size: 15px; text-align: center; margin: 0 0 2px; }
  .center { text-align: center; }
  .muted { color: #555; }
  .banner { border: 2px solid #111; text-align: center; font-weight: bold; padding: 3px; margin: 6px 0; letter-spacing: 1px; }
  hr { border: 0; border-top: 1px dashed #111; margin: 6px 0; }
  table { width: 100%; border-collapse: collapse; }
  td { vertical-align: top; padding: 1px 0; }
  td.r { text-align: right; white-space: nowrap; }
  .total td { font-weight: bold; font-size: 14px; }
  .small { font-size: 10px; }
  @media print { body { background: #fff; } .paper { margin: 0; width: 76mm; } }
`;

function documentShell(title, body) {
  return `<!DOCTYPE html><html lang="da"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${RECEIPT_CSS}</style></head><body><div class="paper">${body}</div></body></html>`;
}

function row(label, value, cls = "") {
  return `<tr class="${cls}"><td>${label}</td><td class="r">${value}</td></tr>`;
}

async function loadMerchantHeader(merchantId) {
  const [merchant] = await db
    .select({
      companyName: user.companyName, name: user.name, cvr: user.cvr,
      addressStreet: user.addressStreet, addressNumber: user.addressNumber, postCode: user.postCode, city: user.city,
    })
    .from(user)
    .where(eq(user.id, merchantId))
    .limit(1);
  return merchant || {};
}

function merchantHeaderHtml(merchant, branch) {
  const address = [
    [merchant.addressStreet, merchant.addressNumber].filter(Boolean).join(" "),
    [merchant.postCode, merchant.city].filter(Boolean).join(" "),
  ].filter(Boolean).join(", ");
  const cvrLine = merchant.cvr && merchant.cvr !== "00000000" ? `CVR ${escapeHtml(merchant.cvr)}` : "";
  return `
    <h1>${escapeHtml(merchant.companyName || merchant.name || "StarPay merchant")}</h1>
    ${branch ? `<div class="center">${escapeHtml(branch.name)}</div>` : ""}
    <div class="center muted">${escapeHtml(branch?.addressStreet ? [branch.addressStreet, [branch.addressPostal, branch.addressCity].filter(Boolean).join(" ")].filter(Boolean).join(", ") : address)}</div>
    ${cvrLine ? `<div class="center muted">${cvrLine}</div>` : ""}`;
}

/** Loads everything a receipt needs, scoped to the merchant. */
async function loadReceiptContext(merchantId, transactionId) {
  const tx = await getPosTransactionById(merchantId, transactionId);
  const [merchant, branch, register, staff, methods, original] = await Promise.all([
    loadMerchantHeader(merchantId),
    tx.branchId
      ? db.select().from(branches).where(and(eq(branches.id, tx.branchId), eq(branches.merchantId, merchantId))).limit(1).then((r) => r[0])
      : null,
    tx.deviceId
      ? db.select({ terminalId: posRegisters.terminalId, name: posRegisters.name }).from(posRegisters)
          .where(and(eq(posRegisters.id, tx.deviceId), eq(posRegisters.merchantId, merchantId))).limit(1).then((r) => r[0])
      : null,
    tx.staffUserId
      ? db.select({ username: posStaffAccounts.username }).from(posStaffAccounts)
          .where(and(eq(posStaffAccounts.id, tx.staffUserId), eq(posStaffAccounts.merchantId, merchantId))).limit(1).then((r) => r[0])
      : null,
    db.select({ id: paymentMethods.id, code: paymentMethods.code, description: paymentMethods.description })
      .from(paymentMethods).where(eq(paymentMethods.merchantId, merchantId)),
    tx.originalTransactionId
      ? db.select({ receiptNumber: posTransactions.receiptNumber }).from(posTransactions)
          .where(and(eq(posTransactions.id, tx.originalTransactionId), eq(posTransactions.merchantId, merchantId))).limit(1).then((r) => r[0])
      : null,
  ]);
  return { tx, merchant, branch, register, staff, methods, original };
}

/**
 * Danish customer receipt as standalone HTML. Every receipt produced by the portal is a copy
 * (the original is the one printed at the POS at the time of sale), so it is marked "KOPI".
 */
export function renderReceiptHtml({ tx, merchant, branch, register, staff, methods, original }) {
  const methodName = (id) => {
    const m = methods.find((x) => x.id === id);
    return m ? m.description || m.code : "Betaling";
  };
  const isRefund = Boolean(tx.originalTransactionId);
  const timeZone = branch?.timeZone || "Europe/Copenhagen";

  const lines = (tx.lines || [])
    .map((l) => {
      const qty = Number(l.quantity);
      const qtyText = Number.isInteger(qty) ? String(qty) : new Intl.NumberFormat("da-DK", { maximumFractionDigits: 3 }).format(qty);
      // List price per unit: the discount is shown separately, so it must not already be taken off here.
      const unitGross = qty !== 0 ? (toOre(l.lineGrossAmount) + toOre(l.lineDiscount)) / qty : 0;
      return `
        <tr><td colspan="2">${escapeHtml(l.productName)}</td></tr>
        <tr><td class="muted">&nbsp;${escapeHtml(qtyText)} x ${formatOreDa(unitGross)}${
          toOre(l.lineDiscount) ? ` (rabat ${formatOreDa(toOre(l.lineDiscount))})` : ""
        } · moms ${formatBpsDa(Math.round(l.lineVatRate * 100))}%</td><td class="r">${formatOreDa(toOre(l.lineGrossAmount))}</td></tr>`;
    })
    .join("");

  const vatByRate = new Map();
  for (const l of tx.lines || []) {
    const key = Math.round(l.lineVatRate * 100);
    const cur = vatByRate.get(key) || { net: 0, vat: 0 };
    cur.net += toOre(l.lineNetAmount);
    cur.vat += toOre(l.lineVatAmount);
    vatByRate.set(key, cur);
  }
  const vatRows = [...vatByRate.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([bps, v]) => row(`Moms ${formatBpsDa(bps)}% af ${formatOreDa(v.net)}`, formatOreDa(v.vat), "small"))
    .join("");

  const payments = (tx.payments || [])
    .map((p) => row(p.isChange ? "Byttepenge" : escapeHtml(methodName(p.paymentMethodId)), formatOreDa(p.isChange ? -toOre(p.amount) : toOre(p.amount))))
    .join("");

  const body = `
    ${merchantHeaderHtml(merchant, branch)}
    <div class="banner">KOPI</div>
    ${tx.isTraining ? `<div class="banner">TRÆNING – IKKE GYLDIG KVITTERING</div>` : ""}
    ${isRefund ? `<div class="banner">RETUR${original ? ` AF KVITTERING NR. ${escapeHtml(original.receiptNumber)}` : ""}</div>` : ""}
    <table class="small">
      ${row(isRefund ? "Returkvittering nr." : "Kvittering nr.", escapeHtml(tx.receiptNumber))}
      ${row("Dato", escapeHtml(formatDateTimeDa(tx.transactionDatetime, timeZone)))}
      ${register ? row("Kasse", escapeHtml(register.terminalId)) : row("Kasse", "Web")}
      ${staff ? row("Ekspedient", escapeHtml(staff.username)) : ""}
      ${tx.customerReference ? row("Reference", escapeHtml(tx.customerReference)) : ""}
    </table>
    <hr>
    <table>${lines}</table>
    <hr>
    <table>
      ${row("Subtotal ekskl. moms", formatOreDa(toOre(tx.netAmount)))}
      ${row("Moms i alt", formatOreDa(toOre(tx.totalVatAmount)))}
      ${toOre(tx.rounding) ? row("Afrunding", formatOreDa(toOre(tx.rounding))) : ""}
      ${row("I ALT DKK", formatOreDa(toOre(tx.amountDue ?? tx.grossAmount)), "total")}
    </table>
    <table>${vatRows}</table>
    <hr>
    <table>${payments}</table>
    <hr>
    <div class="center small muted">Tak for besøget!</div>
    <div class="center small muted">Kopi udskrevet ${escapeHtml(formatDateTimeDa(new Date(), timeZone))}</div>`;

  return documentShell(`Kvittering ${tx.receiptNumber}`, body);
}

async function journalReceiptCopy(merchantId, tx, eventType, extra = {}) {
  await appendJournalEvent(db, {
    merchantId,
    branchId: tx.branchId ?? null,
    deviceId: tx.deviceId ?? null,
    transactionId: tx.id,
    eventType,
    data: { receiptNumber: tx.receiptNumber, isTraining: tx.isTraining, ...extra },
  });
}

/** Receipt copy for printing; each copy is recorded in the journal (RECEIPT_COPY). */
export async function getReceiptCopyHtml(merchantId, transactionId) {
  const ctx = await loadReceiptContext(merchantId, transactionId);
  const html = renderReceiptHtml(ctx);
  await journalReceiptCopy(merchantId, ctx.tx, "RECEIPT_COPY", { channel: "print" });
  return { html, receiptNumber: ctx.tx.receiptNumber };
}

/** Emails a receipt copy to the customer; recorded in the journal (RECEIPT_EMAIL). */
export async function emailReceiptCopy(merchantId, transactionId, email) {
  const ctx = await loadReceiptContext(merchantId, transactionId);
  if (ctx.tx.isTraining) {
    throw new ApiError(400, "Training receipts are not valid receipts and cannot be emailed to customers.");
  }
  const html = renderReceiptHtml(ctx);
  const company = ctx.merchant.companyName || "StarPay";
  const result = await sendMail({
    to: email,
    subject: `Kvittering nr. ${ctx.tx.receiptNumber} fra ${company}`,
    html,
    text: `Kvittering nr. ${ctx.tx.receiptNumber} fra ${company}. I alt DKK ${formatOreDa(toOre(ctx.tx.amountDue ?? ctx.tx.grossAmount))}.`,
  });
  // The address is personal data: the journal stores only the domain.
  await journalReceiptCopy(merchantId, ctx.tx, "RECEIPT_EMAIL", {
    channel: "email",
    recipientDomain: String(email).split("@")[1] || null,
    delivered: result.delivered,
  });
  return { delivered: result.delivered, receiptNumber: ctx.tx.receiptNumber };
}

/** Printable Z/X report (same thermal layout as receipts). */
export async function renderReportHtml(merchantId, report) {
  const merchant = await loadMerchantHeader(merchantId);
  const branch = report.branchId
    ? (await db.select().from(branches).where(and(eq(branches.id, report.branchId), eq(branches.merchantId, merchantId))).limit(1))[0]
    : null;
  const tz = branch?.timeZone || "Europe/Copenhagen";
  const dkk = (v) => formatOreDa(toOre(v));
  const title = report.type === "X" ? "X-RAPPORT (IKKE AFSLUTTET)" : `Z-RAPPORT NR. ${report.zNumber}`;
  const body = `
    ${merchantHeaderHtml(merchant, branch)}
    <div class="banner">${escapeHtml(title)}</div>
    <table class="small">
      ${row("Kasse", escapeHtml(report.scopeLabel || report.scopeKey))}
      ${row("Fra", escapeHtml(report.periodStart ? formatDateTimeDa(report.periodStart, tz) : "Første salg"))}
      ${row("Til", escapeHtml(formatDateTimeDa(report.periodEnd, tz)))}
      ${row("Kvitteringer", report.fromReceiptNumber ? `${report.fromReceiptNumber}–${report.toReceiptNumber}` : "Ingen")}
    </table>
    <hr>
    <table>
      ${row(`Salg (${report.saleCount})`, dkk(report.grossSales))}
      ${row(`Retur (${report.refundCount})`, dkk(report.refunds))}
      ${row("Omsætning inkl. moms", dkk(report.grossAmount), "total")}
      ${row("Heraf moms", dkk(report.vatAmount))}
      ${row("Omsætning ekskl. moms", dkk(report.netAmount))}
      ${report.rounding ? row("Afrunding", dkk(report.rounding)) : ""}
    </table>
    <hr><div class="small"><strong>Moms pr. sats</strong></div>
    <table>${report.vatBreakdown.map((v) => row(`${formatBpsDa(Math.round(v.rate * 100))}% af ${dkk(v.net)}`, dkk(v.vat), "small")).join("") || row("Ingen", "", "small")}</table>
    <hr><div class="small"><strong>Betalinger</strong></div>
    <table>${report.paymentBreakdown.map((p) => row(`${escapeHtml(p.description || p.code)} (${p.count})`, dkk(p.amount), "small")).join("") || row("Ingen", "", "small")}</table>
    ${report.cashIn == null ? "" : `<hr><div class="small"><strong>Kontant ind/ud (ikke salg)</strong></div>
    <table>${row(`Kontant ind`, dkk(report.cashIn), "small")}${row(`Kontant ud`, dkk(report.cashOut), "small")}${row(`Antal`, String(report.cashMovementCount), "small")}</table>`}
    <hr>
    <table class="small">
      ${row(`Træning (${report.trainingCount}), ikke medregnet`, dkk(report.trainingGross))}
      ${row("Grand total salg", dkk(report.grandTotalSales))}
      ${row("Grand total retur", dkk(report.grandTotalRefunds))}
      ${row("Grand total netto", dkk(report.grandTotal))}
    </table>
    ${report.hash ? `<hr><div class="small muted" style="word-break:break-all">Kontrol: ${escapeHtml(report.hash)}</div>` : ""}
    <div class="center small muted">Udskrevet ${escapeHtml(formatDateTimeDa(new Date(), tz))}</div>`;
  return documentShell(title, body);
}
