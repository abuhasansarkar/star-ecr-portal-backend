import { z } from "zod";

/** A real calendar day, so 2026-02-31 is refused. */
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD.")
  .refine((value) => {
    const time = Date.parse(`${value}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
  }, "This date does not exist.");
/** Automatic sending starts between 2020 and a year ahead: a mistyped year must not send everything, or nothing. */
const startDay = day.refine(
  (value) => value >= "2020-01-01" && Date.parse(`${value}T00:00:00Z`) <= Date.now() + 366 * 86_400_000,
  "Choose a day from 2020 to a year from now."
);
const number = z.number().int().min(1).max(2_147_483_647);

/** Shared by e-conomic and Dinero. Key: VAT rate in basis points, e.g. "2500". vatCode null = no VAT code (0% only). */
const accounts = {
  payments: z.record(z.string().trim().min(1).max(20), number),
  roundingAccount: number.nullable(),
};

/** An account and VAT code per VAT rate (key in basis points). e-conomic codes have up to 5 characters, Dinero's 10. */
const byRate = (codeLength) =>
  z.record(z.string().regex(/^\d{1,5}$/), z.object({ accountNumber: number, vatCode: z.string().trim().min(1).max(codeLength).nullable() }));
const economicByRate = byRate(5);
const dineroByRate = byRate(10);
const optionalAccount = number.nullable().optional();

/**
 * Chosen when the merchant needs it, the same for both systems: sales per revenue account, discounts and refunds on
 * their own accounts, cash put in or taken out and cash differences, VAT rounding differences, and (with stock
 * bookkeeping) cost of goods sold and stock adjustments.
 */
const extended = (rates) => ({
  revenueAccounts: z.record(z.string().trim().min(1).max(20), rates).optional(),
  discounts: rates.nullable().optional(),
  refunds: rates.nullable().optional(),
  cash: z
    .object({ drawerAccount: number, cashInAccount: optionalAccount, cashOutAccount: optionalAccount, differenceAccount: optionalAccount })
    .nullable()
    .optional(),
  vatAdjustment: z.object({ outputVatAccount: number }).nullable().optional(),
  inventory: z.object({ cogsAccount: number, inventoryAccount: number, adjustmentAccount: number }).nullable().optional(),
});

/** e-conomic. Only journal, sales per VAT rate, payments and rounding are required. */
export const mappingSchema = z.object({
  body: z.object({ journalNumber: number, vat: economicByRate, ...accounts, ...extended(economicByRate) }),
});

/** Dinero has no journals. Its VAT codes are like U25, UEUV or HREP25. Sales per VAT rate, payments and rounding are required. */
export const dineroMappingSchema = z.object({
  body: z.object({ vat: dineroByRate, ...accounts, ...extended(dineroByRate) }),
});

export const chooseOrganizationSchema = z.object({ body: z.object({ organizationId: number }) });

/** `status`: only the reports of one tab in the portal; left out = all. */
export const accountingZReportsSchema = z.object({
  query: z.object({
    status: z.enum(["unsent", "draft", "booked", "attention", "empty"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
  }),
});

/** Dinero: `confirmUnknown` = the person has looked in Dinero and an earlier attempt is not there. */
export const sendZReportSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ confirmUnknown: z.boolean().optional() }).optional(),
});

export const confirmSentSchema = z.object({ params: z.object({ id: z.string().uuid() }) });

/**
 * Automatic sending, and whether StarPay books the vouchers ("book") or leaves them as drafts for the accountant.
 * `autoSendFrom`: Z-reports made on this local day or later are sent; left out = the start already set, or from now on.
 */
export const settingsSchema = z.object({
  body: z.object({ autoSend: z.boolean(), autoSendFrom: startDay.optional(), bookingMode: z.enum(["draft", "book"]), inventory: z.boolean() }),
});

const reason = z.string().trim().min(3).max(500);

export const zReportParamSchema = z.object({ params: z.object({ id: z.string().uuid() }) });
export const inventoryDayParamSchema = z.object({ params: z.object({ date: day }) });
/** Dinero: `confirmUnknown` as for a Z-report. */
export const sendInventoryDaySchema = z.object({ params: z.object({ date: day }), body: z.object({ confirmUnknown: z.boolean().optional() }).optional() });
export const deliveryParamSchema = z.object({ params: z.object({ id: z.string().uuid() }) });

/** A booked voucher is cancelled by a reversal; a draft is deleted. Both need a reason for the audit trail. */
export const correctionSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ reason }) });
/** Dinero: `confirmUnknown` = an earlier reversal whose arrival is uncertain is not in Dinero. */
export const reverseSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ reason, confirmUnknown: z.boolean().optional() }) });

/** The day of the sales is in a closed period: book on this open day instead. */
export const resolvePeriodSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ entryDate: day }) });
export const resolveDayPeriodSchema = z.object({ params: z.object({ date: day }), body: z.object({ entryDate: day }) });
