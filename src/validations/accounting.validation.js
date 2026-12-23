import { z } from "zod";

const number = z.number().int().min(1).max(2_147_483_647);

/** Shared by e-conomic and Dinero. Key: VAT rate in basis points, e.g. "2500". vatCode null = no VAT code (0% only). */
const accounts = {
  payments: z.record(z.string().trim().min(1).max(20), number),
  roundingAccount: number.nullable(),
};

/** e-conomic: an account and VAT code per VAT rate (key in basis points). */
const economicByRate = z.record(
  z.string().regex(/^\d{1,5}$/),
  z.object({ accountNumber: number, vatCode: z.string().trim().min(1).max(5).nullable() })
);
const optionalAccount = number.nullable().optional();

/**
 * e-conomic. Only journal, sales per VAT rate, payments and rounding are required; the rest is chosen when the
 * merchant needs it: sales per revenue account, discounts and refunds on their own accounts, cash put in or taken out
 * and cash differences, VAT rounding differences, and (with stock bookkeeping) cost of goods sold and stock adjustments.
 */
export const mappingSchema = z.object({
  body: z.object({
    journalNumber: number,
    vat: economicByRate,
    ...accounts,
    revenueAccounts: z.record(z.string().trim().min(1).max(20), economicByRate).optional(),
    discounts: economicByRate.nullable().optional(),
    refunds: economicByRate.nullable().optional(),
    cash: z
      .object({ drawerAccount: number, cashInAccount: optionalAccount, cashOutAccount: optionalAccount, differenceAccount: optionalAccount })
      .nullable()
      .optional(),
    vatAdjustment: z.object({ outputVatAccount: number }).nullable().optional(),
    inventory: z.object({ cogsAccount: number, inventoryAccount: number, adjustmentAccount: number }).nullable().optional(),
  }),
});

/** Dinero has no journals. Its VAT codes are like U25, UEUV or HREP25. */
export const dineroMappingSchema = z.object({
  body: z.object({
    vat: z.record(
      z.string().regex(/^\d{1,5}$/),
      z.object({ accountNumber: number, vatCode: z.string().trim().min(1).max(10).nullable() })
    ),
    ...accounts,
  }),
});

export const chooseOrganizationSchema = z.object({ body: z.object({ organizationId: number }) });

export const accountingZReportsSchema = z.object({
  query: z.object({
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

/** Automatic sending, and whether StarPay books the vouchers ("book") or leaves them as drafts for the accountant. */
export const settingsSchema = z.object({
  body: z.object({ autoSend: z.boolean(), bookingMode: z.enum(["draft", "book"]), inventory: z.boolean() }),
});

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD.");
const reason = z.string().trim().min(3).max(500);

export const zReportParamSchema = z.object({ params: z.object({ id: z.string().uuid() }) });
export const inventoryDayParamSchema = z.object({ params: z.object({ date: day }) });
export const deliveryParamSchema = z.object({ params: z.object({ id: z.string().uuid() }) });

/** A booked voucher is cancelled by a reversal; a draft is deleted. Both need a reason for the audit trail. */
export const correctionSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ reason }) });

/** The day of the sales is in a closed period: book on this open day instead. */
export const resolvePeriodSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ entryDate: day }) });
export const resolveDayPeriodSchema = z.object({ params: z.object({ date: day }), body: z.object({ entryDate: day }) });
