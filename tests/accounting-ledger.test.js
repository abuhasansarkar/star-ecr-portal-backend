/**
 * Bookkeeping vouchers without a database: the event handlers, the ledger checks (balance, VAT), reversals,
 * the Bilag PDF and the check of what a bookkeeping system booked. Amounts in øre; debit positive, credit negative.
 */
import { renderBilag } from "../src/services/accounting/bilag.js";
import { buildDineroPayload, dineroSystemVat, pairLines, sidesOf } from "../src/services/accounting/dineroVoucher.js";
import { buildLedger, reverseLines, vatIncluded } from "../src/services/accounting/ledger.js";
import { compareBooking } from "../src/services/accounting/verify.js";

let passed = 0;
let failed = 0;
function assert(condition, name, details = "") {
  if (condition) {
    console.log(`✅ PASS: ${name}`);
    passed++;
  } else {
    console.log(`❌ FAIL: ${name}${details ? ` -> ${details}` : ""}`);
    failed++;
  }
}

// ---------------------------------------------------------------- facts as facts.js gives them
const at = new Date("2026-12-20T10:00:00Z");
const exVat = (gross, rate) => gross - vatIncluded(gross, rate);
function receiptLine(gross, { rate = 2500, discount = 0, refund = false, revenueCode = null, revenueName = null } = {}) {
  const g = refund ? -gross : gross;
  return { transactionId: "t", isRefund: refund, productName: "Vare", quantityMilli: refund ? -1000 : 1000, rateBps: rate, grossOre: g, discountOre: refund ? -discount : discount, netOre: exVat(g, rate), vatOre: vatIncluded(g, rate), revenueCode, revenueName };
}
function zFacts(lines, { payments, rounding = 0, cashMovements = [], cashDifferences = [], stock = null } = {}) {
  const rates = new Map();
  for (const l of lines) {
    const v = rates.get(l.rateBps) ?? { rateBps: l.rateBps, netOre: 0, vatOre: 0, grossOre: 0 };
    v.netOre += l.netOre;
    v.vatOre += l.vatOre;
    v.grossOre += l.grossOre;
    rates.set(l.rateBps, v);
  }
  const total = lines.reduce((s, l) => s + l.grossOre, 0) + rounding;
  return {
    source: { type: "z_report", id: "z1", zNumber: 7, registerName: "Kasse 1", periodStart: at, periodEnd: at, fromReceipt: 1, toReceipt: 3, hash: "a".repeat(64), createdAt: at },
    transactions: [
      { id: "t", receiptNumber: 1, at, isRefund: false, originalReceipt: null, customer: { number: 7, name: "Søren Ærø" }, netOre: 0, vatOre: 0, grossOre: total, roundingOre: rounding, payments: [{ code: "CASH", description: "Kontant", amountOre: total, currency: "DKK", isChange: false }] },
    ],
    lines,
    payments: payments ?? [{ code: "CASH", description: "Kontant", amountOre: total, saleOre: total, refundOre: 0, currencies: ["DKK"] }],
    vat: [...rates.values()],
    roundingOre: rounding,
    cashMovements,
    cashDifferences,
    stock,
    problems: [],
  };
}
const base = { journalNumber: 1, vat: { 2500: { accountNumber: 1010, vatCode: "U25" }, 0: { accountNumber: 1020, vatCode: null } }, payments: { CASH: 5810, CARD: 5820 }, roundingAccount: 3990 };
const sum = (lines) => lines.reduce((s, l) => s + l.amountOre, 0);
const byKind = (lines, kind) => lines.filter((l) => l.kind === kind);
const amountOn = (lines, account) => lines.filter((l) => l.accountNumber === account).reduce((s, l) => s + l.amountOre, 0);

// ---------------------------------------------------------------- sales, discounts, refunds
{
  const facts = zFacts([receiptLine(10000, { discount: 2000 }), receiptLine(4000, { rate: 0 }), receiptLine(5000, { refund: true })]);
  const net = buildLedger(facts, base);
  assert(net.problems.length === 0 && sum(net.lines) === 0, "sales, VAT-free sales and a refund give a balanced voucher", JSON.stringify(net.problems));
  assert(amountOn(net.lines, 1010) === -5000 && amountOn(net.lines, 1020) === -4000 && amountOn(net.lines, 5810) === 9000, "by default discounts and refunds are netted into sales", JSON.stringify(net.lines));
  assert(net.lines.find((l) => l.accountNumber === 1010).vatCode === "U25" && !net.lines.find((l) => l.accountNumber === 1020).vatCode, "only taxed sales carry a VAT code");

  const apart = buildLedger(facts, { ...base, discounts: { 2500: { accountNumber: 1050, vatCode: "U25" } }, refunds: { 2500: { accountNumber: 1060, vatCode: "U25" } } });
  assert(
    apart.problems.length === 0 && amountOn(apart.lines, 1010) === -12000 && amountOn(apart.lines, 1050) === 2000 && amountOn(apart.lines, 1060) === 5000 && sum(apart.lines) === 0,
    "with their own accounts, sales are booked before discount, and discounts and refunds apart",
    JSON.stringify(apart.lines)
  );
  const half = buildLedger(facts, { ...base, discounts: { 0: { accountNumber: 1050, vatCode: null } } });
  assert(half.problems.some((p) => p.code === "discount" && p.rateBps === 2500), "a discount at a rate without a discount account is reported", JSON.stringify(half.problems));
}

