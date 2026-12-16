/**
 * Danish SAF-T Cash Register: signature format and XML structure, without a database.
 *
 *   node tests/saft.test.js [output.xml]
 *
 * With an output path the generated sample file is written there, so it can be validated against
 * compliance/saft/SAF-T.xsd (npm run saft:validate -- <file>).
 */
import crypto from "crypto";
import fs from "fs";
import {
  buildSaftSignedData,
  danishDateTime,
  saftAbsAmount,
  saftAmountType,
  checkSigningWindow,
  signSaftData,
  verifySaftSignature,
} from "../src/utils/saftSignature.js";
import { buildSaftXml } from "../src/services/saft.service.js";

let failed = 0;
function assert(condition, message, detail = "") {
  if (condition) console.log(`  ✓ ${message}`);
  else {
    failed++;
    console.error(`  ✗ ${message}${detail ? `\n      ${detail}` : ""}`);
  }
}

console.log("SAF-T signature format");

// SKAT guideline v1.5.x, section 2.4.6: field order and formatting.
assert(
  buildSaftSignedData({
    previousSignature: "0",
    nr: "123456789",
    transID: "11334455",
    transType: "CASHSAL",
    transDate: "2014-01-24",
    transTime: "23:59:59",
    empID: "1003",
    transAmntIn: "1250.00",
    transAmntEx: "1000.00",
    registerID: "123.45678-A",
    companyIdent: "12345678",
  }) === "0;123456789;11334455;CASHSAL;2014-01-24;23:59:59;1003;1250.00;1000.00;123.45678-A;12345678",
  "signed string matches SKAT's example layout"
);

assert(saftAbsAmount(125000) === "1250.00" && saftAbsAmount(-9280) === "92.80" && saftAbsAmount(123456789) === "1234567.89", "amounts: two decimals, dot, no thousands separator, absolute");
assert(saftAmountType(100) === "C" && saftAmountType(-100) === "D" && saftAmountType(0) === "C", "amntTp: C for sales, D for returns");

const summer = danishDateTime(new Date("2026-07-01T10:15:30.000Z"));
const winter = danishDateTime(new Date("2026-01-15T23:30:05.000Z"));
assert(summer.date === "2026-07-01" && summer.time === "12:15:30", "summer time is UTC+2 (CEST)", JSON.stringify(summer));
assert(winter.date === "2026-01-16" && winter.time === "00:30:05", "winter time is UTC+1 and rolls the date", JSON.stringify(winter));

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 3072 });
const data = "0;1;f222c2f6-406b-46ef-a2fe-ad20c5114138;T-SALE;2026-11-30;12:49:44;1001;116.00;92.80;POS-TERM-01;31283345";
const signature = signSaftData(data, privateKey);
assert(Buffer.from(signature, "base64").length === 384, "RSA-3072 signature is 384 bytes, Base64 encoded");
assert(verifySaftSignature(data, signature, publicKey), "signature verifies with the public key");
assert(!verifySaftSignature(data.replace("116.00", "116.01"), signature, publicKey), "any change to the signed data breaks the signature");

// SKAT's reference code: sign(sha512(message)) with an RSA-SHA512 PKCS#1 v1.5 call, i.e. the digest is hashed again.
const skatStyle = crypto.createVerify("RSA-SHA512");
skatStyle.update(crypto.createHash("sha512").update(data, "utf8").digest());
assert(skatStyle.verify(publicKey, Buffer.from(signature, "base64")), "verifies exactly like SKAT's reference verifier (digest hashed again)");

console.log("SAF-T XML structure");

const CVR = "31283345";
const keyVersion = "DEV-test";
const certificatePem = publicKey.export({ type: "spki", format: "pem" }).toString().trim();
const merchant = { id: "m1", cvr: CVR, companyName: "Café Test ApS", name: "Jens Hansen", addressStreet: "Vestergade", addressNumber: "12", postCode: "8000", city: "Aarhus C", createdAt: new Date("2026-01-01T08:00:00Z") };
const register = { id: "dev-1", terminalId: "POS-TERM-01", name: "Kasse 1", branchId: "b1" };
const branch = { id: "b1", name: "Café Test - Vestergade", addressStreet: "Vestergade 12, 2. th.", addressPostal: "8000", addressCity: "Aarhus C" };
const staff = { id: "8c0f2d36-6d9e-4f3a-9c55-2f8a1b8f0a11", username: "cashier1", firstName: "Mette", lastName: "Sørensen", createdAt: new Date("2026-02-01T09:00:00Z") };
const unnamedStaff = { id: "9d1e3e47-7eaf-4a4b-8d66-3a9b2c9a1b22", username: "temp2", firstName: null, lastName: null, createdAt: new Date("2026-02-01T09:00:00Z") };
const cash = { id: "pm-cash", code: "CASH", description: "Cash (DKK)", isDigital: false };
const mobilepay = { id: "pm-mp", code: "MOBILEPAY", description: "MobilePay", isDigital: true };

