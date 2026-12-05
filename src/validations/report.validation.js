import { z } from "zod";

// A register id, or "web" for sales recorded in the portal without a device.
const scopeField = z.union([z.string().uuid(), z.literal("web")]);

export const xReportQuerySchema = z.object({
  query: z.object({
    deviceId: scopeField.optional(),
    format: z.enum(["json", "html"]).optional(),
  }),
});

export const createZReportSchema = z.object({
  body: z.object({
    deviceId: z.string().uuid().nullable().optional(),
  }),
});

export const listZReportsQuerySchema = z.object({
  query: z.object({
    deviceId: scopeField.optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
});

export const zReportIdSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  query: z.object({ format: z.enum(["json", "html"]).optional() }),
});

export const receiptQuerySchema = z.object({
  params: z.object({ id: z.string().uuid() }),
});

export const emailReceiptSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ email: z.string().trim().toLowerCase().email().max(255) }),
});

export const verifyCvrCodeSchema = z.object({
  body: z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code") }),
});

export const adminMerchantIdSchema = z.object({
  params: z.object({ id: z.string().trim().min(1).max(100) }),
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export const salesAnalyticsQuerySchema = z.object({
  query: z.object({
    from: isoDate,
    to: isoDate,
    groupBy: z.enum(["product", "category", "day", "hour", "staff", "branch", "payment"]).default("product"),
    format: z.enum(["json", "csv"]).default("json"),
  }),
});

export const vatReportQuerySchema = z.object({
  query: z.object({
    from: isoDate,
    to: isoDate,
    format: z.enum(["json", "csv"]).default("json"),
  }),
});