// ---------------------------------------------------------------- revenue accounts
{
  const facts = zFacts([receiptLine(6000, { revenueCode: "MAD", revenueName: "Mad" }), receiptLine(4000, { revenueCode: "DRIK" })]);
  const ledger = buildLedger(facts, { ...base, revenueAccounts: { MAD: { 2500: { accountNumber: 1011, vatCode: "U25" } } } });
  assert(amountOn(ledger.lines, 1011) === -6000 && amountOn(ledger.lines, 1010) === -4000 && ledger.lines.find((l) => l.accountNumber === 1011).text.includes("Mad"), "a revenue account can have its own sales account; the rest uses the VAT rate's account", JSON.stringify(ledger.lines));
}

// ---------------------------------------------------------------- payments and rounding
{
  const facts = zFacts([receiptLine(9980)], { rounding: 20, payments: [{ code: "CASH", description: "Kontant", amountOre: 6000, saleOre: 6000, refundOre: 0, currencies: ["DKK"] }, { code: "CARD", description: "Kort", amountOre: 4000, saleOre: 4000, refundOre: 0, currencies: ["DKK"] }] });
  const ledger = buildLedger(facts, base);
  assert(ledger.problems.length === 0 && amountOn(ledger.lines, 5810) === 6000 && amountOn(ledger.lines, 5820) === 4000 && amountOn(ledger.lines, 3990) === -20 && sum(ledger.lines) === 0, "payments per method, and the cash rounding", JSON.stringify(ledger));
  const noRounding = buildLedger(facts, { ...base, roundingAccount: null });
  assert(noRounding.problems.some((p) => p.code === "rounding"), "rounding without an account is reported");
  const foreign = buildLedger({ ...facts, payments: [{ ...facts.payments[0], currencies: ["EUR"] }, facts.payments[1]] }, base);
  assert(foreign.problems.some((p) => p.code === "currency"), "a payment in another currency is not booked as kroner", JSON.stringify(foreign.problems));
  const unmapped = buildLedger(facts, { ...base, payments: { CASH: 5810 } });
  assert(unmapped.problems.some((p) => p.code === "payment" && p.paymentCode === "CARD") || unmapped.problems.some((p) => p.code === "payment"), "a payment method without an account is reported", JSON.stringify(unmapped.problems));
}

// ---------------------------------------------------------------- cash in, out and differences
{
  const facts = zFacts([receiptLine(10000)], {
    cashMovements: [
      { number: 1, type: "cash_in", amountOre: 50000, reason: "Byttepenge", at },
      { number: 2, type: "cash_out", amountOre: 20000, reason: "Til banken", at },
    ],
    cashDifferences: [{ shiftId: "s", endTime: at, differenceOre: -250 }],
  });
  const missing = buildLedger(facts, base);
  assert(missing.problems.some((p) => p.code === "cash"), "cash put in or taken out needs cash accounts", JSON.stringify(missing.problems));
  const ledger = buildLedger(facts, { ...base, cash: { drawerAccount: 5810, cashInAccount: 5830, cashOutAccount: 5830, differenceAccount: 3995 } });
  assert(
    ledger.problems.length === 0 && amountOn(ledger.lines, 5830) === -50000 + 20000 && amountOn(ledger.lines, 3995) === 250 && amountOn(ledger.lines, 5810) === 10000 + 50000 - 20000 - 250 && sum(ledger.lines) === 0,
    "cash in, cash out and a shortage move between the drawer and their accounts",
    JSON.stringify(ledger.lines)
  );
}

