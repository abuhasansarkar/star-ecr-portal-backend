/**
 * Turns a Z-report into the lines of one e-conomic finance voucher. Pure functions, amounts in øre.
 *
 * Signs follow e-conomic: debit is positive, credit negative.
 *   each payment method   + amount received            (payments already have change and refunds deducted)
 *   each VAT rate         - sales including VAT        (with a VAT code e-conomic splits the VAT off itself)
 *   cash rounding         - rounding added to the sale
 * Payments = gross + rounding, so the lines always add up to zero; anything else is refused.
 */
const parse = (value) => (typeof value === "string" ? JSON.parse(value) : value) || [];
const percent = (bps) => String(bps / 100).replace(".", ",");

/**
 * Returns the lines and the `problems` that must be fixed before the report can be sent.
 * The lines are the same for every bookkeeping system; only e-conomic also needs a journal.
 */
export function buildLines(zReport, mapping, { requireJournal = true } = {}) {
  const lines = [];
  const problems = [];
  if (requireJournal && !mapping?.journalNumber) problems.push({ code: "journal" });

  for (const p of parse(zReport.paymentBreakdown)) {
    if (!p.amountOre) continue;
    const accountNumber = mapping?.payments?.[p.code] ?? null;
    if (!accountNumber) problems.push({ code: "payment", paymentCode: p.code, name: p.description });
    lines.push({ kind: "payment", text: p.description || p.code, accountNumber, vatCode: null, amountOre: p.amountOre });
  }
  for (const v of parse(zReport.vatBreakdown)) {
    if (!v.grossOre) continue;
    const target = mapping?.vat?.[v.rateBps];
    if (!target?.accountNumber) problems.push({ code: "vat", rateBps: v.rateBps });
    lines.push({
      kind: "sales",
      text: `Salg ${percent(v.rateBps)}% moms`,
      rateBps: v.rateBps,
      accountNumber: target?.accountNumber ?? null,
      vatCode: target?.vatCode ?? null,
      amountOre: -v.grossOre,
    });
  }
  const rounding = Number(zReport.roundingOre || 0);
  if (rounding) {
    const accountNumber = mapping?.roundingAccount ?? null;
    if (!accountNumber) problems.push({ code: "rounding" });
    lines.push({ kind: "rounding", text: "Øreafrunding", accountNumber, vatCode: null, amountOre: -rounding });
  }

  if (!lines.length) problems.push({ code: "empty" });
  if (lines.reduce((sum, l) => sum + l.amountOre, 0) !== 0) problems.push({ code: "unbalanced" });
  return { lines, problems };
}

/** The request body for POST /journals/:n/vouchers. The voucher number is left to e-conomic. */
export function buildPayload({ lines, date, year, journalNumber, label, reference }) {
  return {
    accountingYear: { year },
    journal: { journalNumber },
    entries: {
      financeVouchers: lines.map((l) => ({
        account: { accountNumber: l.accountNumber },
        ...(l.vatCode ? { vatAccount: { vatCode: l.vatCode } } : {}),
        amount: l.amountOre / 100,
        currency: { code: "DKK" },
        date,
        // The reference is what finds the voucher again after a lost answer: always keep it whole.
        text: `${`${label} - ${l.text}`.slice(0, 250 - reference.length - 3)} (${reference})`,
      })),
    },
  };
}