function signedTx({ id, receiptNumber, at, grossOre, netOre, previous, originalTransactionId = null, roundingOre = 0, isTraining = false, seq }) {
  const { date, time } = danishDateTime(at);
  const fields = {
    previousSignature: previous,
    nr: String(receiptNumber),
    transID: id,
    transType: originalTransactionId ? "T-RETURN" : "T-SALE",
    transDate: date,
    transTime: time,
    empID: staff.id,
    transAmntIn: saftAbsAmount(grossOre),
    transAmntEx: saftAbsAmount(netOre),
    registerID: register.terminalId,
    companyIdent: CVR,
  };
  const signedData = buildSaftSignedData(fields);
  return {
    id, merchantId: "m1", branchId: "b1", deviceId: register.id, staffUserId: staff.id, receiptNumber, transactionDatetime: at,
    netAmountOre: netOre, totalVatAmountOre: grossOre - netOre, grossAmountOre: grossOre, roundingOre, status: "completed",
    originalTransactionId, customerReference: null, isTraining,
    saftRegisterId: register.terminalId, saftChainSeq: seq, saftNr: fields.nr, saftTransType: fields.transType, saftEmpId: staff.id,
    saftTransDate: date, saftTransTime: time, saftSignedData: signedData, saftSignature: signSaftData(signedData, privateKey), saftKeyVersion: keyVersion,
  };
}

const sale = signedTx({ id: crypto.randomUUID(), receiptNumber: 1, at: new Date("2026-11-30T11:49:44Z"), grossOre: 11600, netOre: 9280, previous: "0", roundingOre: -0, seq: 1 });
const refund = signedTx({ id: crypto.randomUUID(), receiptNumber: 2, at: new Date("2026-11-30T12:05:00Z"), grossOre: -11600, netOre: -9280, previous: sale.saftSignature, originalTransactionId: sale.id, seq: 2 });
const line = (tx, sign) => ({
  id: crypto.randomUUID(), transactionId: tx.id, sequenceNo: 1, productId: "p1", productCode: "CAP01", productName: "Cappuccino & kage",
  quantityMilli: 2000 * sign, unitPriceExVatOre: 4640, lineDiscountOre: sign > 0 ? 500 : -500, lineNetOre: 9280 * sign, lineVatRateBps: 2500, lineVatOre: 2320 * sign, lineGrossOre: 11600 * sign,
});
const z = {
  id: crypto.randomUUID(), scopeKey: register.id, zNumber: 1, createdAt: new Date("2026-11-30T21:00:00Z"), periodStart: null, periodEnd: new Date("2026-11-30T21:00:00Z"),
  receiptWatermark: 2, saleCount: 1, refundCount: 1, grossSalesOre: 11600, refundsOre: -11600, trainingCount: 0, trainingGrossOre: 0,
  vatBreakdown: JSON.stringify([{ rateBps: 2500, netOre: 0, vatOre: 0, grossOre: 0 }]),
  paymentBreakdown: JSON.stringify([{ code: "CASH", amountOre: 0, count: 2 }]),
  grandTotalSalesOre: 11600, grandTotalRefundsOre: -11600, grandTotalOre: 0,
};

const breakdown = (extra = {}) => ({
  artGroups: [{ categoryId: "11111111-2222-3333-4444-555555555555", num: 1, amountOre: 11600 }],
  empArtGroups: [{ staffId: staff.id, categoryId: "11111111-2222-3333-4444-555555555555", num: 1, amountOre: 11600 }],
  empPayments: [{ staffId: staff.id, code: "CASH", num: 1, amountOre: 11600 }, { staffId: staff.id, code: "MOBILEPAY", num: 1, amountOre: -11600 }],
  discountNum: 1, discountOre: 500, cashBoxNum: 1, voidNum: 0, voidOre: 0, openingFloatOre: 100000,
  empFloats: [{ staffId: staff.id, amountOre: 100000 }], copyNum: 1, copyOre: 11600,
  ...extra,
});
const journal = (id, eventType, at, fields = {}, parsed = {}) => ({
  id, eventType, eventDatetime: new Date(at), deviceId: register.id, branchId: "b1", staffUserId: staff.id, transactionId: null, ...fields, parsed,
});
const journalEvents = [
  journal(11, "STAFF_LOGIN", "2026-11-30T08:00:00Z", { staffUserId: unnamedStaff.id }),
  journal(12, "SALE", "2026-11-30T11:49:44Z", { transactionId: sale.id }, { receiptNumber: 1 }),
  journal(13, "RECEIPT_COPY", "2026-11-30T11:55:00Z", { transactionId: sale.id }, { receiptNumber: 1 }),
  journal(14, "X_REPORT", "2026-11-30T12:00:00Z", {}, {
    scope: register.id, nextZNumber: 1, receiptWatermark: 1, previousReceiptWatermark: 0, saleCount: 1, refundCount: 0,
    grossSalesOre: 11600, refundsOre: 0, trainingCount: 0, trainingGrossOre: 0,
    vatBreakdown: [{ rateBps: 2500, netOre: 9280, vatOre: 2320, grossOre: 11600 }], paymentBreakdown: [{ code: "CASH", amountOre: 11600, count: 1 }],
    grandTotalSalesOre: 11600, grandTotalRefundsOre: 0, grandTotalOre: 11600,
  }),
  journal(15, "CUSTOM_THING", "2026-11-30T13:00:00Z"),
];

