import { z } from "zod";
import { parseMoneyInputToDkk } from "../utils/pricing.js";

const moneyField = z.preprocess(
  (val) => {
    const parsed = parseMoneyInputToDkk(val);
    return parsed === null ? val : parsed;
  },
  z
    .number({ error: "Amount must be a valid number (e.g. 10.00 or 10,00)" })
    .min(0, "Amount cannot be negative")
    .max(10000000, "Amount exceeds maximum allowed value")
);

// Quantities are stored in thousandths (quantity_milli): at least 0.001 and at most 3 decimals, never rounded to 0.
const positiveQtyField = z.coerce
  .number()
  .gt(0, "Quantity must be greater than 0")
  .max(100000)
  .refine((v) => Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-6, "Quantity can have at most 3 decimals (e.g. 0.125)");

const taxRateField = z.preprocess(
  (val) => {
    const parsed = parseMoneyInputToDkk(val);
    return parsed === null ? val : parsed;
  },
  z.number().min(0).max(100)
);

const uuidParam = z.object({
  id: z.string().uuid("Invalid resource ID"),
});

/**
 * A cashier PIN or password. Numeric PINs that anyone would try first are refused: one digit
 * repeated (0000), a run up or down (1234, 4321) and a few well-known ones (1212, 2580).
 */
const COMMON_PINS = new Set(["1212", "2580", "0852", "1004", "6969"]);
export function isWeakPin(value) {
  if (!/^\d+$/.test(value)) return false;
  if (/^(\d)\1+$/.test(value) || COMMON_PINS.has(value)) return true;
  const digits = [...value].map(Number);
  const steps = digits.slice(1).map((d, i) => d - digits[i]);
  return steps.every((s) => s === 1) || steps.every((s) => s === -1);
}
const staffPinField = z
  .string()
  .min(4, "PIN or password must be at least 4 characters")
  .max(100)
  .refine((v) => !isWeakPin(v), "This PIN is too easy to guess (such as 0000 or 1234). Choose another.");

export const ecrIdParamSchema = z.object({ params: uuidParam });

// Branches
const timeZoneField = z
  .string()
  .trim()
  .max(50)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "Unknown time zone. Use a name such as Europe/Copenhagen.");

export const createBranchSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1, "Branch name is required").max(100),
    addressStreet: z.string().trim().max(200).optional(),
    addressPostal: z.string().trim().max(200).optional(),
    addressCity: z.string().trim().max(200).optional(),
    phone: z.string().trim().max(20).optional(),
    timeZone: timeZoneField.optional(),
    active: z.boolean().optional().default(true),
  }),
});

export const updateBranchSchema = z.object({
  params: uuidParam,
  body: z
    .object({
      name: z.string().trim().min(1).max(100).optional(),
      addressStreet: z.string().trim().max(200).nullable().optional(),
      addressPostal: z.string().trim().max(200).nullable().optional(),
      addressCity: z.string().trim().max(200).nullable().optional(),
      phone: z.string().trim().max(20).nullable().optional(),
      timeZone: timeZoneField.optional(),
      active: z.boolean().optional(),
    })
    .refine((d) => Object.keys(d).length > 0, "At least one branch field is required"),
});

const jsonStringField = z.string().refine(
  (val) => {
    try {
      const parsed = JSON.parse(val);
      return typeof parsed === "object" && parsed !== null;
    } catch {
      return false;
    }
  },
  { message: "permissionsBlob must be a valid JSON object string" }
);

