import { z } from "zod";
import { SKAT_AUDIT_CATEGORIES, SKAT_EVENT_TYPES } from "../db/schema.js";

// The till signs these values as text, so they must arrive exactly as signed: no trimming, no
// rounding, no number conversion. Anything in another format is refused instead of normalised.

/** Decimal string with exactly 4 decimals and at most `digits` digits before the point. */
const decimal = (digits) =>
  z
    .string()
    .regex(
      new RegExp(`^-?(0|[1-9]\\d{0,${digits - 1}})\\.\\d{4}$`),
      'Must be a decimal string with exactly 4 decimals, e.g. "40.0000"'
    )
    .refine((v) => v !== "-0.0000", 'Use "0.0000" for zero');
const amount = decimal(10); // NUMERIC(14,4)
const grandTotal = decimal(12); // NUMERIC(16,4)
const vatRate = z.string().regex(/^(0|[1-9]\d?)\.\d{4}$/, 'Must be a percentage with exactly 4 decimals, e.g. "25.0000"');

const utcTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "Must be UTC in the form YYYY-MM-DDTHH:mm:ss.sssZ")
  .refine((v) => {
    const date = new Date(v);
    return !Number.isNaN(date.getTime()) && date.toISOString() === v;
  }, "Is not a valid date and time");

const NUL = String.fromCharCode(0);
const isControl = (c) => c.charCodeAt(0) < 32;

// "|", ";" and "," separate the fields of the signed string, and the format has no escaping.
const signedText = (max) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (v) => ![...v].some((c) => "|;,".includes(c) || isControl(c)),
      'Must not contain "|", ";", "," or control characters (they separate fields in the signed string)'
    );
const plainText = (max) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !v.includes(NUL), "Must not contain a null character");

const uuid = z.string().uuid();
const optionalUuid = uuid.nullable().optional();
const sequence = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().min(0).max(2_147_483_647);
const base64 = z
  .string()
  .min(16)
  .max(2048)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, "Must be single-line Base64");
const previousSignature = z.union([z.literal("GENESIS"), base64]);
const currencyCode = z.string().regex(/^[A-Z]{3}$/, "Must be a 3-letter currency code");

const seal = {
  signature: base64,
  previousSignature,
  certificateSerialNumber: z.string().regex(/^[0-9A-Fa-f:]{1,128}$/, "Must be the certificate's hex serial number"),
  softwareVersion: plainText(50),
};
const origin = { merchantId: plainText(64), branchId: uuid, deviceId: uuid, staffUserId: optionalUuid };

function findJsonProblem(value, depth = 0) {
  if (depth > 8) return "is nested too deeply";
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    return 'must not contain decimal numbers: send amounts as strings, e.g. "40.0000"';
  }
  if (typeof value === "string" && value.includes(NUL)) return "must not contain null characters";
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const problem = key.includes(NUL) ? "must not contain null characters" : findJsonProblem(child, depth + 1);
      if (problem) return problem;
    }
  }
  return null;
}

