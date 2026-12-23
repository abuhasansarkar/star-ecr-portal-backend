/**
 * Compares what a bookkeeping system booked with the voucher StarPay sent. Pure function, amounts in øre.
 *
 * A line with a VAT code is booked as two entries: the amount without VAT on its account, and the VAT on the VAT code's
 * own account. So the expected booking is worked out account by account, with the VAT split off the same way, and
 * compared with the booked entries. The system rounds the VAT itself; one øre per coded line is allowed on the
 * accounts that carry VAT, nothing anywhere else. Every booked voucher must also balance.
 */
import { vatIncluded } from "./ledger.js";

const UNKNOWN_VAT_ACCOUNT = "vat";

/**
 * lines: the voucher lines sent. entries: [{ accountNumber, amountOre }] booked. vatAccounts: Map vatCode →
 * { rateBps, accountNumber }. Returns { ok, balanced, entries, rows: [{ accountNumber, expectedOre, bookedOre, diffOre }], problems }.
 */
export function compareBooking(lines, entries, vatAccounts = new Map()) {
  const expected = new Map();
  const loose = new Set(); // accounts where VAT rounding may differ
  let codedLines = 0;
  const add = (map, account, ore) => map.set(account, (map.get(account) ?? 0) + ore);

  for (const l of lines) {
    if (!l.vatCode) {
      add(expected, l.accountNumber, l.amountOre);
      continue;
    }
    const code = vatAccounts.get(l.vatCode);
    const rate = code?.rateBps ?? l.rateBps ?? 0;
    const vat = vatIncluded(l.amountOre, rate);
    codedLines++;
    add(expected, l.accountNumber, l.amountOre - vat);
    loose.add(l.accountNumber);
    if (vat) {
      const vatAccount = code?.accountNumber ?? UNKNOWN_VAT_ACCOUNT;
      add(expected, vatAccount, vat);
      loose.add(vatAccount);
    }
  }

  const booked = new Map();
  for (const e of entries) {
    // VAT booked on an account StarPay could not name is compared as one total.
    const account = expected.has(e.accountNumber) || !expected.has(UNKNOWN_VAT_ACCOUNT) ? e.accountNumber : UNKNOWN_VAT_ACCOUNT;
    add(booked, account, e.amountOre);
  }

  const rows = [...new Set([...expected.keys(), ...booked.keys()])].map((accountNumber) => {
    const expectedOre = expected.get(accountNumber) ?? 0;
    const bookedOre = booked.get(accountNumber) ?? 0;
    return { accountNumber, expectedOre, bookedOre, diffOre: bookedOre - expectedOre };
  });
  const balanced = entries.reduce((s, e) => s + e.amountOre, 0) === 0;
  const off = rows.filter((r) => Math.abs(r.diffOre) > (loose.has(r.accountNumber) ? codedLines : 0));
  const problems = [
    ...(entries.length ? [] : ["no booked entries were found"]),
    ...(balanced ? [] : ["the booked entries do not balance"]),
    ...off.map((r) => `account ${r.accountNumber}: booked ${r.bookedOre / 100}, expected ${r.expectedOre / 100}`),
  ];
  return { ok: problems.length === 0, balanced, entries: entries.length, rows, problems };
}
