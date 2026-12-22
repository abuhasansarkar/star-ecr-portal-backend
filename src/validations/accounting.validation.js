import { z } from "zod";

const number = z.number().int().min(1).max(2_147_483_647);

/** Shared by e-conomic and Dinero. Key: VAT rate in basis points, e.g. "2500". vatCode null = no VAT code (0% only). */
const accounts = {
  payments: z.record(z.string().trim().min(1).max(20), number),
  roundingAccount: number.nullable(),
};

export const mappingSchema = z.object({
  body: z.object({
    journalNumber: number,
    vat: z.record(
      z.string().regex(/^\d{1,5}$/),
      z.object({ accountNumber: number, vatCode: z.string().trim().min(1).max(5).nullable() })
    ),
    ...accounts,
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