/** JSON that the till and the server serialise identically: whole numbers only, limited depth. */
const signedJson = z.any().superRefine((value, ctx) => {
  const isObject = value && typeof value === "object" && !Array.isArray(value);
  const problem = isObject ? findJsonProblem(value) : "must be a JSON object";
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

const hasUnique = (items, key) => new Set(items.map((i) => i[key])).size === items.length;

export const skatCertificateSchema = z.object({
  body: z.object({ certificatePem: z.string().min(100).max(10_000), softwareVersion: plainText(50) }),
});

export const skatTransactionSchema = z.object({
  body: z
    .object({
      clientTransactionId: uuid,
      ...origin,
      shiftId: optionalUuid,
      staffSessionId: optionalUuid,
      customerId: optionalUuid,
      customerReference: plainText(100).nullable().optional(),
      sequenceNumber: sequence,
      receiptNumber: signedText(36),
      zReportNumber: sequence,
      transactionType: z.enum(["SALE", "RETURN", "TRAINING", "COPY"]),
      isTraining: z.boolean(),
      ecrTransactionAt: utcTime,
      currencyCode,
      totalNetAmount: amount,
      totalVatAmount: amount,
      totalGrossAmount: amount,
      ...seal,
      signatureAlgorithm: z.enum(["SHA256withRSA", "SHA256withECDSA"]),
      lines: z
        .array(
          z.object({
            lineNumber: z.number().int().min(1).max(100_000),
            lineType: z.enum(["SALE", "RETURN", "DISCOUNT", "DEPOSIT"]),
            productId: optionalUuid,
            productCode: signedText(64),
            productName: plainText(255),
            revenueAccountCode: signedText(32),
            quantity: amount,
            unitPrice: amount,
            isTaxInclusive: z.boolean(),
            taxCode: z.enum(["S", "E", "Z"]),
            vatRate,
            discountAmount: amount,
            lineNetAmount: amount,
            lineVatAmount: amount,
            lineGrossAmount: amount,
          })
        )
        .min(1)
        .max(1000)
        .refine((lines) => hasUnique(lines, "lineNumber"), "lineNumber must be unique"),
      // Empty when nothing is due, e.g. a sale discounted to 0.
      payments: z
        .array(
          z.object({
            paymentSequence: z.number().int().min(1).max(1000),
            paymentMethodId: optionalUuid,
            paymentMethodCode: plainText(50),
            paymentTypeSaftCode: z.enum(["CASH", "CARD", "MOBILE", "VOUCHER", "OTHER"]),
            currencyCode,
            amount,
            tenderedAmount: amount,
            changeAmount: amount,
            roundingAmount: amount,
            externalReference: signedText(128).or(z.literal("")).nullable().optional(),
            paymentIntentId: plainText(128).nullable().optional(),
          })
        )
        .max(50)
        .refine((payments) => hasUnique(payments, "paymentSequence"), "paymentSequence must be unique"),
    })
    // isTraining is not part of the signed string; transactionType is, so the two must agree.
    .refine((b) => b.transactionType === "COPY" || b.isTraining === (b.transactionType === "TRAINING"), {
      path: ["isTraining"],
      message: "Must be true for TRAINING and false for SALE and RETURN",
    }),
});

export const skatEventSchema = z.object({
  body: z.object({
    clientEventId: uuid,
    ...origin,
    eventSequenceNumber: sequence,
    eventNumberFormatted: signedText(36),
    eventType: z.enum(SKAT_EVENT_TYPES),
    ecrEventAt: utcTime,
    eventPayload: signedJson,
    ...seal,
  }),
});

export const skatZReportSchema = z.object({
  body: z.object({
    clientZReportId: uuid,
    ...origin,
    zReportNumber: sequence,
    zReportFormatted: signedText(36),
    periodStartAt: utcTime,
    periodEndAt: utcTime,
    ecrGeneratedAt: utcTime,
    startTransactionSeq: sequence.nullable().optional(),
    endTransactionSeq: sequence.nullable().optional(),
    transactionCount: count,
    returnCount: count,
    voidCount: count,
    drawerOpenCount: count,
    periodNetSales: amount,
    periodVatSales: amount,
    periodGrossSales: amount,
    periodGrossReturns: amount,
    periodRoundingTotal: amount,
    grandTotalGrossSales: grandTotal,
    grandTotalGrossReturns: grandTotal,
    grandTotalNetCumulative: grandTotal,
    vatBreakdown: z.array(z.record(z.string(), z.any())).max(50),
    paymentBreakdown: z.array(z.record(z.string(), z.any())).max(50),
    cashDrawerSummary: z.record(z.string(), z.any()),
    ...seal,
  }),
});

export const skatIdSchema = z.object({ params: z.object({ id: uuid }) });

const listQuery = {
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  deviceId: uuid.optional(),
};
export const skatListSchema = z.object({ query: z.object(listQuery) });
export const skatAuditListSchema = z.object({
  query: z.object({ ...listQuery, category: z.enum(SKAT_AUDIT_CATEGORIES).optional() }),
});
export const skatVerifySchema = z.object({ query: z.object({ deviceId: uuid.optional() }) });
