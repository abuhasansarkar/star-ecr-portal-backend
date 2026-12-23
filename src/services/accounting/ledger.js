/**
 * Puts the lines of every financial event together into one voucher and checks it. Pure functions, amounts in øre,
 * debit positive and credit negative.
 *
 * Checks, each a `problem` that stops the voucher from being sent:
 *   facts_mismatch   the receipts do not add up to the Z-report (facts.js)
 *   unbalanced       debit and credit differ
 *   vat_difference   the VAT the bookkeeping system will compute differs from the VAT on the receipts
 *   empty            nothing to book
 *   plus every missing account (vat, payment, rounding, discount, refund, cash, inventory, journal ...)
 *
 * VAT: a line with a VAT code has an amount including VAT, and the bookkeeping system splits the VAT off by its rate,
 * rounding once per line. The till rounds per receipt line, so the two can differ by a few øre. With
 * mapping.vatAdjustment.outputVatAccount the difference is booked on the output VAT account (and the opposite on the
 * sales account), so the VAT account ends exactly at the VAT of the receipts; without it the voucher is refused.
 */
import { EVENT_HANDLERS } from "./events/index.js";
import { percent } from "./events/shared.js";

/** The VAT a bookkeeping system takes out of an amount including VAT (rounded to whole øre, half away from zero). */
export const vatIncluded = (amountOre, rateBps) => Math.sign(amountOre) * Math.round((Math.abs(amountOre) * rateBps) / (10000 + rateBps));

const ORDER = ["payment", "sales", "discount", "refund", "rounding", "vat_adjustment", "cash_in", "cash_out", "cash_difference", "cogs", "inventory_adjustment"];

/** Same account, VAT code and text: one line. */
function merge(lines) {
  const merged = new Map();
  for (const l of lines) {
    const key = [l.kind, l.accountNumber, l.vatCode, l.rateBps, l.text].join("|");
    const found = merged.get(key);
    if (found) found.amountOre += l.amountOre;
    else merged.set(key, { ...l });
  }
  return [...merged.values()]
    .filter((l) => l.amountOre !== 0)
    .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

/** The VAT a system takes out when it rounds once per line (e-conomic), signed like the lines. */
const perLineVat = (lines, rateBps) => lines.filter((l) => l.vatCode && l.rateBps === rateBps).reduce((s, l) => s + vatIncluded(l.amountOre, rateBps), 0);

/** Per VAT rate: the VAT on the receipts against the VAT the bookkeeping system will compute from the coded lines. */
function vatCheck(facts, lines, mapping, problems, systemVatOf) {
  const checks = [];
  const extra = [];
  for (const v of facts.vat || []) {
    if (!v.rateBps) continue;
    const coded = lines.filter((l) => l.vatCode && l.rateBps === v.rateBps);
    if (!coded.length) continue; // the missing account is reported already
    const systemVat = -systemVatOf(lines, v.rateBps);
    const diffOre = v.vatOre - systemVat;
    const vatAccount = mapping?.vatAdjustment?.outputVatAccount ?? null;
    checks.push({ rateBps: v.rateBps, receiptsVatOre: v.vatOre, systemVatOre: systemVat, diffOre, adjusted: Boolean(diffOre && vatAccount) });
    if (!diffOre) continue;
    if (!vatAccount) {
      problems.push({ code: "vat_difference", rateBps: v.rateBps, diffOre });
      continue;
    }
    const sales = coded.find((l) => l.kind === "sales") ?? coded[0];
    const text = `Momsafrunding ${percent(v.rateBps)}%`;
    extra.push(
      { kind: "vat_adjustment", text, accountNumber: vatAccount, vatCode: null, rateBps: null, amountOre: -diffOre },
      { kind: "vat_adjustment", text, accountNumber: sales.accountNumber, vatCode: null, rateBps: null, amountOre: diffOre }
    );
  }
  return { checks, extra };
}

/**
 * The voucher for one source. Returns `{ lines, problems, checks }`; `checks.vat` shows the VAT comparison per rate and
 * `checks.debitOre` / `checks.creditOre` the totals. `systemVat(lines, rateBps)`: how the bookkeeping system computes
 * the VAT of a rate, when it does not round once per line (Dinero: dineroVoucher.js).
 */
export function buildLedger(facts, mapping, { requireJournal = true, systemVat = perLineVat } = {}) {
  const problems = [...(facts.problems || [])];
  if (requireJournal && !mapping?.journalNumber) problems.push({ code: "journal" });
  let lines = [];
  for (const handler of EVENT_HANDLERS) {
    if (!handler.appliesTo(facts)) continue;
    const result = handler.build(facts, mapping);
    lines.push(...result.lines);
    problems.push(...result.problems);
  }
  lines = merge(lines);
  const { checks: vat, extra } = vatCheck(facts, lines, mapping, problems, systemVat);
  lines = merge([...lines, ...extra]);

  if (!lines.length) problems.push({ code: "empty" });
  const debitOre = lines.filter((l) => l.amountOre > 0).reduce((s, l) => s + l.amountOre, 0);
  const creditOre = -lines.filter((l) => l.amountOre < 0).reduce((s, l) => s + l.amountOre, 0);
  if (debitOre !== creditOre) problems.push({ code: "unbalanced" });

  const unique = [...new Map(problems.map((p) => [JSON.stringify(p), p])).values()];
  return { lines, problems: unique, checks: { vat, debitOre, creditOre } };
}

/** The lines that cancel a voucher: same accounts and VAT codes, opposite amounts. */
export const reverseLines = (lines) => lines.map((l) => ({ ...l, text: `Tilbageført: ${l.text}`, amountOre: -l.amountOre }));
