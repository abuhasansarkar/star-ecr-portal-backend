import { z } from "zod";

export const createPairingCodeSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1, "Give the register a name").max(100),
    branchId: z.string().uuid("Invalid branchId").nullable().optional(),
  }),
});

export const pairDeviceSchema = z.object({
  body: z.object({
    code: z.string().trim().min(8).max(16),
    terminalId: z.string().trim().min(1).max(64),
    serialNumber: z.string().trim().max(50).nullable().optional(),
    model: z.string().trim().max(50).nullable().optional(),
  }),
});

export const deviceIdParamSchema = z.object({
  params: z.object({ id: z.string().uuid("Invalid device id") }),
});

// ---- Till diagnostic logs ----
const LOG_LEVELS = ["debug", "info", "warn", "error"];
const NUL = String.fromCharCode(0);
// Postgres refuses NUL characters in text and jsonb.
const logText = (max) => z.string().max(max).transform((v) => v.split(NUL).join(""));

export const deviceLogsSchema = z.object({
  body: z.object({
    entries: z
      .array(
        z.object({
          // Made by the till per line, so a resent batch is not stored twice.
          clientLogId: z.string().trim().min(1).max(64).optional(),
          level: z.enum(LOG_LEVELS, { error: "level must be debug, info, warn or error" }),
          tag: logText(60).optional(),
          message: logText(2000).refine((v) => v.trim().length > 0, "message is empty"),
          context: z
            .record(z.string(), z.any())
            .refine((v) => JSON.stringify(v).length <= 4000, "context is too large (at most 4000 characters as JSON)")
            .refine((v) => !JSON.stringify(v).includes("\\u0000"), "context must not contain null characters")
            .nullable()
            .optional(),
          appVersion: z.string().trim().max(50).optional(),
          loggedAt: z.string().datetime({ offset: true }),
        })
      )
      .min(1, "Send at least one log entry")
      .max(200, "Send at most 200 log entries per request"),
  }),
});

export const deviceLogListSchema = z.object({
  params: z.object({ id: z.string().uuid("Invalid device id") }),
  query: z.object({
    level: z.enum(LOG_LEVELS).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
});
