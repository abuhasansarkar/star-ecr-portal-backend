import { z } from "zod";
import { parseMoneyInputToDkk, MAX_BARCODE_LENGTH, MAX_PRICE_DKK, MAX_SEQUENCE, MAX_UNIT_LENGTH } from "../utils/pricing.js";

const moneyField = z.preprocess(
  (val) => {
    const parsed = parseMoneyInputToDkk(val);
    return parsed === null ? val : parsed;
  },
  z
    .number({ error: "Price must be a valid number (e.g. 10.00 or 10,00)" })
    .min(0, "Price cannot be negative")
    .max(MAX_PRICE_DKK, "Price can be at most 9999.99 DKK (7 characters, e.g. 1234.00)")
);

const taxRateField = z.preprocess(
  (val) => {
    const parsed = parseMoneyInputToDkk(val);
    return parsed === null ? val : parsed;
  },
  z
    .number({ error: "Tax rate must be a valid percentage" })
    .min(0, "Tax rate cannot be negative")
    .max(100, "Tax rate cannot exceed 100%")
);

const queryBool = z.preprocess((val) => {
  if (val === "true" || val === true) return true;
  if (val === "false" || val === false) return false;
  return val;
}, z.boolean());

const uuidParam = z.object({
  id: z.string().uuid("Invalid resource ID"),
});