// ---------------------------------------------------------------- VAT check
{
  // Three receipts of 0,99 kr at 25%: the till rounds each (0,20 VAT), the bookkeeping system the total (2,97 → 0,59).
  const facts = zFacts([receiptLine(99), receiptLine(99), receiptLine(99)]);
  const refused = buildLedger(facts, base);
  const check = refused.checks.vat.find((c) => c.rateBps === 2500);
  assert(check.receiptsVatOre === 60 && check.systemVatOre === 59 && refused.problems.some((p) => p.code === "vat_difference" && p.diffOre === 1), "a VAT difference from rounding is found", JSON.stringify(refused.checks));
  const adjusted = buildLedger(facts, { ...base, vatAdjustment: { outputVatAccount: 7250 } });
  const adjustment = byKind(adjusted.lines, "vat_adjustment");
  assert(adjusted.problems.length === 0 && amountOn(adjustment, 7250) === -1 && amountOn(adjustment, 1010) === 1 && sum(adjusted.lines) === 0, "with an account for VAT differences it is booked, so the VAT matches the receipts", JSON.stringify(adjusted.lines));
  // What the VAT account receives in the end: the system's VAT on the coded lines plus the adjustment.
  const vatInBooks = -adjusted.lines.filter((l) => l.vatCode).reduce((s, l) => s + vatIncluded(l.amountOre, 2500), 0) - amountOn(adjustment, 7250);
  assert(vatInBooks === 60, "the VAT in the books equals the VAT on the receipts", String(vatInBooks));
}

// ---------------------------------------------------------------- balance, empty, journal
{
  const facts = zFacts([receiptLine(10000)], { payments: [{ code: "CASH", description: "Kontant", amountOre: 9000, saleOre: 9000, refundOre: 0, currencies: ["DKK"] }] });
  assert(buildLedger(facts, base).problems.some((p) => p.code === "unbalanced"), "a voucher that does not balance is refused");
  assert(buildLedger(zFacts([]), base).problems.some((p) => p.code === "empty"), "an empty voucher is refused");
  assert(buildLedger(zFacts([receiptLine(100)]), { ...base, journalNumber: null }).problems.some((p) => p.code === "journal"), "e-conomic needs a journal");
  const mismatch = buildLedger({ ...zFacts([receiptLine(100)]), problems: [{ code: "facts_mismatch", detail: "vat" }] }, base);
  assert(mismatch.problems.some((p) => p.code === "facts_mismatch"), "receipts that do not match the Z-report stop the voucher");
}

// ---------------------------------------------------------------- stock
{
  const stock = [
    { productName: "Øl", quantityMilli: -2000, unitCostOre: 800 },
    { productName: "Øl", quantityMilli: 1000, unitCostOre: 800 }, // a refund puts one back
  ];
  const facts = zFacts([receiptLine(5000)], { stock });
  const inventory = { cogsAccount: 2010, inventoryAccount: 5500, adjustmentAccount: 2020 };
  const ledger = buildLedger(facts, { ...base, inventory });
  assert(ledger.problems.length === 0 && amountOn(ledger.lines, 2010) === 800 && amountOn(ledger.lines, 5500) === -800 && sum(ledger.lines) === 0, "the cost of goods sold moves from stock to the cost account", JSON.stringify(ledger.lines));
  const noCost = buildLedger(zFacts([receiptLine(5000)], { stock: [{ productName: "Chips", quantityMilli: -1000, unitCostOre: null }] }), { ...base, inventory });
  assert(noCost.problems.some((p) => p.code === "cost_missing"), "a product without a buy price is reported", JSON.stringify(noCost.problems));
  assert(buildLedger(facts, base).problems.some((p) => p.code === "inventory"), "stock bookkeeping needs stock accounts");

  const day = { source: { type: "inventory_day", day: "2026-12-20", createdAt: at }, movements: [{ productName: "Øl", kind: "waste", quantityMilli: -1000, unitCostOre: 800 }, { productName: "Vand", kind: "count", quantityMilli: 2000, unitCostOre: 300 }], problems: [] };
  const dayLedger = buildLedger(day, { ...base, inventory });
  assert(dayLedger.problems.length === 0 && amountOn(dayLedger.lines, 2020) === 800 - 600 && amountOn(dayLedger.lines, 5500) === -800 + 600, "waste and counts of a day are booked on the adjustment account", JSON.stringify(dayLedger));
}

// ---------------------------------------------------------------- reversal
{
  const ledger = buildLedger(zFacts([receiptLine(10000), receiptLine(4000, { rate: 0 })]), base);
  const reversed = reverseLines(ledger.lines);
  assert(
    reversed.every((l, i) => l.amountOre === -ledger.lines[i].amountOre && l.accountNumber === ledger.lines[i].accountNumber && l.vatCode === ledger.lines[i].vatCode && l.text.startsWith("Tilbageført")) && sum(reversed) === 0,
    "a reversal has the same accounts and VAT codes with opposite amounts"
  );
}

