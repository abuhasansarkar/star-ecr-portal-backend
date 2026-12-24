import { z } from "zod";
import { parseMoneyInputToDkk } from "../utils/pricing.js";

const id = z.object({ id: z.string().uuid("Invalid resource ID") });
const productIdParam = z.object({ productId: z.string().uuid("Invalid product ID") });
const page = z.coerce.number().int().min(1).max(100000).optional().default(1);
const limit = (max = 100, def = 50) => z.coerce.number().int().min(1).max(max).optional().default(def);

// Quantities accept Danish decimals ("2,5") like money fields.
const quantity = z.preprocess(
  (val) => {
    const parsed = parseMoneyInputToDkk(val);
    return parsed === null ? val : parsed;
  },
  z.number({ error: "Quantity must be a number (e.g. 12 or 2,5)" }).min(-1000000).max(1000000)
);
const nonNegativeQuantity = z.preprocess(
  (val) => {
    if (val === null || val === "") return null;
    const parsed = parseMoneyInputToDkk(val);
    return parsed === null ? val : parsed;
  },
  z.number().min(0).max(1000000).nullable()
);

/* --------------------------------------------------------------- Inventory */

export const listInventorySchema = z.object({
  query: z.object({
    search: z.string().trim().max(100).optional().default(""),
    filter: z.enum(["all", "tracked", "untracked", "low", "critical", "out"]).optional().default("all"),
    page,
    limit: limit(200, 50),
  }),
});

export const stockSettingsSchema = z.object({
  params: productIdParam,
  body: z
    .object({
      trackStock: z.boolean().optional(),
      lowStockThreshold: nonNegativeQuantity.optional(),
      criticalStockThreshold: nonNegativeQuantity.optional(),
      initialQuantity: nonNegativeQuantity.optional(),
    })
    .refine((b) => Object.keys(b).length > 0, "Nothing to change."),
});

export const bulkStockSettingsSchema = z.object({
  body: z
    .object({
      productIds: z.array(z.string().uuid("Invalid product ID")).min(1, "Select at least one product").max(500),
      trackStock: z.boolean().optional(),
      lowStockThreshold: nonNegativeQuantity.optional(),
      criticalStockThreshold: nonNegativeQuantity.optional(),
    })
    .refine(
      (b) => b.trackStock !== undefined || b.lowStockThreshold !== undefined || b.criticalStockThreshold !== undefined,
      "Choose what to change."
    ),
});

export const adjustStockSchema = z.object({
  params: productIdParam,
  body: z.object({
    kind: z.enum(["receive", "adjust", "count", "waste"]),
    quantity,
    reason: z.string().trim().max(200).optional(),
    // Goods received only: buy price per unit, incl. or excl. VAT, and whether it becomes the
    // product's purchase price.
    unitCost: z
      .preprocess(
        (val) => {
          if (val === null || val === "" || val === undefined) return undefined;
          const parsed = parseMoneyInputToDkk(val);
          return parsed === null ? val : parsed;
        },
        z.number({ error: "Buy price must be a number (e.g. 12,50)" }).min(0).max(9999.99, "Buy price can be at most 9999.99 DKK")
      )
      .optional(),
    costTaxInclusive: z.boolean().optional().default(false),
    updatePurchasePrice: z.boolean().optional().default(true),
  }).refine((b) => b.unitCost === undefined || b.kind === "receive", { message: "A buy price can only be given for goods received.", path: ["unitCost"] }),
});

export const listMovementsSchema = z.object({
  query: z.object({ productId: z.string().uuid().optional(), page, limit: limit(200, 50) }),
});

/* --------------------------------------------------------------- Customers */

const email = z.string().trim().toLowerCase().email("Enter a valid email address").max(200);
const phone = z
  .string()
  .trim()
  .max(30)
  .regex(/^\+?[\d\s-]{6,20}$/, "Enter a valid phone number");