const { xml, summary } = buildSaftXml(
  {
    merchant,
    branchId: null,
    txs: [sale, refund],
    linesByTx: new Map([[sale.id, [line(sale, 1)]], [refund.id, [line(refund, -1)]]]),
    paymentsByTx: new Map([
      [sale.id, [{ paymentMethodId: cash.id, amountOre: 15000, currency: "DKK", externalReference: null, isChange: false }, { paymentMethodId: cash.id, amountOre: -3400, currency: "DKK", externalReference: null, isChange: true }]],
      [refund.id, [{ paymentMethodId: mobilepay.id, amountOre: -11600, currency: "DKK", externalReference: "MP-123", isChange: false }]],
    ]),
    branchRows: [branch],
    registerRows: [register],
    staffRows: [staff, unnamedStaff],
    methodRows: [cash, mobilepay],
    taxRows: [{ rateBps: 2500, isActive: true, createdAt: new Date("2026-01-01T08:00:00Z") }],
    productById: new Map([["p1", { id: "p1", categoryId: "11111111-2222-3333-4444-555555555555", createdAt: new Date("2026-01-05T08:00:00Z") }]]),
    categoryById: new Map([["11111111-2222-3333-4444-555555555555", { id: "11111111-2222-3333-4444-555555555555", name: "Kaffe" }]]),
    zInPeriod: [z],
    journalEvents,
    reportBreakdowns: new Map([[z.id, breakdown()], ["journal:14", breakdown({ empFloats: [], copyNum: 1 })]]),
    certificateByVersion: new Map([[keyVersion, { keyVersion, certificatePem, isDevelopmentKey: true }]]),
    start: new Date("2026-11-30T00:00:00Z"),
    end: new Date("2026-12-01T00:00:00Z"),
  },
  new Date("2026-12-01T08:00:00Z")
);