export const listProductsQuerySchema = z.object({
  query: z.object({
    q: z.string().trim().max(120).optional(),
    branchId: z.string().uuid("Invalid branchId").optional(),
    categoryId: z.string().uuid("Invalid categoryId").optional(),
    starredOnly: queryBool.optional(),
    lowMarginOnly: queryBool.optional(),
    maxMargin: z.coerce.number().min(0).max(100).optional(),
    includeInactive: queryBool.optional(),
    // all | active | paused. Overrides includeInactive when given.
    status: z.enum(["all", "active", "paused"]).optional(),
    sortBy: z
      .enum(["sequence", "name", "barcode", "salePrice", "purchasePrice", "updatedAt"])
      .default("sequence"),
    sortDir: z.enum(["asc", "desc"]).default("asc"),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
});

export const barcodeLookupSchema = z.object({
  params: z.object({
    code: z.string().min(1, "Scan or enter a barcode").max(80, "Barcode is too long"),
  }),
  query: z.object({
    // Portal look-ups may also find paused products; tills never sell them.
    includeInactive: queryBool.optional(),
  }),
});

export const productIdParamSchema = z.object({
  params: uuidParam,
});

export const createProductSchema = z.object({
  body: z.object({
    branchId: z.string().uuid("Invalid branchId").nullable().optional(),
    productCode: z.string().trim().max(30).nullable().optional(),
    barcode: z.string().trim().min(1, "Barcode is required").max(MAX_BARCODE_LENGTH, `Barcode can have at most ${MAX_BARCODE_LENGTH} characters`),
    name: z.string().trim().min(1, "Product name is required").max(160),
    unit: z.string().trim().min(1).max(MAX_UNIT_LENGTH, `Unit can be at most ${MAX_UNIT_LENGTH} characters`).optional().default("pcs"),
    sequence: z.coerce.number().int().min(0).max(MAX_SEQUENCE, "Sequence can have at most 4 digits (0-9999)").optional(),
    description: z.string().trim().max(1000).optional().default(""),
    salePrice: moneyField,
    purchasePrice: moneyField,
    categoryId: z.string().uuid("Valid categoryId is required"),
    taxId: z.string().uuid("Invalid taxId").nullable().optional(),
    taxRate: taxRateField.optional(),
    revenueAccountId: z.string().uuid("Invalid revenueAccountId").nullable().optional(),
    isTaxInclusive: z.boolean().optional().default(true),
    isStarred: z.boolean().optional().default(false),
    isActive: z.boolean().optional().default(true),
  }),
});

export const updateProductSchema = z.object({
  params: uuidParam,
  body: z
    .object({
      branchId: z.string().uuid("Invalid branchId").nullable().optional(),
      productCode: z.string().trim().max(30).nullable().optional(),
      barcode: z.string().trim().min(1).max(MAX_BARCODE_LENGTH, `Barcode can have at most ${MAX_BARCODE_LENGTH} characters`).optional(),
      name: z.string().trim().min(1).max(160).optional(),
      unit: z.string().trim().min(1).max(MAX_UNIT_LENGTH, `Unit can be at most ${MAX_UNIT_LENGTH} characters`).optional(),
      sequence: z.coerce.number().int().min(0).max(MAX_SEQUENCE, "Sequence can have at most 4 digits (0-9999)").optional(),
      description: z.string().trim().max(1000).optional(),
      salePrice: moneyField.optional(),
      purchasePrice: moneyField.optional(),
      categoryId: z.string().uuid("Invalid categoryId").optional(),
      taxId: z.string().uuid("Invalid taxId").nullable().optional(),
      taxRate: taxRateField.optional(),
      revenueAccountId: z.string().uuid("Invalid revenueAccountId").nullable().optional(),
      isTaxInclusive: z.boolean().optional(),
      isStarred: z.boolean().optional(),
      isActive: z.boolean().optional(),
      version: z.coerce.number().int().min(1).optional(),
    })
    .refine(
      (data) => Object.keys(data).some((k) => k !== "version" && data[k] !== undefined),
      "At least one updatable product field is required"
    ),
});

export const bulkUpdateProductsSchema = z.object({
  body: z.object({
    productIds: z.array(z.string().uuid()).min(1, "Select at least one product").max(200),
    operation: z.discriminatedUnion("type", [
      z.object({
        type: z.literal("sale_price_percent"),
        percent: z.number().min(-99).max(1000),
      }),
      z.object({
        type: z.literal("sale_price_fixed"),
        salePrice: moneyField,
      }),
      z.object({
        type: z.literal("purchase_price_percent"),
        percent: z.number().min(-99).max(1000),
      }),
      z.object({
        type: z.literal("category"),
        categoryId: z.string().uuid(),
      }),
      z.object({
        type: z.literal("tax"),
        taxId: z.string().uuid().nullable().optional(),
        taxRate: taxRateField.optional(),
      }),
      z.object({
        type: z.literal("revenue_account"),
        revenueAccountId: z.string().uuid().nullable(),
      }),
      z.object({
        type: z.literal("is_tax_inclusive"),
        isTaxInclusive: z.boolean(),
      }),
      z.object({
        type: z.literal("is_starred"),
        isStarred: z.boolean(),
      }),
      z.object({
        type: z.literal("is_active"),
        isActive: z.boolean(),
      }),
    ]),
  }),
});

export const productLinksSchema = z.object({
  params: uuidParam,
  body: z.object({
    linkedProductIds: z.array(z.string().uuid("Invalid product ID")).max(5, "At most 5 linked products"),
  }),
});

export const syncDeltaQuerySchema = z.object({
  query: z.object({
    sinceVersion: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(500).default(200),
  }),
});

export const createCategorySchema = z.object({
  body: z.object({
    branchId: z.string().uuid("Invalid branchId").nullable().optional(),
    categoryCode: z.string().trim().max(20).nullable().optional(),
    name: z.string().trim().min(1, "Category name is required").max(120),
    icon: z.string().trim().max(40).optional(),
    sequence: z.coerce.number().int().min(0).optional().default(0),
    isActive: z.boolean().optional().default(true),
  }),
});

export const listCategoriesQuerySchema = z.object({
  query: z.object({
    includeProducts: queryBool.optional().default(false),
    includeInactive: queryBool.optional().default(false),
  }),
});

const categoryProductItemSchema = z.object({
  branchId: z.string().uuid("Invalid branchId").nullable().optional(),
  productCode: z.string().trim().max(30).nullable().optional(),
  barcode: z.string().trim().min(1, "Barcode is required").max(MAX_BARCODE_LENGTH, `Barcode can have at most ${MAX_BARCODE_LENGTH} characters`),
  name: z.string().trim().min(1, "Product name is required").max(160),
  unit: z.string().trim().min(1).max(8, "Unit can have at most 8 characters").optional().default("pcs"),
  sequence: z.coerce.number().int().min(0).max(9999, "Sequence can be at most 9999").optional(),
  description: z.string().trim().max(1000).optional().default(""),
  salePrice: moneyField,
  purchasePrice: moneyField,
  taxId: z.string().uuid("Invalid taxId").nullable().optional(),
  taxRate: taxRateField.optional(),
  revenueAccountId: z.string().uuid("Invalid revenueAccountId").nullable().optional(),
  isTaxInclusive: z.boolean().optional().default(true),
  isStarred: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
});

export const batchCreateCategoryProductsSchema = z.object({
  params: uuidParam,
  body: z.union([
    z.object({
      products: z.array(categoryProductItemSchema).min(1, "Provide at least one product").max(100),
    }),
    categoryProductItemSchema,
  ]),
});

export const listCategoryProductsSchema = z.object({
  params: uuidParam,
  query: z.object({
    includeInactive: queryBool.optional().default(false),
  }),
});

export const updateCategorySchema = z.object({
  params: uuidParam,
  body: z
    .object({
      branchId: z.string().uuid("Invalid branchId").nullable().optional(),
      categoryCode: z.string().trim().max(20).nullable().optional(),
      name: z.string().trim().min(1).max(120).optional(),
      icon: z.string().trim().max(40).nullable().optional(),
      sequence: z.coerce.number().int().min(0).optional(),
      isActive: z.boolean().optional(),
    })
    .refine((d) => Object.keys(d).length > 0, "At least one category field is required"),
});

const optionalDateStr = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
  .nullable()
  .optional();

export const createTaxSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1, "Tax name is required").max(80),
    code: z.string().trim().max(32).optional(),
    rate: taxRateField,
    validFrom: optionalDateStr,
    validTo: optionalDateStr,
    isDefault: z.boolean().optional().default(false),
    isActive: z.boolean().optional().default(true),
  }),
});

