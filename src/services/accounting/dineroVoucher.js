/**
 * Turns the lines of a voucher (ledger.js) into one Dinero manual voucher ("finansbilag"). Pure functions.
 *
 * A Dinero line moves an amount between two accounts: a positive Amount is a debit on AccountNumber and a credit
 * on BalancingAccountNumber. A voucher has debits (payments) and credits (sales, rounding) of different sizes, so
 * they are paired off: every line balances by itself, and per account the totals are exactly those of the preview.
 * At most (debits + credits - 1) lines.
 *
 * Amounts include VAT. The VAT code on a side makes Dinero split the VAT off that side; "none" means no VAT there, so
 * an account's own default VAT code is never applied by surprise (a null code would use it).
 *
 * VAT and pairing: Dinero takes the VAT out of each line it gets, so a sales line split over two payments has its VAT
 * rounded twice. ledger.js therefore checks the VAT as Dinero will compute it (`dineroSystemVat`), and pairing puts
 * lines with a VAT code first and the VAT rounding correction (kind "vat_adjustment") last on each side. Then adding the
 * correction never changes how the lines with a VAT code are split, and the correction is exact.
 */
import { vatIncluded } from "./ledger.js";

const NO_VAT = "none";
const MAX_TEXT = 200;

function describe(label, debit, credit, reference) {
  const text = `${label} - ${debit.text} / ${credit.text}`.slice(0, MAX_TEXT - reference.length - 3);
  // The reference is what a person searches for in Dinero when StarPay cannot tell whether a voucher arrived.
  return `${text} (${reference})`;
}

/** Lines with a VAT code first, the VAT rounding correction last; otherwise the voucher's own order. */
const rank = (line) => (line.kind === "vat_adjustment" ? 2 : line.vatCode ? 0 : 1);
const ordered = (lines) => lines.map((line, index) => ({ line, index })).sort((a, b) => rank(a.line) - rank(b.line) || a.index - b.index).map((x) => x.line);

/** The pairs Dinero gets: `{ debit, credit, ore }`, debit and credit being lines of the voucher. */
export function pairLines(lines) {
  const debits = ordered(lines.filter((l) => l.amountOre > 0)).map((line) => ({ line, left: line.amountOre }));
  const credits = ordered(lines.filter((l) => l.amountOre < 0)).map((line) => ({ line, left: -line.amountOre }));
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < debits.length && j < credits.length) {
    const debit = debits[i];
    const credit = credits[j];
    const ore = Math.min(debit.left, credit.left);
    pairs.push({ debit: debit.line, credit: credit.line, ore });
    debit.left -= ore;
    credit.left -= ore;
    if (!debit.left) i++;
    if (!credit.left) j++;
  }
  return pairs;
}

/**
 * The VAT Dinero will take out for one rate, signed like the lines (sales VAT is negative): per line of the Dinero
 * voucher and per side, rounded each time.
 */
export function dineroSystemVat(lines, rateBps) {
  let vat = 0;
  for (const { debit, credit, ore } of pairLines(lines)) {
    if (debit.vatCode && debit.rateBps === rateBps) vat += vatIncluded(ore, rateBps);
    if (credit.vatCode && credit.rateBps === rateBps) vat += vatIncluded(-ore, rateBps);
  }
  return vat;
}

/** The request body for POST /v1/{organizationId}/vouchers/manuel. Dinero numbers the voucher itself. */
export function buildDineroPayload({ lines, date, label, reference }) {
  const out = pairLines(lines).map(({ debit, credit, ore }) => ({
    Description: describe(label, debit, credit, reference),
    AccountNumber: debit.accountNumber,
    AccountVatCode: debit.vatCode || NO_VAT,
    BalancingAccountNumber: credit.accountNumber,
    BalancingAccountVatCode: credit.vatCode || NO_VAT,
    Amount: ore / 100,
  }));
  return { VoucherDate: date, ExternalReference: reference, Lines: out };
}

/**
 * Each side of each line of a Dinero voucher as a line of its own (debit positive), as Dinero books it: for comparing
 * the booked entries, and for vouchers sent before StarPay kept its lines. `rates`: Map VAT code → basis points.
 */
export function sidesOf(dineroLines, rates = new Map()) {
  const side = (accountNumber, code, amountOre, text) => {
    const vatCode = code && code !== NO_VAT ? code : null;
    return { kind: "sent", text, accountNumber, vatCode, rateBps: vatCode ? rates.get(vatCode) ?? null : null, amountOre };
  };
  const out = [];
  for (const l of dineroLines || []) {
    const ore = Math.round(Number(l.Amount || 0) * 100);
    const text = String(l.Description || "").replace(/ \(SP[^)]*\)$/, "");
    out.push(side(l.AccountNumber, l.AccountVatCode, ore, text), side(l.BalancingAccountNumber, l.BalancingAccountVatCode, -ore, text));
  }
  return out;
}
