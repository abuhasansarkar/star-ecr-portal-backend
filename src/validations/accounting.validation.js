import { z } from "zod";

const number = z.number().int().min(1).max(2_147_483_647);

export const mappingSchema = z.object({
  body: z.object({
    journalNumber: number,
    // Key: VAT rate in basis points, e.g. "2500". vatCode null = no VAT code (0% only).
    vat: z.record(
      z.string().regex(/^\d{1,5}$/),
      z.object({ accountNumber: number, vatCode: z.string().trim().min(1).max(5).nullable() })
    ),
    payments: z.record(z.string().trim().min(1).max(20), number),
    roundingAccount: number.nullable(),
  }),
});

export const accountingZReportsSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
  }),
});

export const sendZReportSchema = z.object({ params: z.object({ id: z.string().uuid() }) });