// ---------------------------------------------------------------- what was booked
{
  const vatAccounts = new Map([["U25", { rateBps: 2500, accountNumber: 7250 }]]);
  const lines = [
    { accountNumber: 5810, amountOre: 14000, vatCode: null },
    { accountNumber: 1010, amountOre: -10000, vatCode: "U25", rateBps: 2500 },
    { accountNumber: 1020, amountOre: -4000, vatCode: null },
  ];
  const booked = [
    { accountNumber: 5810, amountOre: 14000 },
    { accountNumber: 1010, amountOre: -8000 },
    { accountNumber: 7250, amountOre: -2000 },
    { accountNumber: 1020, amountOre: -4000 },
  ];
  assert(compareBooking(lines, booked, vatAccounts).ok, "a booking with the VAT split off matches the voucher");
  const roundedOtherWay = booked.map((e) => (e.accountNumber === 1010 ? { ...e, amountOre: -8001 } : e.accountNumber === 7250 ? { ...e, amountOre: -1999 } : e));
  assert(compareBooking(lines, roundedOtherWay, vatAccounts).ok, "one øre of VAT rounding is accepted");
  const wrong = compareBooking(lines, booked.map((e) => (e.accountNumber === 1020 ? { ...e, accountNumber: 1030 } : e)), vatAccounts);
  assert(!wrong.ok && wrong.rows.some((r) => r.accountNumber === 1020 && r.diffOre !== 0), "an amount on another account is found", JSON.stringify(wrong));
  const unbalanced = compareBooking(lines, booked.slice(1), vatAccounts);
  assert(!unbalanced.ok && !unbalanced.balanced, "a missing entry is found");
}

// ---------------------------------------------------------------- Dinero: paired lines and their VAT
{
  // Dinero takes the VAT out of every line it gets. Two receipts of 10,03 kr (VAT 2,01 each), paid in cash and by card:
  // Dinero gets two lines of 10,03 and finds 4,02 in VAT, like the receipts; once per line (e-conomic) it would be 4,01.
  const payments = [
    { code: "CASH", description: "Kontant", amountOre: 1003, saleOre: 1003, refundOre: 0, currencies: ["DKK"] },
    { code: "CARD", description: "Kort", amountOre: 1003, saleOre: 1003, refundOre: 0, currencies: ["DKK"] },
  ];
  const facts = zFacts([receiptLine(1003), receiptLine(1003)], { payments });
  const dineroOptions = { requireJournal: false, systemVat: dineroSystemVat };
  const once = buildLedger(facts, base);
  const dinero = buildLedger(facts, base, dineroOptions);
  assert(once.problems.some((p) => p.code === "vat_difference" && p.diffOre === 1), "rounded once per line, the VAT differs from the receipts by an øre", JSON.stringify(once.problems));
  assert(dinero.problems.length === 0 && dinero.checks.vat[0].systemVatOre === 402, "rounded per paired Dinero line, it matches the receipts, so nothing needs correcting", JSON.stringify(dinero.checks));

  // One receipt of 20,06 kr (VAT 4,01) paid half and half: now Dinero would find 4,02, and the øre is corrected.
  const split = zFacts([receiptLine(2006)], { payments });
  const unmapped = buildLedger(split, base, dineroOptions);
  const adjusted = buildLedger(split, { ...base, vatAdjustment: { outputVatAccount: 7250 } }, dineroOptions);
  const vatBooked = dineroSystemVat(adjusted.lines, 2500) + amountOn(adjusted.lines, 7250);
  assert(unmapped.problems.some((p) => p.code === "vat_difference" && p.diffOre === -1), "the difference Dinero's rounding would make is found before sending", JSON.stringify(unmapped.problems));
  assert(
    adjusted.problems.length === 0 && dineroSystemVat(adjusted.lines, 2500) === -402 && vatBooked === -401 && sum(adjusted.lines) === 0,
    "with a VAT rounding account the VAT account ends at the receipts' VAT: the correction never changes how the sales are split",
    JSON.stringify(adjusted.lines)
  );
  const pairs = pairLines(adjusted.lines);
  assert(pairs.at(-1).debit.kind === "vat_adjustment" || pairs.at(-1).credit.kind === "vat_adjustment", "the correction is paired last", JSON.stringify(pairs.map((p) => [p.debit.kind, p.credit.kind, p.ore])));

  // Discounts and refunds apart: VAT codes on both sides of a line; every account keeps exactly its total.
  const mixed = zFacts([receiptLine(10000, { discount: 2000 }), receiptLine(4000, { rate: 0 }), receiptLine(5000, { refund: true })]);
  const apart = buildLedger(mixed, { ...base, discounts: { 2500: { accountNumber: 1050, vatCode: "U25" } }, refunds: { 2500: { accountNumber: 1060, vatCode: "U25" } } }, dineroOptions);
  const payload = buildDineroPayload({ lines: apart.lines, date: "2026-12-20", label: "StarPay Z-7", reference: "SP-0123456789abcdef" });
  const rates = new Map([["U25", 2500]]);
  const sides = sidesOf(payload.Lines, rates);
  const accounts = [...new Set(apart.lines.map((l) => l.accountNumber))];
  assert(
    accounts.every((a) => amountOn(sides, a) === amountOn(apart.lines, a)) && payload.Lines.some((l) => l.AccountVatCode === "U25" && l.BalancingAccountVatCode === "U25"),
    "paired Dinero lines give every account exactly its total, with a VAT code on each side that has one",
    JSON.stringify(payload.Lines)
  );

  // What Dinero books: the VAT of each side on its VAT account, which StarPay compares as one total.
  const booked = [];
  for (const side of sides) {
    const vat = side.vatCode ? vatIncluded(side.amountOre, rates.get(side.vatCode)) : 0;
    booked.push({ accountNumber: side.accountNumber, amountOre: side.amountOre - vat });
    if (vat) booked.push({ accountNumber: 14261, amountOre: vat });
  }
  const vatCodes = new Map([["U25", { rateBps: 2500 }]]);
  assert(compareBooking(sides, booked, vatCodes).ok, "a Dinero booking with the VAT split off per side matches the voucher", JSON.stringify(compareBooking(sides, booked, vatCodes)));
  const off = booked.map((e, i) => (i === 0 ? { ...e, amountOre: e.amountOre + 100 } : e));
  assert(!compareBooking(sides, off, vatCodes).ok, "a Dinero booking that is one krone off does not");

  // A reversal of paired lines pairs the same way, so Dinero takes out exactly the opposite VAT.
  assert(dineroSystemVat(reverseLines(apart.lines), 2500) === -dineroSystemVat(apart.lines, 2500), "a reversal takes out exactly the opposite VAT in Dinero");
}

