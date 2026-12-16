/** Builds and signs SKAT records the way the till does, for the two SKAT suites. */
import crypto from "crypto";
import fs from "fs";
import {
  buildCanonicalEvent,
  buildCanonicalTransaction,
  buildCanonicalZReport,
} from "../../src/utils/skatSignature.js";

export const CVR = "12345678";

const read = (name) => fs.readFileSync(new URL(`../fixtures/skat/${name}`, import.meta.url), "utf8");

/** Self-signed throw-away certificates, only for tests. `type` is "rsa" or "ec". */
export function fixture(type) {
  return { certificatePem: read(`${type}-cert.pem`), privateKeyPem: read(`${type}-key.pem`) };
}

const seal = { signature: "A".repeat(64), previousSignature: "GENESIS", certificateSerialNumber: "01", softwareVersion: "1.0.0" };

/** One coffee with a bottle deposit, paid in cash: the example in the signing guide. */
export function makeTransaction(overrides = {}) {
  const sequence = overrides.sequenceNumber ?? 1;
  return {
    clientTransactionId: crypto.randomUUID(),
    sequenceNumber: sequence,
    receiptNumber: `ECR1-${String(sequence).padStart(6, "0")}`,
    zReportNumber: 1,
    transactionType: "SALE",
    isTraining: false,
    ecrTransactionAt: "2026-12-13T14:22:10.123Z",
    currencyCode: "DKK",
    totalNetAmount: "32.0000",
    totalVatAmount: "8.0000",
    totalGrossAmount: "43.0000",
    signatureAlgorithm: "SHA256withRSA",
    ...seal,
    lines: [
      { lineNumber: 1, lineType: "SALE", productId: null, productCode: "COF-01", productName: "Kaffe, stor", revenueAccountCode: "1010", quantity: "1.0000", unitPrice: "40.0000", isTaxInclusive: true, taxCode: "S", vatRate: "25.0000", discountAmount: "0.0000", lineNetAmount: "32.0000", lineVatAmount: "8.0000", lineGrossAmount: "40.0000" },
      { lineNumber: 2, lineType: "DEPOSIT", productId: null, productCode: "PANT-A", productName: "Pant A", revenueAccountCode: "2050", quantity: "1.0000", unitPrice: "3.0000", isTaxInclusive: true, taxCode: "Z", vatRate: "0.0000", discountAmount: "0.0000", lineNetAmount: "3.0000", lineVatAmount: "0.0000", lineGrossAmount: "3.0000" },
    ],
    payments: [
      { paymentSequence: 1, paymentMethodId: null, paymentMethodCode: "CASH", paymentTypeSaftCode: "CASH", currencyCode: "DKK", amount: "43.0000", tenderedAmount: "50.0000", changeAmount: "7.0000", roundingAmount: "0.0000", externalReference: null, paymentIntentId: null },
    ],
    ...overrides,
  };
}

export function makeEvent(overrides = {}) {
  const sequence = overrides.eventSequenceNumber ?? 1;
  return {
    clientEventId: crypto.randomUUID(),
    eventSequenceNumber: sequence,
    eventNumberFormatted: `ECR1-E${String(sequence).padStart(6, "0")}`,
    eventType: "NO_SALE_DRAWER_OPEN",
    ecrEventAt: "2026-12-13T15:00:00.000Z",
    eventPayload: { reason: "Vekselpenge æøå", amount: "100.0000", details: { z: 1, a: [true, null] } },
    ...seal,
    ...overrides,
  };
}

export function makeZReport(overrides = {}) {
  const number = overrides.zReportNumber ?? 1;
  return {
    clientZReportId: crypto.randomUUID(),
    zReportNumber: number,
    zReportFormatted: `ECR1-Z${String(number).padStart(6, "0")}`,
    periodStartAt: "2026-12-13T06:00:00.000Z",
    periodEndAt: "2026-12-13T20:00:00.000Z",
    ecrGeneratedAt: "2026-12-13T20:00:05.000Z",
    startTransactionSeq: 1,
    endTransactionSeq: 1,
    transactionCount: 1,
    returnCount: 0,
    voidCount: 0,
    drawerOpenCount: 0,
    periodNetSales: "32.0000",
    periodVatSales: "8.0000",
    periodGrossSales: "43.0000",
    periodGrossReturns: "0.0000",
    periodRoundingTotal: "0.0000",
    grandTotalGrossSales: "43.0000",
    grandTotalGrossReturns: "0.0000",
    grandTotalNetCumulative: "43.0000",
    vatBreakdown: [{ taxCode: "S", vatRate: "25.0000", net: "32.0000", vat: "8.0000", gross: "40.0000" }],
    paymentBreakdown: [{ paymentTypeSaftCode: "CASH", amount: "43.0000", count: 1 }],
    cashDrawerSummary: { openingFloat: "500.0000", counted: "543.0000" },
    ...seal,
    ...overrides,
  };
}

const BUILDERS = { tx: buildCanonicalTransaction, event: buildCanonicalEvent, z: buildCanonicalZReport };

/** Returns the record with a real signature. `kind` is "tx", "event" or "z". */
export function sign(kind, record, { cvr = CVR, type = "rsa" } = {}) {
  const { certificatePem, privateKeyPem } = fixture(type);
  const certificateSerialNumber = new crypto.X509Certificate(certificatePem).serialNumber;
  const signature = crypto.createSign("SHA256").update(BUILDERS[kind](record, cvr), "utf8").sign(privateKeyPem, "base64");
  return { ...record, certificateSerialNumber, signature };
}