// POS Roles & Staff Accounts
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM, e.g. 08:00");
const staffScheduleFields = {
  /** "YYYY-MM-DD" (the account works until that day ends, Danish time) or a full ISO time; null clears it. */
  expiresAt: z
    .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.string().datetime({ offset: true })], { error: "Use a date like 2026-12-31" })
    .nullable()
    .optional(),
  /** Allowed weekdays as a bitmask: 1 = Monday … 64 = Sunday, 127 = every day; null = every day. */
  loginDays: z.number().int().min(1, "Choose at least one day").max(127).nullable().optional(),
  loginFrom: hhmm.nullable().optional(),
  loginTo: hhmm.nullable().optional(),
};
const scheduleRefine = (d) => (d.loginFrom == null) === (d.loginTo == null);
const scheduleRefineMsg = { message: "Give both a from and a to time, or neither.", path: ["loginTo"] };
export const createPosRoleSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1, "Role name is required").max(50),
    permissionsBlob: jsonStringField.optional().default("{}"),
  }),
});

export const updatePosRoleSchema = z.object({
  params: uuidParam,
  body: z
    .object({
      name: z.string().trim().min(1).max(50).optional(),
      permissionsBlob: jsonStringField.optional(),
    })
    .refine((d) => Object.keys(d).length > 0, "At least one role field is required"),
});

// Real names for the SAF-T employee list. An empty string clears the value.
const staffNameField = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === "" ? null : v));

export const createStaffAccountSchema = z.object({
  body: z.object({
    branchId: z.string().uuid().nullable().optional(),
    roleId: z.string().uuid().nullable().optional(),
    username: z.string().trim().min(2).max(50),
    firstName: staffNameField(50),
    lastName: staffNameField(100),
    password: staffPinField,
    active: z.boolean().optional().default(true),
    ...staffScheduleFields,
  }).refine(scheduleRefine, scheduleRefineMsg),
});

export const updateStaffAccountSchema = z.object({
  params: uuidParam,
  body: z
    .object({
      branchId: z.string().uuid().nullable().optional(),
      roleId: z.string().uuid().nullable().optional(),
      username: z.string().trim().min(2).max(50).optional(),
      firstName: staffNameField(50),
      lastName: staffNameField(100),
      password: staffPinField.optional(),
      active: z.boolean().optional(),
      ...staffScheduleFields,
    })
    .refine((d) => Object.keys(d).length > 0, "At least one staff field is required")
    .refine((d) => (d.loginFrom === undefined) === (d.loginTo === undefined) && scheduleRefine(d), scheduleRefineMsg),
});

export const staffLoginSchema = z.object({
  body: z.object({
    username: z.string().trim().min(1),
    password: z.string().min(1),
    deviceId: z.string().uuid().nullable().optional(),
  }),
});

export const staffLogoutSchema = z.object({
  body: z.object({
    sessionId: z.string().uuid(),
  }),
});

// Payment Methods
export const createPaymentMethodSchema = z.object({
  body: z.object({
    code: z.string().trim().min(1).max(20),
    description: z.string().trim().min(1).max(50),
    isDigital: z.boolean().optional().default(false),
    isActive: z.boolean().optional().default(true),
  }),
});

export const updatePaymentMethodSchema = z.object({
  params: uuidParam,
  body: z
    .object({
      code: z.string().trim().min(1).max(20).optional(),
      description: z.string().trim().min(1).max(50).optional(),
      isDigital: z.boolean().optional(),
      isActive: z.boolean().optional(),
    })
    .refine((d) => Object.keys(d).length > 0, "At least one payment method field is required"),
});

// Shifts
export const openShiftSchema = z.object({
  body: z.object({
    branchId: z.string().uuid().nullable().optional(),
    staffUserId: z.string().uuid().nullable().optional(),
    deviceId: z.string().uuid().nullable().optional(),
    openingFloat: moneyField.optional().default(0),
  }),
});

export const closeShiftSchema = z.object({
  params: uuidParam,
  body: z.object({
    closingCashCounted: moneyField,
    /** From a till: the signed-in cashier's session (the server takes the staff member from it). */
    staffSessionId: z.string().uuid().nullable().optional(),
    staffUserId: z.string().uuid().nullable().optional(),
  }),
});