// ---------------------------------------------------------------- the Bilag
{
  const facts = zFacts([receiptLine(10000), receiptLine(2500, { refund: true })], { cashMovements: [{ number: 1, type: "cash_out", amountOre: 5000, reason: "Mælk 🥛 og æg", at }] });
  const mapping = { ...base, cash: { drawerAccount: 5810, cashOutAccount: 5830 } };
  const ledger = buildLedger(facts, mapping);
  const input = {
    merchant: { companyName: "Bager Ærø ApS", addressStreet: "Åboulevarden", addressNumber: "9", postCode: "8000", city: "Aarhus C", cvr: "12345678" },
    branch: null,
    facts,
    lines: ledger.lines,
    reference: "SP-0123456789abcdef",
    voucherNumber: 500,
    entryDate: "2026-12-20",
    originalDate: null,
    providerLabel: "e-conomic",
    kind: "original",
    revision: 0,
  };
  const a = await renderBilag(input);
  const b = await renderBilag(input);
  assert(a.pdf.subarray(0, 5).toString() === "%PDF-" && a.pdf.length < 5 * 1024 * 1024, "the Bilag is a PDF", String(a.pdf.length));
  assert(a.sha256 === b.sha256 && a.pdf.equals(b.pdf), "the same voucher gives the same file, byte for byte");
  const other = await renderBilag({ ...input, voucherNumber: 501 });
  assert(other.sha256 !== a.sha256, "another voucher gives another file");
  const reversal = await renderBilag({ ...input, kind: "reversal", lines: reverseLines(ledger.lines), reverses: { voucherNumber: 500, reference: input.reference }, correctionReason: "Forkert konto" });
  assert(reversal.pdf.subarray(0, 5).toString() === "%PDF-" && reversal.sha256 !== a.sha256, "a reversal has its own Bilag");
  const many = zFacts(Array.from({ length: 400 }, (_, i) => receiptLine(1000 + i)));
  many.transactions = Array.from({ length: 400 }, (_, i) => ({ ...many.transactions[0], id: `t${i}`, receiptNumber: i + 1 }));
  const big = await renderBilag({ ...input, facts: many, lines: buildLedger(many, base).lines });
  assert(big.pdf.length < 5 * 1024 * 1024, "400 receipts stay well inside e-conomic's limit", String(big.pdf.length));
}

console.log(`\n=== ACCOUNTING LEDGER SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
process.exit(failed === 0 ? 0 : 1);