const tag = (name) => (xml.match(new RegExp(`<${name}>([^<]*)</${name}>`)) || [])[1];
assert(xml.includes('<auditfile xmlns="urn:StandardAuditFile-Taxation-CashRegister:DK">'), "root is <auditfile> in the Danish cash register namespace");
assert(tag("auditfileVersion") === "1.0" && tag("companyIdent") === CVR, "header version 1.0 and the company CVR");
assert(xml.indexOf("<basics>") < xml.indexOf("<location>"), "master data (basics) comes before the locations");
assert(/<basicID>P-MOBILEPAY<\/basicID>\s*<predefinedBasicID>12011<\/predefinedBasicID>/.test(xml), "MobilePay maps to predefined payment code 12011");
assert(/<basicID>P-CASH<\/basicID>\s*<predefinedBasicID>12001<\/predefinedBasicID>/.test(xml), "cash maps to 12001");
assert(/<basicID>E-ZREPORT<\/basicID>\s*<predefinedBasicID>13009<\/predefinedBasicID>/.test(xml), "Z-report event maps to 13009");
assert(xml.includes("<basicID>NONE</basicID>") === false, "no NONE payment basic when the Z-report has payments");
assert(xml.indexOf("<event>") < xml.indexOf("<cashtransaction>"), "events come before cash transactions in the register");
assert(xml.indexOf(sale.saftSignature) < xml.indexOf(refund.saftSignature), "transactions are written in signature-chain order");
assert(xml.includes("<amntTp>D</amntTp>") && xml.includes("<transAmntIn>116.00</transAmntIn>"), "returns use absolute amounts with amntTp D");
assert(xml.includes("<streetname>Vestergade</streetname>") && xml.includes("<number>12</number>") && xml.includes("<additionalAddressDetails>2. th.</additionalAddressDetails>"), "branch address is split into street, number and details");
assert(xml.includes("Cappuccino &amp; kage"), "text is XML-escaped");
assert(!/<(\w+)><\/\1>/.test(xml), "no empty elements");
assert(!xml.includes("<rounding>"), "zero rounding is left out");
const events = [...xml.matchAll(/<event>([\s\S]*?)<\/event>/g)].map((m) => m[1]);
const eventTypeOf = (e) => (e.match(/<eventType>([^<]*)<\/eventType>/) || [])[1];
assert(events.length === 6, "journal events and the Z-report are exported as events", String(events.length));
assert(events.map(eventTypeOf).join(",") === "E-LOGIN,E-SALESRECEIPT,E-COPY,E-XREPORT,E-CUSTOM_THING,E-ZREPORT", "events are in time order", events.map(eventTypeOf).join(","));
for (const [id, code] of [["E-LOGIN", "13003"], ["E-SALESRECEIPT", "13012"], ["E-COPY", "13014"], ["E-XREPORT", "13008"], ["E-CUSTOM_THING", "13999"]]) {
  assert(new RegExp(`<basicID>${id}</basicID>\\s*<predefinedBasicID>${code}</predefinedBasicID>`).test(xml), `${id} maps to ${code}`);
}
assert(events[1].includes(`<transID>${sale.id}</transID>`) && events[1].includes("<eventText>Kvittering nr. 1</eventText>"), "receipt events carry the transaction id and receipt number");
assert(events[3].includes("<reportType>X report</reportType>") && events[3].includes("<reportID>X-14</reportID>"), "a printed X-report is an event with an X report");
assert(!events[3].includes("<reportEmpOpeningChangeFloats>"), "no empty per-employee float list");
assert(events[5].includes("<reportReceiptCopyNum>1</reportReceiptCopyNum>") && events[5].includes("<reportReceiptCopyAmnt>116.00</reportReceiptCopyAmnt>"), "Z-report counts receipt copies");
assert(events[5].includes(`<reportEmpArtGroup>`) && events[5].includes("<openingChangeFloatAmnt>1000.00</openingChangeFloatAmnt>"), "Z-report has per-employee article groups and opening floats");
assert(xml.includes("<firstName>Mette</firstName>") && xml.includes("<surName>Sørensen</surName>"), "employees carry their real names");
assert(xml.includes("<firstName>temp2</firstName>") && summary.warnings.some((w) => w.includes("temp2")), "staff without a name fall back to the username, with a warning");
assert(summary.eventCount === 6, "summary counts events", String(summary.eventCount));
assert(summary.transactionCount === 2 && summary.warnings.some((w) => w.includes("development key")), "summary counts transactions and warns about the development key");

let tampered = false;
try {
  buildSaftXml(tamperedExportData(), new Date());
} catch (e) {
  tampered = /no longer matches its SAF-T signature input/.test(e.message);
}
assert(tampered, "a changed amount on a signed transaction is detected at export");

function tamperedExportData() {
  return {
    merchant, branchId: null, txs: [{ ...sale, grossAmountOre: 11700 }], linesByTx: new Map(), paymentsByTx: new Map(),
    branchRows: [branch], registerRows: [register], staffRows: [staff], methodRows: [cash], taxRows: [], productById: new Map(), categoryById: new Map(),
    zInPeriod: [], journalEvents: [], reportBreakdowns: new Map(), certificateByVersion: new Map([[keyVersion, { keyVersion, certificatePem, isDevelopmentKey: true }]]),
    start: new Date("2026-11-30T00:00:00Z"), end: new Date("2026-12-01T00:00:00Z"),
  };
}

const altered = tamperedExportData();
altered.txs = [{ ...sale, saftSignature: refund.saftSignature }];
let rejectedSignature = false;
try { buildSaftXml(altered, new Date()); }
catch (error) { rejectedSignature = error.message.includes("Invalid SAF-T signature"); }
assert(rejectedSignature, "a substituted signature fails export");
const windowKey = { validFrom: 10, validTo: 20 };
assert(checkSigningWindow(windowKey, 15) === windowKey, "certificate within validity period");
for (const now of [9, 21]) {
  let blocked = false;
  try { checkSigningWindow(windowKey, now); } catch (error) { blocked = error.statusCode === 503; }
  assert(blocked, "signing blocked outside certificate window");
}

if (process.argv[2]) {
  fs.writeFileSync(process.argv[2], xml, "utf8");
  console.log(`Sample written to ${process.argv[2]}`);
}

if (failed) {
  console.error(`${failed} SAF-T check(s) failed.`);
  process.exit(1);
}
console.log("All SAF-T checks passed.");
process.exit(0);