// Cash in / cash out (float top-up, bank drop, small purchase paid from the drawer)
export const createCashMovementSchema = z.object({
  params: uuidParam,
  body: z.object({
    type: z.enum(["cash_in", "cash_out"], { error: "type must be cash_in or cash_out" }),
    amount: moneyField.refine((v) => v > 0, "Amount must be more than 0"),
    reason: z.string().trim().min(1, "Give a reason").max(200),
    // Created by the till with the movement, so a resend after a lost answer is not booked twice.
    clientMovementId: z.string().trim().min(8).max(64).optional(),
    // When it happened on the till, if it is sent later (offline).
    occurredAt: z
      .string()
      .datetime({ offset: true })
      .refine((v) => new Date(v).getTime() <= Date.now() + 24 * 3_600_000, "occurredAt cannot be in the future")
      .optional(),
    /** From a till: the signed-in cashier's session (the server takes the staff member from it). */
    staffSessionId: z.string().uuid().nullable().optional(),
    staffUserId: z.string().uuid().nullable().optional(),
  }),
});

export const shiftIdSchema = z.object({ params: uuidParam });

// Transactions & Refunds
export const createTransactionSchema = z.object({
  body: z.object({
    branchId: z.string().uuid().nullable().optional(),
    deviceId: z.string().uuid().nullable().optional(),
    staffUserId: z.string().uuid().nullable().optional(),
    shiftId: z.string().uuid().nullable().optional(),
    staffSessionId: z.string().uuid().nullable().optional(),
    customerReference: z.string().trim().max(64).nullable().optional(),
    // Loyalty customer (earns points on live sales).
    customerId: z.string().uuid().nullable().optional(),
    // Client-generated idempotency key (e.g. a UUID created when the sale starts on the POS).
    clientTransactionId: z.string().trim().min(8).max(64).optional(),
    isTraining: z.boolean().optional().default(false),
    lines: z
      .array(
        z.object({
          productId: z.string().uuid().nullable().optional(),
          productCode: z.string().trim().max(30).optional(),
          productName: z.string().trim().min(1).max(160).optional(),
          quantity: positiveQtyField,
          unitPrice: moneyField.optional(),
          isTaxInclusive: z.boolean().optional(),
          vatRate: taxRateField.optional(),
          discount: moneyField.optional().default(0),
          // Set by a till that already added a linked product (e.g. bottle deposit) itself:
          // the 1-based number of the line it belongs to. The server then does not add it again.
          linkedFromLineNo: z.coerce.number().int().min(1).max(1000).optional(),
        })
      )
      .min(1, "Transaction must contain at least one line item"),
    payments: z
      .array(
        z.object({
          paymentMethodId: z.string().uuid().nullable().optional(),
          paymentMethodCode: z.string().trim().max(20).optional(),
          amount: moneyField,
          currency: z.string().trim().max(10).optional().default("DKK"),
          externalReference: z.string().trim().max(100).nullable().optional(),
          /** An approved card payment from POST /payments/intents. Defaults the method to CARD. */
          paymentIntentId: z.string().uuid("Invalid paymentIntentId").optional(),
        })
      )
      .min(1, "Transaction must contain at least one payment"),
  }),
});

export const refundTransactionSchema = z.object({
  params: uuidParam,
  body: z
    .object({
      branchId: z.string().uuid().nullable().optional(),
      deviceId: z.string().uuid().nullable().optional(),
      staffUserId: z.string().uuid().nullable().optional(),
      shiftId: z.string().uuid().nullable().optional(),
      staffSessionId: z.string().uuid().nullable().optional(),
      /** Idempotency key: the same key never pays a refund out twice (or send an Idempotency-Key header). */
      clientTransactionId: z.string().trim().min(8).max(64).optional(),
      reason: z.string().trim().max(250).optional(),
      /** Partial refund: lines of the original receipt and how many units of each. Omit to refund everything left. */
      lines: z
        .array(
          z.object({
            lineId: z.string().uuid("Invalid lineId"),
            quantity: positiveQtyField,
          })
        )
        .max(200)
        .optional(),
      /** How the money is returned (e.g. CASH, CARD). Defaults to how the customer paid. */
      refundPaymentMethodCode: z.string().trim().min(1).max(20).optional(),
      /** Put the returned goods back in stock (default). false for damaged or discarded goods. */
      restock: z.boolean().optional(),
    })
    .optional()
    .default({}),
});

