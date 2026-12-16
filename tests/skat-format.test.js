/**
 * SKAT till signing: canonical strings, signatures, request validation and chain checks, without a
 * database. The expected strings come from topwise-t1-ecr-skat-signing-guide-Postgres_tabels.md.
 *
 *   node tests/skat-format.test.js
 */
import "../src/config/env.js";
import crypto from "crypto";
import fs from "fs";
import {
  algorithmForKey,
  buildCanonicalEvent,
  buildCanonicalTransaction,
  buildCanonicalZReport,
  canonicalJson,
  normalizeSerial,
  parseSkatCertificate,
  verifySkatSignature,
} from "../src/utils/skatSignature.js";
import { skatEventSchema, skatTransactionSchema, skatZReportSchema } from "../src/validations/skat.validation.js";
import { findChainProblems, findTotalsMismatch } from "../src/services/skat.service.js";
import { CVR, fixture, makeEvent, makeTransaction, makeZReport } from "./helpers/skat.js";

let failed = 0;
function assert(condition, message, detail = "") {
  if (condition) console.log(`  ✓ ${message}`);
  else {
    failed++;
    console.error(`  ✗ ${message}${detail ? `\n      ${detail}` : ""}`);
  }
}
const same = (actual, expected, message) => assert(actual === expected, message, `got      ${actual}\n      expected ${expected}`);
const ok = (schema, body) => schema.safeParse({ body }).success;

console.log("Canonical strings");

const guideTx = {
  deviceId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  sequenceNumber: 42,
  receiptNumber: "ECR1-000042",
  zReportNumber: 5,
  transactionType: "SALE",
  ecrTransactionAt: "2026-12-13T14:22:10.000Z",
  currencyCode: "DKK",
  totalNetAmount: "32.0000",
  totalVatAmount: "8.0000",
  totalGrossAmount: "43.0000",
  previousSignature: "MGUyN2Y4...base64PrevSig...==",
  // In the wrong order on purpose: the string sorts by lineNumber.
  lines: [
    { lineNumber: 2, lineType: "DEPOSIT", productCode: "PANT-A", revenueAccountCode: "2050", quantity: "1.0000", unitPrice: "3.0000", taxCode: "Z", vatRate: "0.0000", discountAmount: "0.0000", lineNetAmount: "3.0000", lineVatAmount: "0.0000", lineGrossAmount: "3.0000" },
    { lineNumber: 1, lineType: "SALE", productCode: "COF-01", revenueAccountCode: "1010", quantity: "1.0000", unitPrice: "40.0000", taxCode: "S", vatRate: "25.0000", discountAmount: "0.0000", lineNetAmount: "32.0000", lineVatAmount: "8.0000", lineGrossAmount: "40.0000" },
  ],
  payments: [
    { paymentSequence: 1, paymentTypeSaftCode: "CASH", currencyCode: "DKK", amount: "43.0000", tenderedAmount: "50.0000", changeAmount: "7.0000", roundingAmount: "0.0000", externalReference: null },
  ],
};
const GUIDE_STRING =
  "TX|12345678|9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d|42|ECR1-000042|5|SALE|2026-12-13T14:22:10.000Z|DKK|32.0000|8.0000|43.0000|LINES:1,SALE,COF-01,1010,1.0000,40.0000,S,25.0000,0.0000,32.0000,8.0000,40.0000;2,DEPOSIT,PANT-A,2050,1.0000,3.0000,Z,0.0000,0.0000,3.0000,0.0000,3.0000|PAYMENTS:1,CASH,DKK,43.0000,50.0000,7.0000,0.0000,|PREV:MGUyN2Y4...base64PrevSig...==";
same(buildCanonicalTransaction(guideTx, "12345678"), GUIDE_STRING, "receipt string equals the guide's example, character for character");
same(
  buildCanonicalTransaction({ ...guideTx, ecrTransactionAt: new Date(guideTx.ecrTransactionAt) }, "12345678"),
  GUIDE_STRING,
  "the same string is rebuilt from a stored row (Date instead of text)"
);