const customerFields = {
  name: z.string().trim().min(1, "Name is required").max(120),
  // Left out = unchanged, empty = cleared.
  email: z.union([email, z.literal("")]).nullable().optional().transform((v) => (v === undefined ? undefined : v || null)),
  phone: z.union([phone, z.literal("")]).nullable().optional().transform((v) => (v === undefined ? undefined : v || null)),
  notes: z.string().trim().max(1000).optional(),
  marketingConsent: z.boolean().optional(),
};

export const listCustomersSchema = z.object({
  query: z.object({
    search: z.string().trim().max(100).optional().default(""),
    page,
    limit: limit(100, 50),
    includeAnonymized: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
  }),
});

export const createCustomerSchema = z.object({ body: z.object(customerFields) });

export const updateCustomerSchema = z.object({
  params: id,
  body: z
    .object({ ...customerFields, name: customerFields.name.optional() })
    .refine((b) => Object.values(b).some((v) => v !== undefined), "Nothing to change."),
});

export const customerIdSchema = z.object({ params: id });

export const changePointsSchema = z.object({
  params: id,
  body: z.object({
    kind: z.enum(["redeem", "adjust"]),
    // Redeem: optional, the reward always costs exactly the reward threshold.
    points: z.coerce.number().int().min(-1000000).max(1000000).optional(),
    reason: z.string().trim().max(200).optional(),
    /** Set by tills: the signed-in staff member's session; the server takes staffUserId from it. */
    staffSessionId: z.string().uuid().optional(),
    /** The staff member whose role needs the customerBalance right (a till's value is replaced by its session's). */
    staffUserId: z.string().uuid().optional(),
  }),
});

export const loyaltySettingsSchema = z.object({
  body: z.object({
    enabled: z.boolean().optional(),
    pointsPerDkk: z.coerce.number().min(0).max(100).optional(),
    rewardThresholdPoints: z.coerce.number().int().min(1).max(10000000).optional(),
    rewardDescription: z.string().trim().max(200).optional(),
  }),
});

/* ----------------------------------------------------------- Notifications */

export const listNotificationsSchema = z.object({
  query: z.object({
    unreadOnly: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
    limit: limit(100, 30),
  }),
});

export const notificationIdSchema = z.object({ params: id });

/* ----------------------------------------------------------------- Billing */

export const choosePlanSchema = z.object({ body: z.object({ plan: z.string().regex(/^[a-z][a-z0-9_-]{1,19}$/), interval: z.enum(["month", "year"]).optional() }) });
export const invoiceIdSchema = z.object({ params: id });
export const markInvoicePaidSchema = z.object({
  params: id,
  body: z
    .object({
      reference: z.string().trim().max(100).optional(),
      paidAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
    })
    .optional(),
});
export const adminInvoicesSchema = z.object({
  query: z.object({ status: z.enum(["open", "paid", "void", "all"]).optional().default("open") }),
});

/* --------------------------------------------------------------- Merchant settings */

export const merchantSettingsSchema = z.object({
  body: z
    .object({
      lowMarginPct: z.coerce.number().int("Use a whole percentage").min(0).max(100).optional(),
      notificationEmails: z
        .array(z.string().trim().email("Enter a valid email address").max(254))
        .max(5, "Up to 5 email addresses")
        .optional(),
      emailGroups: z
        .object({
          stock: z.boolean().optional(),
          cash: z.boolean().optional(),
          registers: z.boolean().optional(),
          billing: z.boolean().optional(),
          margin: z.boolean().optional(),
        })
        .strict()
        .optional(),
      /** Team members must set up two-factor sign-in (owner and administrators only). */
      requireTeam2fa: z.boolean().optional(),
      /** Refuse cashier PIN login on a register in another branch (otherwise only a warning). */
      blockOtherBranchLogin: z.boolean().optional(),
    })
    .strict()
    .refine((b) => Object.keys(b).length > 0, { message: "Nothing to update" }),
});