export const listTransactionsQuerySchema = z.object({
  query: z.object({
    branchId: z.string().uuid().optional(),
    status: z.enum(["completed", "partially_refunded", "refunded", "voided"]).optional(),
    isTraining: z
      .enum(["true", "false"])
      .transform((v) => v === "true")
      .optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
});

// Compliance & Outbound Sync
export const journalQuerySchema = z.object({
  query: z.object({
    branchId: z.string().uuid().optional(),
    deviceId: z.string().uuid().optional(),
    eventType: z.string().trim().max(50).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
});

export const createSaftExportSchema = z.object({
  body: z.object({
    branchId: z.string().uuid().nullable().optional(),
    deviceId: z.string().uuid().nullable().optional(),
    exportType: z.enum(["PERIODIC", "ANNUAL", "AUDIT"]).optional().default("PERIODIC"),
    // A date (2026-12-01) means that whole day in Danish time; an exact time is used as given.
    periodStart: z.union([z.iso.date(), z.string().datetime()]),
    periodEnd: z.union([z.iso.date(), z.string().datetime()]),
  }),
});

export const outboundSyncQuerySchema = z.object({
  query: z.object({
    status: z.enum(["pending", "sent", "failed"]).default("pending"),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  }),
});

export const ackOutboundSyncSchema = z.object({
  body: z.object({
    syncIds: z.array(z.coerce.number().int().positive()).min(1).max(500),
  }),
});

export const registerIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid register ID"),
  }),
});

export const updateRegisterSchema = z.object({
  params: z.object({
    id: z.string().uuid("Invalid register ID"),
  }),
  body: z
    .object({
      name: z.string().trim().min(1).max(100).optional(),
      branchId: z.string().uuid().nullable().optional(),
      status: z.enum(["online", "offline", "syncing"]).optional(),
      model: z.string().trim().max(80).nullable().optional(),
      serialNumber: z.string().trim().max(80).nullable().optional(),
    })
    .refine(
      (b) =>
        b.name !== undefined ||
        b.branchId !== undefined ||
        b.status !== undefined ||
        b.model !== undefined ||
        b.serialNumber !== undefined,
      { message: "Provide at least one register field to update" }
    ),
});

export const complianceListQuerySchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    entityType: z.string().max(50).optional(),
    actorUserId: z.string().uuid().optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    search: z.string().max(200).optional(),
  }),
});

const dayOrDatetime = z
  .string()
  .refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) || (!Number.isNaN(Date.parse(v)) && /([zZ]|[+-]\d{2}:?\d{2})$/.test(v)), {
    message: "Use a date (YYYY-MM-DD) or a date and time with a time zone",
  });

/** Activity log: actor ids are Better Auth ids (not UUIDs); dates are Danish days. */
export const auditLogQuerySchema = z.object({
  query: z
    .object({
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      entityType: z.string().trim().max(50).optional(),
      actorUserId: z.string().trim().min(1).max(100).optional(),
      from: dayOrDatetime.optional(),
      to: dayOrDatetime.optional(),
      search: z.string().max(200).optional(),
      format: z.enum(["json", "csv"]).optional(),
    })
    .refine((q) => !q.from || !q.to || q.from.slice(0, 10) <= q.to.slice(0, 10), {
      message: "The start date must be on or before the end date",
      path: ["to"],
    }),
});

// Card payments
export const createPaymentIntentSchema = z.object({
  body: z.object({
    amount: moneyField,
    isTraining: z.boolean().optional().default(false),
    deviceId: z.string().uuid().nullable().optional(),
  }),
});

export const listPaymentIntentsQuerySchema = z.object({
  query: z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
});