same(canonicalJson({ b: 1, a: { d: [true, null, "æ/ø"], c: "x" }, 10: 1, 9: 2 }), '{"10":1,"9":2,"a":{"c":"x","d":[true,null,"æ/ø"]},"b":1}', "event JSON: keys sorted at every level, no whitespace");
same(
  buildCanonicalEvent(
    { deviceId: guideTx.deviceId, eventSequenceNumber: 7, eventNumberFormatted: "ECR1-E000007", eventType: "PRICE_OVERRIDE", ecrEventAt: "2026-12-13T14:22:10.000Z", eventPayload: { reason: "damaged", newPrice: "10.0000" }, previousSignature: "GENESIS" },
    "12345678"
  ),
  'EVT|12345678|9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d|7|ECR1-E000007|PRICE_OVERRIDE|2026-12-13T14:22:10.000Z|{"newPrice":"10.0000","reason":"damaged"}|PREV:GENESIS',
  "journal event string follows the guide's field order"
);
const z = makeZReport({ deviceId: guideTx.deviceId, merchantId: "m", branchId: guideTx.deviceId, startTransactionSeq: null, endTransactionSeq: null });
same(
  buildCanonicalZReport(z, "12345678"),
  "ZREP|12345678|9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d|1|ECR1-Z000001|2026-12-13T06:00:00.000Z|2026-12-13T20:00:00.000Z|2026-12-13T20:00:05.000Z|||1|0|0|0|32.0000|8.0000|43.0000|0.0000|0.0000|43.0000|0.0000|43.0000|PREV:GENESIS",
  "Z-report string follows the guide's field order, empty when a sequence is missing"
);

console.log("Signatures and certificates");

for (const [type, algorithm] of [["rsa", "SHA256withRSA"], ["ec", "SHA256withECDSA"]]) {
  const { certificatePem, privateKeyPem } = fixture(type);
  const certificate = parseSkatCertificate(certificatePem);
  const signature = crypto.createSign("SHA256").update(GUIDE_STRING, "utf8").sign(privateKeyPem, "base64");
  assert(certificate.algorithm === algorithm && algorithmForKey(certificate.publicKeyPem) === algorithm, `${type} certificate uses ${algorithm}`);
  assert(verifySkatSignature(GUIDE_STRING, signature, certificate.publicKeyPem), `${algorithm} signature verifies with the certificate's public key`);
  assert(!verifySkatSignature(GUIDE_STRING.replace("43.0000", "44.0000"), signature, certificate.publicKeyPem), `${algorithm}: a changed amount breaks the signature`);
}
assert(!verifySkatSignature(GUIDE_STRING, "not base64", fixture("rsa").certificatePem), "garbage signatures are refused, not thrown");
assert(normalizeSerial("0A:1B") === "a1b" && normalizeSerial("0a1b") === "a1b" && normalizeSerial("00") === "0", "serial numbers compare regardless of case, colons and leading zeros");
let message = "";
try {
  parseSkatCertificate("-----BEGIN CERTIFICATE-----\nnope\n-----END CERTIFICATE-----");
} catch (error) {
  message = error.message;
}
assert(/not a valid X.509/.test(message), "an unreadable certificate gives a clear error");

console.log("Request validation");