/**
 * VAT rates and revenue accounts are create-only: after creation only `isDefault` and `isActive`
 * can change, because name, code and rate appear on past receipts and in SAF-T.
 */
const defaultActiveBody = (label, locked) =>
  z
    .object({ isDefault: z.boolean().optional(), isActive: z.boolean().optional() })
    .passthrough()
    .superRefine((d, ctx) => {
      const sent = locked.filter((k) => d[k] !== undefined);
      if (sent.length) {
        ctx.addIssue({
          code: "custom",
          path: [sent[0]],
          message: `${sent.join(", ")} cannot be changed after the ${label} is created. Create a new ${label} and deactivate this one.`,
        });
      } else if (d.isDefault === undefined && d.isActive === undefined) {
        ctx.addIssue({ code: "custom", message: "Send isDefault or isActive." });
      }
    })
    .transform(({ isDefault, isActive }) => ({
      ...(isDefault !== undefined ? { isDefault } : {}),
      ...(isActive !== undefined ? { isActive } : {}),
    }));

export const updateTaxSchema = z.object({
  params: uuidParam,
  body: defaultActiveBody("VAT rate", ["name", "code", "rate", "validFrom", "validTo"]),
});

export const createRevenueAccountSchema = z.object({
  body: z.object({
    code: z.string().trim().min(1, "Account code is required").max(24),
    name: z.string().trim().min(1, "Account name is required").max(160),
    isDefault: z.boolean().optional().default(false),
    isActive: z.boolean().optional().default(true),
  }),
});

export const updateRevenueAccountSchema = z.object({
  params: uuidParam,
  body: defaultActiveBody("revenue account", ["code", "name"]),
});

export const registerHeartbeatSchema = z.object({
  body: z.object({
    branchId: z.string().uuid("Invalid branchId").nullable().optional(),
    terminalId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(100).optional(),
    serialNumber: z.string().trim().max(50).nullable().optional(),
    model: z.string().trim().max(50).nullable().optional(),
    appVersion: z.string().trim().max(40).nullable().optional(),
    saftVersion: z.string().trim().max(20).optional().default("1.0"),
    status: z.enum(["online", "offline", "syncing"]).optional().default("online"),
    lastSyncedVersion: z.coerce.number().int().min(0).default(0),
    pendingQueueCount: z.coerce.number().int().min(0).default(0),
  }),
});

const optionalUuidFromForm = z.preprocess(
  (val) => (val === "" || val === null ? undefined : val),
  z.string().uuid("Invalid defaultCategoryId").optional()
);

export const importTemplateQuerySchema = z.object({
  query: z.object({
    format: z.enum(["csv", "xlsx"]).optional().default("xlsx"),
  }),
});

export const importProductsBodySchema = z.object({
  body: z.object({
    dryRun: queryBool.optional().default(true),
    duplicateMode: z.enum(["skip", "upsert", "fail"]).optional().default("skip"),
    errorMode: z.enum(["skip_invalid", "all_or_nothing"]).optional().default("all_or_nothing"),
    autoCreateCategories: queryBool.optional().default(true),
    defaultCategoryId: optionalUuidFromForm,
  }),
});

const optionalUuidListParam = z.preprocess((val) => {
  if (val === undefined || val === null || val === "") return undefined;
  if (Array.isArray(val)) {
    return val
      .flatMap((v) => String(v).split(","))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return String(val)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}, z.array(z.string().uuid("Invalid product ID in ids")).max(2000).optional());

export const exportProductsQuerySchema = z.object({
  query: z.object({
    format: z.enum(["csv", "xlsx"]).optional().default("xlsx"),
    delimiter: z.enum(["comma", "semicolon"]).optional().default("comma"),
    scope: z.enum(["filtered", "all", "selected"]).optional().default("filtered"),
    ids: optionalUuidListParam,
    q: z.string().trim().max(120).optional(),
    branchId: z.string().uuid("Invalid branchId").optional(),
    categoryId: z.string().uuid("Invalid categoryId").optional(),
    starredOnly: queryBool.optional(),
    lowMarginOnly: queryBool.optional(),
    maxMargin: z.coerce.number().min(0).max(100).optional(),
    includeInactive: queryBool.optional(),
    // all | active | paused. Overrides includeInactive when given.
    status: z.enum(["all", "active", "paused"]).optional(),
    sortBy: z
      .enum(["sequence", "name", "barcode", "salePrice", "purchasePrice", "updatedAt"])
      .default("sequence"),
    sortDir: z.enum(["asc", "desc"]).default("asc"),
  }),
});
