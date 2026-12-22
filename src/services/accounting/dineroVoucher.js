/**
 * Turns the lines of a Z-report (voucher.js buildLines) into one Dinero manual voucher ("finansbilag"). Pure function.
 *
 * A Dinero line moves an amount between two accounts: a positive Amount is a debit on AccountNumber and a credit
 * on BalancingAccountNumber. A Z-report has debits (payments) and credits (sales, rounding) of different sizes, so
 * they are paired off: every line balances by itself, and per account the totals are exactly those of the preview.
 * At most (debits + credits - 1) lines.
 *
 * Amounts include VAT. The VAT code on the sales side makes Dinero split the VAT off; "none" means no VAT on that side,
 * so an account's own default VAT code is never applied by surprise (a null code would use it).
 */
const NO_VAT = "none";
const MAX_TEXT = 200;

function describe(label, debit, credit, reference) {
  const text = `${label} - ${debit.text} / ${credit.text}`.slice(0, MAX_TEXT - reference.length - 3);
  // The reference is what a person searches for in Dinero when StarPay cannot tell whether a voucher arrived.
  return `${text} (${reference})`;
}

/** The request body for POST /v1/{organizationId}/vouchers/manuel. Dinero numbers the voucher itself. */
export function buildDineroPayload({ lines, date, label, reference }) {
  const debits = lines.filter((l) => l.amountOre > 0).map((line) => ({ line, left: line.amountOre }));
  const credits = lines.filter((l) => l.amountOre < 0).map((line) => ({ line, left: -line.amountOre }));
  const out = [];
  let i = 0;
  let j = 0;
  while (i < debits.length && j < credits.length) {
    const debit = debits[i];
    const credit = credits[j];
    const ore = Math.min(debit.left, credit.left);
    out.push({
      Description: describe(label, debit.line, credit.line, reference),
      AccountNumber: debit.line.accountNumber,
      AccountVatCode: debit.line.vatCode || NO_VAT,
      BalancingAccountNumber: credit.line.accountNumber,
      BalancingAccountVatCode: credit.line.vatCode || NO_VAT,
      Amount: ore / 100,
    });
    debit.left -= ore;
    credit.left -= ore;
    if (!debit.left) i++;
    if (!credit.left) j++;
  }
  return { VoucherDate: date, ExternalReference: reference, Lines: out };
}