const ids = { merchantId: "m", branchId: crypto.randomUUID(), deviceId: crypto.randomUUID() };
const tx = makeTransaction(ids);
assert(ok(skatTransactionSchema, tx), "a complete transaction is accepted", JSON.stringify(skatTransactionSchema.safeParse({ body: tx }).error?.issues));
assert(ok(skatTransactionSchema, { ...tx, payments: [] }), "a fully discounted sale may have no payments");
const bad = (patch) => !ok(skatTransactionSchema, { ...tx, ...patch });
assert(bad({ totalGrossAmount: "43" }) && bad({ totalGrossAmount: 43 }) && bad({ totalGrossAmount: "43.00" }) && bad({ totalGrossAmount: "043.0000" }), "amounts must be strings with exactly 4 decimals");
assert(bad({ totalGrossAmount: "10000000000.0000" }) && !bad({ totalGrossAmount: "9999999999.9999" }), "amounts are limited to NUMERIC(14,4)");
assert(bad({ ecrTransactionAt: "2026-12-13T14:22:10Z" }) && bad({ ecrTransactionAt: "2026-12-13T14:22:10.000+01:00" }) && bad({ ecrTransactionAt: "2026-02-31T10:00:00.000Z" }), "timestamps must be real UTC times with milliseconds");
assert(bad({ lines: [{ ...tx.lines[0], productCode: "A,B" }] }) && bad({ lines: [{ ...tx.lines[0], productCode: "A;B" }] }) && bad({ lines: [{ ...tx.lines[0], productCode: "A|B" }] }), "separators inside signed text are refused");
assert(bad({ lines: [] }) && bad({ lines: [tx.lines[0], tx.lines[0]] }), "lines must exist and have unique numbers");
assert(bad({ transactionType: "TRAINING" }) && bad({ isTraining: true }) && !bad({ transactionType: "TRAINING", isTraining: true }), "isTraining must agree with transactionType");
assert(bad({ signature: undefined }) && bad({ signature: "line\nbreak==========" }), "a single-line Base64 signature is required");
const event = makeEvent(ids);
assert(ok(skatEventSchema, event) && !ok(skatEventSchema, { ...event, eventType: "SALE" }), "only the guide's journal event types are accepted");
assert(!ok(skatEventSchema, { ...event, eventPayload: { price: 10.5 } }) && !ok(skatEventSchema, { ...event, eventPayload: undefined }) && !ok(skatEventSchema, { ...event, eventPayload: [1] }), "event JSON must be an object without decimal numbers");
assert(ok(skatZReportSchema, makeZReport(ids)), "a complete Z-report is accepted");

console.log("Chain and totals");

assert(!findTotalsMismatch(guideTx), "the guide's example totals are accepted (net without deposit)");
assert(!findTotalsMismatch({ ...guideTx, totalNetAmount: "35.0000" }), "net including the deposit is accepted too");
assert(findTotalsMismatch({ ...guideTx, totalGrossAmount: "44.0000" }) && findTotalsMismatch({ ...guideTx, totalNetAmount: "30.0000" }), "totals that do not match the lines are found");
const chain = (sequence, previousSignature, previous) => JSON.stringify(findChainProblems({ sequence, previousSignature }, previous));
same(chain(1, "GENESIS", null), '{"hasGap":false,"chainBroken":false}', "the first record starts from GENESIS");
same(chain(1, "AAAABBBBCCCCDDDD", null), '{"hasGap":false,"chainBroken":true}', "the first record with another start is reported");
same(chain(3, "sig2", { sequence: 2, signature: "sig2" }), '{"hasGap":false,"chainBroken":false}', "an unbroken chain has no problems");
same(chain(4, "sig3", { sequence: 2, signature: "sig2" }), '{"hasGap":true,"chainBroken":true}', "a missing record is reported");
same(chain(3, "other", { sequence: 2, signature: "sig2" }), '{"hasGap":false,"chainBroken":true}', "a wrong previous signature is reported");

assert(CVR === "12345678", "fixtures use the guide's CVR");

console.log("Migration");

const migration = fs.readFileSync(new URL("../drizzle/0021_skat_fiscal_tables.sql", import.meta.url), "utf8");
for (const table of ["skat_transactions", "skat_transaction_lines", "skat_transaction_payments", "skat_electronic_journal", "skat_z_reports", "skat_fiscal_audit_logs"]) {
  assert(migration.includes(`CREATE TABLE "${table}"`) && migration.includes(`BEFORE UPDATE OR DELETE ON "${table}"`), `${table} is created and append-only`);
}

console.log(failed ? `\n${failed} SKAT format check(s) failed` : "\nAll SKAT format checks passed");
process.exit(failed ? 1 : 0);
