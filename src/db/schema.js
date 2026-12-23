import {
  pgTable,
  pgSequence,
  text,
  boolean,
  timestamp,
  date,
  varchar,
  serial,
  integer,
  bigint,
  uuid,
  jsonb,
  numeric,
  char,
  check,
  index,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

/**
 * Better Auth User Table
 * Contains core authentication fields plus StarPay custom company/merchant fields
 */
export const user = pgTable(
  "user",
  {
    id: text("id").primaryKey().notNull(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("emailVerified").notNull().default(false),
    image: text("image"),
    createdAt: timestamp("createdAt", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updatedAt", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    cvr: text("cvr"),
    companyName: text("companyName"),
    addressStreet: text("addressStreet"),
    addressNumber: text("addressNumber"),
    postCode: text("postCode"),
    city: text("city"),
    mobileNo: text("mobileNo"),
    countryCode: varchar("countryCode", { length: 2 }),
    isCryptoOnly: boolean("isCryptoOnly").default(false),
    role: text("role").default("merchant").notNull(),
    // Proof that the account holder controls the CVR (code sent to the Virk-registered email,
    // admin review, crypto whitelist, or "legacy" for accounts created before the check existed).
    cvrVerifiedAt: timestamp("cvrVerifiedAt", { withTimezone: true, mode: "date" }),
    cvrVerificationMethod: varchar("cvrVerificationMethod", { length: 20 }),
    // Better Auth two-factor plugin (TOTP authenticator app + backup codes).
    twoFactorEnabled: boolean("twoFactorEnabled").default(false),
    // Set on every new sign-in session (Better Auth database hook); shown on the team page.
    lastLoginAt: timestamp("lastLoginAt", { withTimezone: true, mode: "date" }),
    // Which version of the terms the merchant accepted at signup, and when.
    termsAcceptedAt: timestamp("termsAcceptedAt", { withTimezone: true, mode: "date" }),
    termsVersion: varchar("termsVersion", { length: 40 }),
  },
  (table) => [
    unique("user_email_key").on(table.email),
    // Partial unique index: enforce one account per real CVR, but allow many crypto-only (00000000) accounts
    uniqueIndex("user_cvr_unique_idx")
      .on(table.cvr)
      .where(sql`cvr IS NOT NULL AND cvr != '00000000'`),
  ]
);

/**
 * Better Auth Session Table
 */
export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey().notNull(),
    expiresAt: timestamp("expiresAt", { withTimezone: true, mode: "date" }).notNull(),
    token: text("token").notNull(),
    createdAt: timestamp("createdAt", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updatedAt", { withTimezone: true, mode: "date" }).notNull(),
    ipAddress: text("ipAddress"),
    userAgent: text("userAgent"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("session_userId_idx").on(table.userId),
    unique("session_token_key").on(table.token),
  ]
);

/**
 * Better Auth Account Table (Passwords & OAuth Providers)
 */
export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey().notNull(),
    accountId: text("accountId").notNull(),
    providerId: text("providerId").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("accessToken"),
    refreshToken: text("refreshToken"),
    idToken: text("idToken"),
    accessTokenExpiresAt: timestamp("accessTokenExpiresAt", { withTimezone: true, mode: "date" }),
    refreshTokenExpiresAt: timestamp("refreshTokenExpiresAt", { withTimezone: true, mode: "date" }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("createdAt", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updatedAt", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    index("account_userId_idx").on(table.userId),
  ]
);

/**
 * Better Auth Verification Table (Email OTPs & tokens)
 */
/**
 * Better Auth two-factor table: encrypted TOTP secret and backup codes per user.
 */
export const twoFactor = pgTable(
  "twoFactor",
  {
    id: text("id").primaryKey().notNull(),
    secret: text("secret").notNull(),
    backupCodes: text("backupCodes").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    verified: boolean("verified").default(true),
    failedVerificationCount: integer("failedVerificationCount").default(0),
    lockedUntil: timestamp("lockedUntil", { withTimezone: true, mode: "date" }),
  },
  (table) => [index("twoFactor_secret_idx").on(table.secret), index("twoFactor_userId_idx").on(table.userId)]
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey().notNull(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expiresAt", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("createdAt", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updatedAt", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    index("verification_identifier_idx").on(table.identifier),
  ]
);

/**
 * StarPay Crypto Whitelist Table
 * Pre-approved merchants permitted to register with crypto bypass (CVR 00000000)
 */
export const cryptoWhitelist = pgTable(
  "crypto_whitelist",
  {
    id: serial("id").primaryKey().notNull(),
    email: varchar("email", { length: 255 }).notNull(),
    merchantName: varchar("merchant_name", { length: 255 }),
    isActive: boolean("is_active").default(true),
    notes: text("notes"),
    // Know-your-business record for merchants approved without a Danish CVR.
    country: varchar("country", { length: 2 }), // ISO 3166-1 alpha-2
    registrationNumber: varchar("registration_number", { length: 64 }),
    approvedByUserId: text("approved_by_user_id").references(() => user.id, { onDelete: "set null" }),
    approvedAt: timestamp("approved_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    unique("crypto_whitelist_email_key").on(table.email),
  ]
);

/**
 * Branches Table (Merchant store locations, mapped from star_ecr.branch)
 */
export const branches = pgTable(
  "branches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 100 }).notNull(),
    addressStreet: varchar("address_street", { length: 200 }),
    addressPostal: varchar("address_postal", { length: 200 }),
    addressCity: varchar("address_city", { length: 200 }),
    phone: varchar("phone", { length: 20 }),
    timeZone: varchar("time_zone", { length: 50 }).default("Europe/Copenhagen").notNull(),
    active: boolean("active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("branches_merchant_name_idx").on(table.merchantId, table.name),
  ]
);

/**
 * Product Categories Table (Merchant-scoped, mapped from star_ecr.category)
 */
export const productCategories = pgTable(
  "product_categories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    categoryCode: varchar("category_code", { length: 20 }),
    name: varchar("name", { length: 120 }).notNull(),
    slug: varchar("slug", { length: 120 }).notNull(),
    icon: varchar("icon", { length: 40 }),
    sequence: integer("sequence").default(0).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("product_categories_merchant_slug_idx").on(table.merchantId, table.slug),
    uniqueIndex("product_categories_merchant_name_idx").on(table.merchantId, table.name),
    index("product_categories_merchant_seq_idx").on(table.merchantId, table.sequence),
  ]
);

/**
 * Taxes Table (Merchant-scoped VAT / tax definitions, mapped from star_ecr.vat_rate)
 */
export const taxes = pgTable(
  "taxes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 80 }).notNull(),
    code: varchar("code", { length: 32 }),
    rateBps: integer("rate_bps").notNull(),
    validFrom: date("valid_from"),
    validTo: date("valid_to"),
    isDefault: boolean("is_default").default(false).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("taxes_merchant_name_idx").on(table.merchantId, table.name),
  ]
);

/**
 * Revenue Accounts Table (Merchant-scoped Danish chart of accounts)
 */
export const revenueAccounts = pgTable(
  "revenue_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    code: varchar("code", { length: 24 }).notNull(),
    name: varchar("name", { length: 160 }).notNull(),
    isDefault: boolean("is_default").default(false).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("revenue_accounts_merchant_code_idx").on(table.merchantId, table.code),
  ]
);

/**
 * Monotonic catalog sync sequence for POS delta replication & optimistic locking
 */
export const catalogSyncSeq = pgSequence("catalog_sync_version_seq", { startWith: 1 });

/**
 * Products Table (Merchant-scoped catalog & POS Quick-Key items, aligned with star_ecr.product)
 */
export const products = pgTable(
  "products",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    categoryId: uuid("category_id")
      .notNull()
      .references(() => productCategories.id, { onDelete: "restrict" }),
    taxId: uuid("tax_id").references(() => taxes.id, { onDelete: "set null" }),
    revenueAccountId: uuid("revenue_account_id").references(() => revenueAccounts.id, {
      onDelete: "set null",
    }),
    productCode: varchar("product_code", { length: 30 }),
    barcode: varchar("barcode", { length: 64 }).notNull(),
    name: varchar("name", { length: 160 }).notNull(),
    unit: varchar("unit", { length: 20 }).default("pcs").notNull(),
    sequence: integer("sequence").default(0).notNull(),
    description: text("description").default("").notNull(),
    currency: varchar("currency", { length: 3 }).default("DKK").notNull(),
    salePriceOre: integer("sale_price_ore").notNull(),
    purchasePriceOre: integer("purchase_price_ore").default(0).notNull(),
    taxRateBps: integer("tax_rate_bps").default(2500).notNull(),
    isTaxInclusive: boolean("is_tax_inclusive").default(true).notNull(),
    isStarred: boolean("is_starred").default(false).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    // Inventory (phase 5): opt-in per product. Quantities in thousandths of a unit like sale lines.
    trackStock: boolean("track_stock").default(false).notNull(),
    stockQuantityMilli: integer("stock_quantity_milli").default(0).notNull(),
    lowStockThresholdMilli: integer("low_stock_threshold_milli"),
    // Second, lower level (red). Must be below the low-stock level (yellow) when both are set.
    criticalStockThresholdMilli: integer("critical_stock_threshold_milli"),
    // Last stock movement or stock-settings change (shown in the stock drawer).
    stockUpdatedAt: timestamp("stock_updated_at", { withTimezone: true, mode: "date" }),
    version: integer("version").default(sql`nextval('catalog_sync_version_seq')`).notNull(),
    syncedAt: timestamp("synced_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    uniqueIndex("products_merchant_barcode_active_idx")
      .on(table.merchantId, table.barcode)
      .where(sql`deleted_at IS NULL`),
    index("products_merchant_active_cat_idx").on(table.merchantId, table.isActive, table.categoryId),
    index("products_merchant_seq_idx").on(table.merchantId, table.sequence),
    // A sequence number is used once across all of a merchant's products (not deleted).
    // Migration 0020 renumbered older duplicates before creating it.
    uniqueIndex("products_merchant_unique_seq_idx")
      .on(table.merchantId, table.sequence)
      .where(sql`deleted_at IS NULL`),
    index("products_merchant_starred_idx").on(table.merchantId, table.isStarred),
    index("products_merchant_version_idx").on(table.merchantId, table.version),
  ]
);

/**
 * Product Price History Table (Audit trail of effective ex-VAT & inc-VAT prices, from star_ecr.product_price_history)
 */
export const productPriceHistory = pgTable(
  "product_price_history",
  {
    id: serial("id").primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    validFrom: date("valid_from").notNull(),
    validTo: date("valid_to"),
    priceExVatOre: integer("price_ex_vat_ore").notNull(),
    priceInclVatOre: integer("price_incl_vat_ore").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    index("product_price_history_product_idx").on(table.merchantId, table.productId),
  ]
);

/**
 * POS Registers / Devices Table (Tracks terminal hardware & sync status, aligned with star_ecr.device)
 */
export const posRegisters = pgTable(
  "pos_registers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    name: varchar("name", { length: 100 }).notNull(),
    terminalId: varchar("terminal_id", { length: 64 }).notNull(),
    // Receipt prefix for records signed on the till ("ECR1" -> "ECR1-000042"). Assigned at pairing, never changed.
    registerPrefix: varchar("register_prefix", { length: 20 }),
    serialNumber: varchar("serial_number", { length: 50 }),
    model: varchar("model", { length: 50 }),
    // Version of the Android ECR app, as reported in its heartbeat.
    appVersion: varchar("app_version", { length: 40 }),
    saftVersion: varchar("saft_version", { length: 20 }).default("1.0").notNull(),
    status: varchar("status", { length: 24 }).default("online").notNull(),
    lastSyncedVersion: integer("last_synced_version").default(0).notNull(),
    pendingQueueCount: integer("pending_queue_count").default(0).notNull(),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("pos_registers_merchant_terminal_idx").on(table.merchantId, table.terminalId),
    uniqueIndex("pos_registers_merchant_prefix_idx").on(table.merchantId, table.registerPrefix),
  ]
);

/**
 * POS Roles & Staff Accounts / Sessions (Cashier accounts per branch, aligned with star_ecr.role, user_account, user_session)
 */
export const posRoles = pgTable(
  "pos_roles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 50 }).notNull(),
    permissionsBlob: text("permissions_blob").default("{}").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("pos_roles_merchant_name_idx").on(table.merchantId, table.name),
  ]
);

export const posStaffAccounts = pgTable(
  "pos_staff_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    roleId: uuid("role_id").references(() => posRoles.id, { onDelete: "set null" }),
    username: varchar("username", { length: 50 }).notNull(),
    // Real name: the SAF-T export must list every employee with first name and surname.
    firstName: varchar("first_name", { length: 50 }),
    lastName: varchar("last_name", { length: 100 }),
    passwordHash: varchar("password_hash", { length: 200 }).notNull(),
    active: boolean("active").default(true).notNull(),
    failedLoginCount: integer("failed_login_count").default(0).notNull(),
    lockedUntil: timestamp("locked_until", { withTimezone: true, mode: "date" }),
    // Optional access limits: account end date, allowed weekdays (bit 0 = Monday … bit 6 = Sunday)
    // and a daily time window in Europe/Copenhagen ("22:00"-"02:00" crosses midnight).
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    loginDays: integer("login_days"),
    loginFrom: varchar("login_from", { length: 5 }),
    loginTo: varchar("login_to", { length: 5 }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("pos_staff_accounts_merchant_username_idx").on(table.merchantId, table.username),
  ]
);

export const posStaffSessions = pgTable(
  "pos_staff_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    staffUserId: uuid("staff_user_id")
      .notNull()
      .references(() => posStaffAccounts.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id").references(() => posRegisters.id, { onDelete: "set null" }),
    loginTime: timestamp("login_time", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    logoutTime: timestamp("logout_time", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("pos_staff_sessions_merchant_staff_idx").on(table.merchantId, table.staffUserId),
  ]
);

/**
 * Payment Methods Table (aligned with star_ecr.payment_method)
 */
export const paymentMethods = pgTable(
  "payment_methods",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    code: varchar("code", { length: 20 }).notNull(),
    description: varchar("description", { length: 50 }).notNull(),
    isDigital: boolean("is_digital").default(false).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("payment_methods_merchant_code_idx").on(table.merchantId, table.code),
  ]
);

/**
 * Cash Drawer Shifts Table (aligned with star_ecr.shift)
 */
export const shifts = pgTable(
  "shifts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    staffUserId: uuid("staff_user_id").references(() => posStaffAccounts.id, { onDelete: "set null" }),
    deviceId: uuid("device_id").references(() => posRegisters.id, { onDelete: "set null" }),
    startTime: timestamp("start_time", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    endTime: timestamp("end_time", { withTimezone: true, mode: "date" }),
    openingFloatOre: integer("opening_float_ore").default(0).notNull(),
    closingCashCountedOre: integer("closing_cash_counted_ore"),
    cashDifferenceOre: integer("cash_difference_ore"),
  },
  (table) => [
    index("shifts_merchant_start_idx").on(table.merchantId, table.startTime),
  ]
);

/**
 * POS Transactions, Lines & Payments (aligned with star_ecr.pos_transaction, transaction_line, transaction_payment)
 */
export const posTransactions = pgTable(
  "pos_transactions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // Fiscal records must outlive the account: block user deletion while sales exist.
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    deviceId: uuid("device_id").references(() => posRegisters.id, { onDelete: "set null" }),
    staffUserId: uuid("staff_user_id").references(() => posStaffAccounts.id, { onDelete: "set null" }),
    shiftId: uuid("shift_id").references(() => shifts.id, { onDelete: "set null" }),
    staffSessionId: uuid("staff_session_id").references(() => posStaffSessions.id, { onDelete: "set null" }),
    receiptNumber: integer("receipt_number").notNull(),
    transactionDatetime: timestamp("transaction_datetime", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    netAmountOre: integer("net_amount_ore").notNull(),
    totalVatAmountOre: integer("total_vat_amount_ore").notNull(),
    grossAmountOre: integer("gross_amount_ore").notNull(),
    // Danish cash rounding (nearest 50 øre) applied on all-cash sales; amount due = gross + rounding.
    roundingOre: integer("rounding_ore").default(0).notNull(),
    // Client-generated idempotency key so POS retries never record the same sale twice.
    clientTransactionId: varchar("client_transaction_id", { length: 64 }),
    checkoutFingerprint: varchar("checkout_fingerprint", { length: 64 }),
    status: varchar("status", { length: 20 }).default("completed").notNull(), // completed | partially_refunded | refunded | voided
    originalTransactionId: uuid("original_transaction_id"),
    customerReference: varchar("customer_reference", { length: 64 }),
    // Loyalty customer (phase 5). Optional; kept when the customer is anonymised (GDPR erasure).
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
    isTraining: boolean("is_training").default(false).notNull(),
    // Danish SAF-T digital signature, created when the sale is completed (never at export time).
    // One RSA-SHA512 chain per register (saftRegisterId); saftSignedData is the exact string signed:
    // previous_signature;nr;transID;transType;transDate;transTime;empID;transAmntIn;transAmntEx;registerID;companyIdent
    saftRegisterId: varchar("saft_register_id", { length: 100 }),
    saftChainSeq: integer("saft_chain_seq"),
    saftNr: varchar("saft_nr", { length: 36 }),
    saftTransType: varchar("saft_trans_type", { length: 36 }),
    saftEmpId: varchar("saft_emp_id", { length: 36 }),
    saftTransDate: varchar("saft_trans_date", { length: 10 }),
    saftTransTime: varchar("saft_trans_time", { length: 8 }),
    saftSignedData: text("saft_signed_data"),
    saftSignature: text("saft_signature"),
    saftKeyVersion: varchar("saft_key_version", { length: 50 }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    // One receipt series per merchant (SAF-T: nr is unique and sequential per CVR, training receipts
    // included). Training receipts from before the shared series may repeat a live number, hence isTraining.
    uniqueIndex("pos_transactions_merchant_receipt_idx").on(table.merchantId, table.isTraining, table.receiptNumber),
    uniqueIndex("pos_transactions_saft_chain_idx")
      .on(table.merchantId, table.saftRegisterId, table.saftChainSeq)
      .where(sql`saft_chain_seq IS NOT NULL`),
    uniqueIndex("pos_transactions_merchant_client_tx_idx")
      .on(table.merchantId, table.clientTransactionId)
      .where(sql`client_transaction_id IS NOT NULL`),
    index("pos_transactions_merchant_dt_idx").on(table.merchantId, table.transactionDatetime),
    index("pos_transactions_customer_idx").on(table.customerId),
  ]
);

export const transactionLines = pgTable(
  "transaction_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => posTransactions.id, { onDelete: "cascade" }),
    sequenceNo: integer("sequence_no").notNull(),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    productCode: varchar("product_code", { length: 30 }),
    productName: varchar("product_name", { length: 160 }).notNull(),
    quantityMilli: integer("quantity_milli").notNull(), // 1000 = 1.000 unit
    unitPriceExVatOre: integer("unit_price_ex_vat_ore").notNull(),
    lineDiscountOre: integer("line_discount_ore").default(0).notNull(),
    lineNetOre: integer("line_net_ore").notNull(),
    lineVatRateBps: integer("line_vat_rate_bps").notNull(),
    lineVatOre: integer("line_vat_ore").notNull(),
    lineGrossOre: integer("line_gross_ore").notNull(),
    // Auto-added linked product (e.g. bottle deposit): the line it belongs to.
    parentLineId: uuid("parent_line_id"),
  },
  (table) => [
    index("transaction_lines_tx_idx").on(table.transactionId),
    index("transaction_lines_product_idx").on(table.productId),
  ]
);

export const transactionPayments = pgTable(
  "transaction_payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => posTransactions.id, { onDelete: "cascade" }),
    paymentMethodId: uuid("payment_method_id").references(() => paymentMethods.id, { onDelete: "set null" }),
    amountOre: integer("amount_ore").notNull(),
    currency: varchar("currency", { length: 10 }).default("DKK").notNull(),
    externalReference: varchar("external_reference", { length: 100 }),
    isChange: boolean("is_change").default(false).notNull(),
  },
  (table) => [
    index("transaction_payments_tx_idx").on(table.transactionId),
  ]
);

/**
 * Danish SAF-T Compliance: Electronic Journal, SAF-T Exports, Config Audit & Sync Outbound Queue
 */
export const electronicJournalEvents = pgTable(
  "electronic_journal_events",
  {
    id: serial("id").primaryKey(),
    // Append-only & hash-chained (see migration trigger). References never cascade or null out.
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "restrict" }),
    deviceId: uuid("device_id").references(() => posRegisters.id, { onDelete: "restrict" }),
    staffUserId: uuid("staff_user_id").references(() => posStaffAccounts.id, { onDelete: "restrict" }),
    staffSessionId: uuid("staff_session_id").references(() => posStaffSessions.id, { onDelete: "restrict" }),
    eventDatetime: timestamp("event_datetime", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    eventType: varchar("event_type", { length: 50 }).notNull(),
    transactionId: uuid("transaction_id").references(() => posTransactions.id, { onDelete: "restrict" }),
    data: text("data"),
    chainSeq: integer("chain_seq"),
    prevHash: varchar("prev_hash", { length: 64 }),
    hash: varchar("hash", { length: 64 }),
  },
  (table) => [
    index("ej_events_merchant_dt_idx").on(table.merchantId, table.eventDatetime),
    uniqueIndex("ej_events_merchant_chain_idx")
      .on(table.merchantId, table.chainSeq)
      .where(sql`chain_seq IS NOT NULL`),
  ]
);

export const saftExports = pgTable(
  "saft_exports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    deviceId: uuid("device_id").references(() => posRegisters.id, { onDelete: "set null" }),
    exportType: varchar("export_type", { length: 20 }).default("PERIODIC").notNull(),
    saftVersion: varchar("saft_version", { length: 20 }).default("1.0").notNull(),
    periodStart: timestamp("period_start", { withTimezone: true, mode: "date" }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true, mode: "date" }).notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    generatedByUserId: text("generated_by_user_id").references(() => user.id, { onDelete: "set null" }),
    fileHash: varchar("file_hash", { length: 100 }),
    filePath: varchar("file_path", { length: 200 }),
    summaryJson: jsonb("summary_json"),
    sentToServerAt: timestamp("sent_to_server_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("saft_exports_merchant_period_idx").on(table.merchantId, table.periodStart, table.periodEnd),
  ]
);

/**
 * Certificates used for SAF-T signatures, by key version. Exported as <certificateData> (PEM X.509,
 * no private key) next to every signature. Append-only (DB trigger).
 */
export const saftCertificates = pgTable("saft_certificates", {
  keyVersion: varchar("key_version", { length: 50 }).primaryKey(),
  certificatePem: text("certificate_pem").notNull(),
  fingerprint: varchar("fingerprint", { length: 128 }).notNull(),
  isDevelopmentKey: boolean("is_development_key").default(false).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
});

/**
 * Z-reports (daily closing reports). Append-only (DB trigger), one gap-free sequence per register
 * ("scope"; the portal web terminal is scope "web"). Each report covers the receipts above the
 * previous report's watermark, read while holding the merchant receipt lock, so no receipt can be
 * missed or counted twice. Reports are hash-chained per scope and mirrored in the journal.
 */
export const zReports = pgTable(
  "z_reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "restrict" }),
    deviceId: uuid("device_id").references(() => posRegisters.id, { onDelete: "restrict" }),
    scopeKey: varchar("scope_key", { length: 64 }).notNull(),
    zNumber: integer("z_number").notNull(),
    periodStart: timestamp("period_start", { withTimezone: true, mode: "date" }),
    periodEnd: timestamp("period_end", { withTimezone: true, mode: "date" }).notNull(),
    receiptWatermark: integer("receipt_watermark").notNull(),
    trainingWatermark: integer("training_watermark").notNull(),
    fromReceiptNumber: integer("from_receipt_number"),
    toReceiptNumber: integer("to_receipt_number"),
    transactionCount: integer("transaction_count").notNull(),
    saleCount: integer("sale_count").notNull(),
    refundCount: integer("refund_count").notNull(),
    grossSalesOre: bigint("gross_sales_ore", { mode: "number" }).notNull(),
    refundsOre: bigint("refunds_ore", { mode: "number" }).notNull(),
    netOre: bigint("net_ore", { mode: "number" }).notNull(),
    vatOre: bigint("vat_ore", { mode: "number" }).notNull(),
    grossOre: bigint("gross_ore", { mode: "number" }).notNull(),
    roundingOre: bigint("rounding_ore", { mode: "number" }).notNull(),
    trainingCount: integer("training_count").notNull(),
    trainingGrossOre: bigint("training_gross_ore", { mode: "number" }).notNull(),
    vatBreakdown: text("vat_breakdown").notNull(),
    paymentBreakdown: text("payment_breakdown").notNull(),
    grandTotalSalesOre: bigint("grand_total_sales_ore", { mode: "number" }).notNull(),
    grandTotalRefundsOre: bigint("grand_total_refunds_ore", { mode: "number" }).notNull(),
    grandTotalOre: bigint("grand_total_ore", { mode: "number" }).notNull(),
    // Cash in/out covered by the report (migration 0027). Null on older reports.
    cashMovementWatermark: integer("cash_movement_watermark"),
    cashMovementCount: integer("cash_movement_count"),
    cashInOre: bigint("cash_in_ore", { mode: "number" }),
    cashOutOre: bigint("cash_out_ore", { mode: "number" }),
    prevHash: varchar("prev_hash", { length: 64 }).notNull(),
    hash: varchar("hash", { length: 64 }).notNull(),
    generatedByUserId: text("generated_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("z_reports_merchant_scope_number_idx").on(table.merchantId, table.scopeKey, table.zNumber),
    index("z_reports_merchant_created_idx").on(table.merchantId, table.createdAt),
  ]
);

/** One-time codes proving CVR ownership; only a hash of the code is stored. */
export const cvrVerifications = pgTable(
  "cvr_verifications",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    cvr: varchar("cvr", { length: 8 }).notNull(),
    sentTo: varchar("sent_to", { length: 255 }).notNull(),
    codeHash: varchar("code_hash", { length: 64 }).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [index("cvr_verifications_user_idx").on(table.userId, table.createdAt)]
);

/** Portal users who work for a merchant (owner invites them). One merchant per member account. */
export const teamMembers = pgTable(
  "team_members",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: varchar("role", { length: 20 }).notNull(), // administrator | manager | supervisor | accountant
    invitedByUserId: text("invited_by_user_id").references(() => user.id, { onDelete: "set null" }),
    disabledAt: timestamp("disabled_at", { withTimezone: true, mode: "date" }), // removed
    suspendedAt: timestamp("suspended_at", { withTimezone: true, mode: "date" }), // temporarily disabled
    accessExpiresAt: timestamp("access_expires_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("team_members_user_idx").on(table.userId),
    index("team_members_merchant_idx").on(table.merchantId),
  ]
);

export const teamInvitations = pgTable(
  "team_invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    name: varchar("name", { length: 100 }),
    role: varchar("role", { length: 20 }).notNull(),
    accessExpiresAt: timestamp("access_expires_at", { withTimezone: true, mode: "date" }),
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    invitedByUserId: text("invited_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("team_invitations_token_idx").on(table.tokenHash),
    index("team_invitations_merchant_idx").on(table.merchantId, table.createdAt),
  ]
);

/** Short-lived one-time codes shown in the portal and typed on a POS device to pair it. */
export const posPairingCodes = pgTable(
  "pos_pairing_codes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    registerName: varchar("register_name", { length: 100 }).notNull(),
    codeHash: varchar("code_hash", { length: 64 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("pos_pairing_codes_hash_idx").on(table.codeHash),
    index("pos_pairing_codes_merchant_idx").on(table.merchantId, table.createdAt),
  ]
);

/** Scoped API credentials for paired POS devices. Only a SHA-256 hash of the token is stored. */
export const posDeviceTokens = pgTable(
  "pos_device_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    registerId: uuid("register_id")
      .notNull()
      .references(() => posRegisters.id, { onDelete: "cascade" }),
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    tokenPrefix: varchar("token_prefix", { length: 16 }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" }),
    lastUsedIp: varchar("last_used_ip", { length: 64 }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    revokedByUserId: text("revoked_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("pos_device_tokens_hash_idx").on(table.tokenHash),
    index("pos_device_tokens_merchant_idx").on(table.merchantId, table.createdAt),
    index("pos_device_tokens_register_idx").on(table.registerId),
  ]
);

export const configAuditLogs = pgTable(
  "config_audit_logs",
  {
    id: serial("id").primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
    entityType: varchar("entity_type", { length: 50 }).notNull(),
    entityId: text("entity_id").notNull(),
    action: varchar("action", { length: 20 }).notNull(),
    changeDatetime: timestamp("change_datetime", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    oldValues: text("old_values"),
    newValues: text("new_values"),
  },
  (table) => [
    index("config_audit_logs_merchant_dt_idx").on(table.merchantId, table.changeDatetime),
  ]
);

export const syncOutboundQueue = pgTable(
  "sync_outbound_queue",
  {
    id: serial("id").primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    entityType: varchar("entity_type", { length: 50 }).notNull(),
    entityId: text("entity_id").notNull(),
    operation: varchar("operation", { length: 20 }).notNull(),
    payload: text("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }),
    status: varchar("status", { length: 20 }).default("pending").notNull(),
  },
  (table) => [
    index("sync_outbound_merchant_status_idx").on(table.merchantId, table.status, table.createdAt),
  ]
);

/**
 * Product Change Logs Table (Powers Undo & Audit Trail)
 */
export const productChangeLogs = pgTable(
  "product_change_logs",
  {
    id: serial("id").primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    action: varchar("action", { length: 32 }).notNull(),
    previousState: jsonb("previous_state"),
    newState: jsonb("new_state"),
    revertedAt: timestamp("reverted_at", { withTimezone: true, mode: "date" }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    index("product_change_logs_merchant_created_idx").on(table.merchantId, table.createdAt),
  ]
);

// Drizzle Schema Relations
export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  branches: many(branches),
  categories: many(productCategories),
  taxes: many(taxes),
  revenueAccounts: many(revenueAccounts),
  products: many(products),
  registers: many(posRegisters),
  transactions: many(posTransactions),
}));

export const productCategoryRelations = relations(productCategories, ({ one, many }) => ({
  merchant: one(user, {
    fields: [productCategories.merchantId],
    references: [user.id],
  }),
  branch: one(branches, {
    fields: [productCategories.branchId],
    references: [branches.id],
  }),
  products: many(products),
}));

export const productRelations = relations(products, ({ one, many }) => ({
  merchant: one(user, {
    fields: [products.merchantId],
    references: [user.id],
  }),
  branch: one(branches, {
    fields: [products.branchId],
    references: [branches.id],
  }),
  category: one(productCategories, {
    fields: [products.categoryId],
    references: [productCategories.id],
  }),
  tax: one(taxes, {
    fields: [products.taxId],
    references: [taxes.id],
  }),
  revenueAccount: one(revenueAccounts, {
    fields: [products.revenueAccountId],
    references: [revenueAccounts.id],
  }),
  priceHistory: many(productPriceHistory),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));


/**
 * Card payments (phase 3): one row per request to the payment terminal / PSP. A sale intent is
 * approved by the provider first and then attached to exactly one POS transaction; refunds of that
 * sale send money back through the same provider and are recorded as refund intents.
 */
export const paymentIntents = pgTable(
  "payment_intents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    registerId: uuid("register_id").references(() => posRegisters.id, { onDelete: "set null" }),
    kind: varchar("kind", { length: 10 }).default("sale").notNull(), // sale | refund
    provider: varchar("provider", { length: 30 }).notNull(),
    providerReference: varchar("provider_reference", { length: 100 }),
    amountOre: integer("amount_ore").notNull(),
    currency: varchar("currency", { length: 10 }).default("DKK").notNull(),
    // pending | approved | declined | canceled | failed | expired
    status: varchar("status", { length: 20 }).default("pending").notNull(),
    isTraining: boolean("is_training").default(false).notNull(),
    cardBrand: varchar("card_brand", { length: 30 }),
    maskedPan: varchar("masked_pan", { length: 30 }),
    authCode: varchar("auth_code", { length: 20 }),
    failureReason: varchar("failure_reason", { length: 200 }),
    transactionId: uuid("transaction_id").references(() => posTransactions.id, { onDelete: "restrict" }),
    paymentMethodId: uuid("payment_method_id").references(() => paymentMethods.id, { onDelete: "set null" }),
    originalIntentId: uuid("original_intent_id"),
    refundedOre: integer("refunded_ore").default(0).notNull(),
    createdByUserId: text("created_by_user_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    index("payment_intents_merchant_created_idx").on(table.merchantId, table.createdAt),
    uniqueIndex("payment_intents_sale_tx_idx")
      .on(table.transactionId)
      .where(sql`kind = 'sale' AND transaction_id IS NOT NULL`),
    index("payment_intents_original_idx").on(table.originalIntentId),
  ]
);

/* ===========================================================================
 * Phase 5: SaaS layer (inventory, notifications, customers & loyalty, billing)
 * ========================================================================= */

/**
 * Stock movements: append-only history of every change to a product's stock level. Sales and
 * refunds write here automatically (live receipts only); receipts of goods, counts, waste and
 * corrections are entered in the portal.
 */
export const stockMovements = pgTable(
  "stock_movements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    // sale | refund | receive | adjust | count | waste
    kind: varchar("kind", { length: 12 }).notNull(),
    quantityMilli: integer("quantity_milli").notNull(), // signed change
    balanceAfterMilli: integer("balance_after_milli").notNull(),
    unitCostOre: integer("unit_cost_ore"), // buy price per unit excl. VAT (goods received)
    reason: varchar("reason", { length: 200 }),
    transactionId: uuid("transaction_id").references(() => posTransactions.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    index("stock_movements_product_created_idx").on(table.productId, table.createdAt),
    index("stock_movements_merchant_created_idx").on(table.merchantId, table.createdAt),
  ]
);

/**
 * In-app notifications. `type` + `data` let the portal render the text in the user's language;
 * `dedupeKey` makes generators idempotent (one alert per stock drop, outage, shift, invoice).
 */
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    type: varchar("type", { length: 40 }).notNull(),
    severity: varchar("severity", { length: 10 }).default("info").notNull(), // info | warning | critical
    title: varchar("title", { length: 200 }).notNull(),
    body: text("body").default("").notNull(),
    link: varchar("link", { length: 200 }),
    data: jsonb("data").default({}).notNull(),
    dedupeKey: varchar("dedupe_key", { length: 160 }),
    readAt: timestamp("read_at", { withTimezone: true, mode: "date" }),
    // Set when the background job has emailed the owner about it (or decided not to).
    emailedAt: timestamp("emailed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    index("notifications_email_pending_idx").on(table.createdAt).where(sql`${table.emailedAt} IS NULL`),
    index("notifications_merchant_created_idx").on(table.merchantId, table.createdAt),
    uniqueIndex("notifications_merchant_dedupe_idx")
      .on(table.merchantId, table.dedupeKey)
      .where(sql`dedupe_key IS NOT NULL`),
  ]
);

/** Loyalty customers. Erasure (GDPR art. 17) anonymises the row so receipts keep their link. */
export const customers = pgTable(
  "customers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    customerNumber: integer("customer_number").notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    email: varchar("email", { length: 200 }),
    phone: varchar("phone", { length: 30 }),
    notes: text("notes").default("").notNull(),
    marketingConsent: boolean("marketing_consent").default(false).notNull(),
    marketingConsentAt: timestamp("marketing_consent_at", { withTimezone: true, mode: "date" }),
    pointsBalance: integer("points_balance").default(0).notNull(),
    totalSpentOre: bigint("total_spent_ore", { mode: "number" }).default(0).notNull(),
    visitCount: integer("visit_count").default(0).notNull(),
    lastVisitAt: timestamp("last_visit_at", { withTimezone: true, mode: "date" }),
    anonymizedAt: timestamp("anonymized_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("customers_merchant_number_idx").on(table.merchantId, table.customerNumber),
    uniqueIndex("customers_merchant_email_idx")
      .on(table.merchantId, sql`lower(${table.email})`)
      .where(sql`email IS NOT NULL`),
    uniqueIndex("customers_merchant_phone_idx")
      .on(table.merchantId, table.phone)
      .where(sql`phone IS NOT NULL`),
  ]
);

/** One loyalty programme per merchant. pointsPerDkkHundredths: 100 = 1 point per DKK paid. */
export const loyaltySettings = pgTable("loyalty_settings", {
  merchantId: text("merchant_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").default(false).notNull(),
  pointsPerDkkHundredths: integer("points_per_dkk_hundredths").default(100).notNull(),
  rewardThresholdPoints: integer("reward_threshold_points").default(500).notNull(),
  rewardDescription: varchar("reward_description", { length: 200 }).default("").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
});

/**
 * Per-merchant portal preferences: low-margin alert level and who gets alert emails.
 * notificationEmails null = the owner's login email; notificationTypes lists the types switched off.
 */
export const merchantSettings = pgTable("merchant_settings", {
  merchantId: text("merchant_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  lowMarginPct: integer("low_margin_pct").default(60).notNull(),
  notificationEmails: jsonb("notification_emails"),
  mutedNotificationTypes: jsonb("muted_notification_types").default(sql`'[]'::jsonb`).notNull(),
  // Team members must turn on two-factor sign-in before they can use the portal.
  requireTeam2fa: boolean("require_team_2fa").default(false).notNull(),
  // Refuse a cashier's PIN login on a register in another branch (otherwise only a warning).
  blockOtherBranchLogin: boolean("block_other_branch_login").default(false).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
});

/**
 * Connection to the merchant's bookkeeping: e-conomic or Dinero (`provider`), one at a time. `mapping`: { journalNumber
 * (e-conomic only), vat: { "2500": { accountNumber, vatCode } }, payments: { CASH: accountNumber }, roundingAccount }.
 * `agreementNumber` is the e-conomic agreement or the Dinero organization id. `grantTokenEncrypted` is e-conomic's
 * grant token or Dinero's refresh token; Dinero's short-lived access token is kept beside it. Tokens are deleted on disconnect.
 */
export const accountingConnections = pgTable("accounting_connections", {
  merchantId: text("merchant_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  provider: varchar("provider", { length: 16 }).default("economic").notNull(), // economic | dinero
  status: varchar("status", { length: 16 }).notNull(), // active | revoked | disconnected
  agreementNumber: integer("agreement_number").notNull(),
  companyName: varchar("company_name", { length: 255 }).default("").notNull(),
  companyCvr: varchar("company_cvr", { length: 32 }),
  grantTokenEncrypted: text("grant_token_encrypted"),
  accessTokenEncrypted: text("access_token_encrypted"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true, mode: "date" }),
  mapping: jsonb("mapping"),
  // { autoSend, autoSendFrom, bookingMode: "draft" | "book", inventory, inventoryFrom } (migration 0029)
  settings: jsonb("settings").default(sql`'{}'::jsonb`).notNull(),
  connectedBy: text("connected_by"),
  connectedAt: timestamp("connected_at", { withTimezone: true, mode: "date" }).default(sql`NOW()`).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).default(sql`NOW()`).notNull(),
});

/**
 * A pending "Connect": only the person who started it can finish it, within a few minutes. Dinero: `stateHash` matches
 * the OAuth answer; when the login opens several companies, the tokens and `organizations` wait here until one is chosen.
 */
export const accountingConnectRequests = pgTable("accounting_connect_requests", {
  actorUserId: text("actor_user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  merchantId: text("merchant_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  provider: varchar("provider", { length: 16 }).default("economic").notNull(),
  stateHash: varchar("state_hash", { length: 64 }),
  pendingTokensEncrypted: text("pending_tokens_encrypted"),
  organizations: jsonb("organizations"),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
});

/**
 * A voucher sent to one set of books: from a Z-report or a day of stock adjustments (`sourceType`). Only one voucher per
 * source is in force (unique indexes in migration 0029); corrections add a reversal and a new revision. See
 * services/accounting/deliveries.js.
 */
export const accountingDeliveries = pgTable(
  "accounting_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    sourceType: varchar("source_type", { length: 20 }).default("z_report").notNull(), // z_report | inventory_day
    sourceKey: varchar("source_key", { length: 64 }), // inventory_day: the local date
    zReportId: uuid("z_report_id").references(() => zReports.id, { onDelete: "restrict" }),
    provider: varchar("provider", { length: 16 }).default("economic").notNull(),
    agreementNumber: integer("agreement_number").notNull(),
    // sending | sent | retry | failed | unknown (Dinero: check by hand) | blocked (closed period: a person picks a date)
    status: varchar("status", { length: 16 }).notNull(),
    stage: varchar("stage", { length: 10 }).default("create").notNull(), // create | attach | book | verify | done
    bookingMode: varchar("booking_mode", { length: 8 }).default("draft").notNull(), // draft | book
    kind: varchar("kind", { length: 12 }).default("original").notNull(), // original | reversal | correction
    revision: integer("revision").default(0).notNull(),
    reversesDeliveryId: uuid("reverses_delivery_id"),
    supersededAt: timestamp("superseded_at", { withTimezone: true, mode: "date" }),
    correctionReason: text("correction_reason"),
    lines: jsonb("lines"),
    accountingYear: varchar("accounting_year", { length: 16 }),
    entryDate: date("entry_date"),
    originalDate: date("original_date"),
    voucherLink: text("voucher_link"),
    externalEntryIds: jsonb("external_entry_ids"),
    externalFileId: varchar("external_file_id", { length: 64 }),
    attachmentSha256: varchar("attachment_sha256", { length: 64 }),
    attachedAt: timestamp("attached_at", { withTimezone: true, mode: "date" }),
    bookedAt: timestamp("booked_at", { withTimezone: true, mode: "date" }),
    verifiedAt: timestamp("verified_at", { withTimezone: true, mode: "date" }),
    verification: jsonb("verification"),
    bookIdempotencyKey: uuid("book_idempotency_key"),
    reference: varchar("reference", { length: 40 }).notNull(),
    journalNumber: integer("journal_number"), // e-conomic only
    payload: jsonb("payload").notNull(),
    idempotencyKey: uuid("idempotency_key").notNull(),
    keyCreatedAt: timestamp("key_created_at", { withTimezone: true, mode: "date" }).default(sql`NOW()`).notNull(),
    attempts: integer("attempts").default(1).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true, mode: "date" }).default(sql`NOW()`).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "date" }),
    voucherNumber: integer("voucher_number"),
    externalId: varchar("external_id", { length: 64 }), // Dinero's guid of the draft voucher
    lastError: text("last_error"),
    sentBy: text("sent_by"),
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).default(sql`NOW()`).notNull(),
  },
  // The unique indexes (revision, voucher in force, one reversal each) use expressions; they live in migration 0029.
  (table) => [index("accounting_deliveries_merchant").on(table.merchantId, table.createdAt)]
);

/** Products added automatically with another product, same quantity (bottle deposit, packaging). */
export const productLinks = pgTable(
  "product_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    linkedProductId: uuid("linked_product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    sort: integer("sort").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("product_links_pair_idx").on(table.productId, table.linkedProductId),
    index("product_links_linked_idx").on(table.linkedProductId),
  ]
);

/** Append-only points history: earn (sale), reverse (refund), redeem (reward given), adjust. */
export const loyaltyLedger = pgTable(
  "loyalty_ledger",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    kind: varchar("kind", { length: 10 }).notNull(),
    points: integer("points").notNull(),
    balanceAfter: integer("balance_after").notNull(),
    transactionId: uuid("transaction_id").references(() => posTransactions.id, { onDelete: "set null" }),
    reason: varchar("reason", { length: 200 }),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => [
    index("loyalty_ledger_customer_created_idx").on(table.customerId, table.createdAt),
    index("loyalty_ledger_transaction_idx").on(table.transactionId),
  ]
);

/** The merchant's StarPay subscription (one row per merchant, created with a trial on first use). */
export const subscriptions = pgTable("subscriptions", {
  merchantId: text("merchant_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  plan: varchar("plan", { length: 20 }).notNull(), // starter | business | pro
  // trialing | active | past_due | canceled
  status: varchar("status", { length: 20 }).notNull(),
  provider: varchar("provider", { length: 20 }).notNull(),
  providerCustomerId: varchar("provider_customer_id", { length: 100 }),
  providerSubscriptionId: varchar("provider_subscription_id", { length: 100 }),
  trialEndsAt: timestamp("trial_ends_at", { withTimezone: true, mode: "date" }),
  currentPeriodStart: timestamp("current_period_start", { withTimezone: true, mode: "date" }),
  currentPeriodEnd: timestamp("current_period_end", { withTimezone: true, mode: "date" }),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").default(false).notNull(),
  billingInterval: varchar("billing_interval", { length: 5 }).default("month").notNull(), // month | year
  canceledAt: timestamp("canceled_at", { withTimezone: true, mode: "date" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
});

export const billingInvoiceSeq = pgSequence("billing_invoice_number_seq", { startWith: 1 });

/** StarPay's own invoices to merchants for the subscription (Danish VAT included). */
export const billingInvoices = pgTable(
  "billing_invoices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    invoiceNumber: integer("invoice_number").default(sql`nextval('billing_invoice_number_seq')`).notNull(),
    plan: varchar("plan", { length: 20 }).notNull(),
    description: varchar("description", { length: 200 }).notNull(),
    periodStart: timestamp("period_start", { withTimezone: true, mode: "date" }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true, mode: "date" }).notNull(),
    netOre: integer("net_ore").notNull(),
    vatRateBps: integer("vat_rate_bps").notNull(),
    vatOre: integer("vat_ore").notNull(),
    grossOre: integer("gross_ore").notNull(),
    currency: varchar("currency", { length: 3 }).default("DKK").notNull(),
    status: varchar("status", { length: 10 }).default("open").notNull(), // open | paid | void
    provider: varchar("provider", { length: 20 }).notNull(),
    providerReference: varchar("provider_reference", { length: 100 }),
    // Buyer details frozen at issue time (an invoice must not change when the profile does).
    buyer: jsonb("buyer").default({}).notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true, mode: "date" })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }).notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    uniqueIndex("billing_invoices_number_idx").on(table.invoiceNumber),
    index("billing_invoices_merchant_issued_idx").on(table.merchantId, table.issuedAt),
  ]
);

// ---------------------------------------------------------------------------
// SKAT fiscal records signed on the till (Topwise T1). Layout follows
// starpay-skat-backend-postgres-guide.md; the one difference is merchant_id (and actor_user_id), which
// is TEXT because Better Auth user ids are not UUIDs. All six tables are append-only (DB triggers, migration 0021).
// Sales recorded by the server itself stay in pos_transactions with their own SAF-T signature.
// ---------------------------------------------------------------------------

const skatId = () => uuid("id").defaultRandom().primaryKey();
const skatTime = (name) => timestamp(name, { withTimezone: true, mode: "date" });
const skatAmount = (name) => numeric(name, { precision: 14, scale: 4 });
const skatGrandTotal = (name) => numeric(name, { precision: 16, scale: 4 });
const skatSeq = (name) => bigint(name, { mode: "number" });

export const SKAT_EVENT_TYPES = [
  "NO_SALE_DRAWER_OPEN",
  "VOID_TRANSACTION",
  "PRICE_OVERRIDE",
  "MANUAL_DISCOUNT",
  "RECEIPT_REPRINT",
  "X_REPORT",
  "TRAINING_MODE_ON",
  "TRAINING_MODE_OFF",
  "OFFLINE_MODE_START",
  "OFFLINE_MODE_END",
  "SYSTEM_CLOCK_CHANGE",
  "REGISTER_STARTUP",
  "REGISTER_SHUTDOWN",
];

export const SKAT_AUDIT_CATEGORIES = [
  "CERTIFICATE_REGISTERED",
  "CERTIFICATE_ROTATED",
  "MERCHANT_CVR_SNAPSHOT",
  "REGISTER_INITIALIZED",
  "SOFTWARE_VERSION_UPDATE",
  "TAX_RATE_CONFIG_CHANGE",
  "SIGNATURE_CHAIN_GAP_ALERT",
];

const sqlList = (values) => sql.raw(values.map((v) => `'${v}'`).join(", "));

/** Table 1 (A): receipt header and cryptographic seal. */
export const skatTransactions = pgTable(
  "skat_transactions",
  {
    id: skatId(),
    clientTransactionId: uuid("client_transaction_id").notNull().unique("skat_transactions_client_transaction_id_key"),
    merchantId: text("merchant_id").notNull(),
    branchId: uuid("branch_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    staffUserId: uuid("staff_user_id"),
    shiftId: uuid("shift_id"),
    staffSessionId: uuid("staff_session_id"),
    customerId: uuid("customer_id"),
    customerReference: varchar("customer_reference", { length: 100 }),
    sequenceNumber: skatSeq("sequence_number").notNull(),
    receiptNumber: varchar("receipt_number", { length: 36 }).notNull(),
    zReportNumber: skatSeq("z_report_number").notNull(),
    transactionType: varchar("transaction_type", { length: 20 }).notNull(),
    isTraining: boolean("is_training").default(false).notNull(),
    ecrTransactionAt: skatTime("ecr_transaction_at").notNull(),
    syncedAt: skatTime("synced_at").default(sql`NOW()`).notNull(),
    currencyCode: char("currency_code", { length: 3 }).default("DKK").notNull(),
    totalNetAmount: skatAmount("total_net_amount").notNull(),
    totalVatAmount: skatAmount("total_vat_amount").notNull(),
    totalGrossAmount: skatAmount("total_gross_amount").notNull(),
    signature: text("signature").notNull(),
    previousSignature: text("previous_signature").notNull(),
    signatureAlgorithm: varchar("signature_algorithm", { length: 50 }).default("SHA256withRSA").notNull(),
    certificateSerialNumber: varchar("certificate_serial_number", { length: 128 }).notNull(),
    softwareVersion: varchar("software_version", { length: 50 }).notNull(),
  },
  (table) => [
    unique("uq_skat_tx_device_seq").on(table.deviceId, table.sequenceNumber),
    unique("uq_skat_tx_device_receipt").on(table.deviceId, table.receiptNumber),
    check("skat_transactions_transaction_type_check", sql`transaction_type IN ('SALE', 'RETURN', 'TRAINING', 'COPY')`),
    index("idx_skat_tx_branch_date").on(table.branchId, table.ecrTransactionAt),
    index("idx_skat_tx_device_z").on(table.deviceId, table.zReportNumber),
  ]
);

/** Table 2 (B): receipt lines with product and VAT snapshots. */
export const skatTransactionLines = pgTable(
  "skat_transaction_lines",
  {
    id: skatId(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => skatTransactions.id, { onDelete: "restrict" }),
    lineNumber: integer("line_number").notNull(),
    lineType: varchar("line_type", { length: 20 }).notNull(),
    productId: uuid("product_id"),
    productCode: varchar("product_code", { length: 64 }).notNull(),
    productName: varchar("product_name", { length: 255 }).notNull(),
    revenueAccountCode: varchar("revenue_account_code", { length: 32 }).notNull(),
    quantity: skatAmount("quantity").notNull(),
    unitPrice: skatAmount("unit_price").notNull(),
    isTaxInclusive: boolean("is_tax_inclusive").default(true).notNull(),
    taxCode: varchar("tax_code", { length: 10 }).notNull(),
    vatRate: numeric("vat_rate", { precision: 6, scale: 4 }).notNull(),
    discountAmount: skatAmount("discount_amount").default("0.0000").notNull(),
    lineNetAmount: skatAmount("line_net_amount").notNull(),
    lineVatAmount: skatAmount("line_vat_amount").notNull(),
    lineGrossAmount: skatAmount("line_gross_amount").notNull(),
  },
  (table) => [
    unique("uq_skat_line_tx_num").on(table.transactionId, table.lineNumber),
    check("skat_transaction_lines_line_type_check", sql`line_type IN ('SALE', 'RETURN', 'DISCOUNT', 'DEPOSIT')`),
    index("idx_skat_lines_tx_id").on(table.transactionId),
  ]
);

/** Table 3 (C): tenders, change and cash rounding (øreafrunding). */
export const skatTransactionPayments = pgTable(
  "skat_transaction_payments",
  {
    id: skatId(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => skatTransactions.id, { onDelete: "restrict" }),
    paymentSequence: integer("payment_sequence").default(1).notNull(),
    paymentMethodId: uuid("payment_method_id"),
    paymentMethodCode: varchar("payment_method_code", { length: 50 }).notNull(),
    paymentTypeSaftCode: varchar("payment_type_saft_code", { length: 20 }).notNull(),
    currencyCode: char("currency_code", { length: 3 }).default("DKK").notNull(),
    amount: skatAmount("amount").notNull(),
    tenderedAmount: skatAmount("tendered_amount").notNull(),
    changeAmount: skatAmount("change_amount").default("0.0000").notNull(),
    roundingAmount: skatAmount("rounding_amount").default("0.0000").notNull(),
    externalReference: varchar("external_reference", { length: 128 }),
    paymentIntentId: varchar("payment_intent_id", { length: 128 }),
  },
  (table) => [
    unique("uq_skat_pay_tx_seq").on(table.transactionId, table.paymentSequence),
    check(
      "skat_transaction_payments_payment_type_saft_code_check",
      sql`payment_type_saft_code IN ('CASH', 'CARD', 'MOBILE', 'VOUCHER', 'OTHER')`
    ),
    index("idx_skat_payments_tx_id").on(table.transactionId),
  ]
);

/** Table 4 (D): signed non-sale events and X-reports. */
export const skatElectronicJournal = pgTable(
  "skat_electronic_journal",
  {
    id: skatId(),
    clientEventId: uuid("client_event_id").notNull().unique("skat_electronic_journal_client_event_id_key"),
    merchantId: text("merchant_id").notNull(),
    branchId: uuid("branch_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    staffUserId: uuid("staff_user_id"),
    eventSequenceNumber: skatSeq("event_sequence_number").notNull(),
    eventNumberFormatted: varchar("event_number_formatted", { length: 36 }).notNull(),
    eventType: varchar("event_type", { length: 40 }).notNull(),
    ecrEventAt: skatTime("ecr_event_at").notNull(),
    syncedAt: skatTime("synced_at").default(sql`NOW()`).notNull(),
    eventPayload: jsonb("event_payload").default({}).notNull(),
    signature: text("signature").notNull(),
    previousSignature: text("previous_signature").notNull(),
    certificateSerialNumber: varchar("certificate_serial_number", { length: 128 }).notNull(),
    softwareVersion: varchar("software_version", { length: 50 }).notNull(),
  },
  (table) => [
    unique("uq_skat_ej_device_seq").on(table.deviceId, table.eventSequenceNumber),
    check("skat_electronic_journal_event_type_check", sql`event_type IN (${sqlList(SKAT_EVENT_TYPES)})`),
    index("idx_skat_ej_branch_date").on(table.branchId, table.ecrEventAt),
  ]
);

/** Table 5 (E): end-of-day closings with cumulative grand totals. */
export const skatZReports = pgTable(
  "skat_z_reports",
  {
    id: skatId(),
    clientZReportId: uuid("client_z_report_id").notNull().unique("skat_z_reports_client_z_report_id_key"),
    merchantId: text("merchant_id").notNull(),
    branchId: uuid("branch_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    staffUserId: uuid("staff_user_id"),
    zReportNumber: skatSeq("z_report_number").notNull(),
    zReportFormatted: varchar("z_report_formatted", { length: 36 }).notNull(),
    periodStartAt: skatTime("period_start_at").notNull(),
    periodEndAt: skatTime("period_end_at").notNull(),
    ecrGeneratedAt: skatTime("ecr_generated_at").notNull(),
    syncedAt: skatTime("synced_at").default(sql`NOW()`).notNull(),
    startTransactionSeq: skatSeq("start_transaction_seq"),
    endTransactionSeq: skatSeq("end_transaction_seq"),
    transactionCount: integer("transaction_count").default(0).notNull(),
    returnCount: integer("return_count").default(0).notNull(),
    voidCount: integer("void_count").default(0).notNull(),
    drawerOpenCount: integer("drawer_open_count").default(0).notNull(),
    periodNetSales: skatAmount("period_net_sales").notNull(),
    periodVatSales: skatAmount("period_vat_sales").notNull(),
    periodGrossSales: skatAmount("period_gross_sales").notNull(),
    periodGrossReturns: skatAmount("period_gross_returns").default("0.0000").notNull(),
    periodRoundingTotal: skatAmount("period_rounding_total").default("0.0000").notNull(),
    grandTotalGrossSales: skatGrandTotal("grand_total_gross_sales").notNull(),
    grandTotalGrossReturns: skatGrandTotal("grand_total_gross_returns").notNull(),
    grandTotalNetCumulative: skatGrandTotal("grand_total_net_cumulative").notNull(),
    vatBreakdown: jsonb("vat_breakdown").default([]).notNull(),
    paymentBreakdown: jsonb("payment_breakdown").default([]).notNull(),
    cashDrawerSummary: jsonb("cash_drawer_summary").default({}).notNull(),
    signature: text("signature").notNull(),
    previousSignature: text("previous_signature").notNull(),
    certificateSerialNumber: varchar("certificate_serial_number", { length: 128 }).notNull(),
    softwareVersion: varchar("software_version", { length: 50 }).notNull(),
  },
  (table) => [
    unique("uq_skat_z_device_num").on(table.deviceId, table.zReportNumber),
    index("idx_skat_z_branch_date").on(table.branchId, table.ecrGeneratedAt),
  ]
);

/** Table 6 (F): certificates, CVR snapshots, configuration changes and chain alerts. */
export const skatFiscalAuditLogs = pgTable(
  "skat_fiscal_audit_logs",
  {
    id: skatId(),
    merchantId: text("merchant_id").notNull(),
    branchId: uuid("branch_id"),
    deviceId: uuid("device_id"),
    // TEXT for the same reason as merchant_id: portal users have Better Auth ids.
    actorUserId: text("actor_user_id"),
    auditCategory: varchar("audit_category", { length: 40 }).notNull(),
    recordedAt: skatTime("recorded_at").default(sql`NOW()`).notNull(),
    certificateSerialNumber: varchar("certificate_serial_number", { length: 128 }),
    certificatePublicKeyPem: text("certificate_public_key_pem"),
    certificateValidFrom: skatTime("certificate_valid_from"),
    certificateValidTo: skatTime("certificate_valid_to"),
    merchantCvr: varchar("merchant_cvr", { length: 20 }),
    merchantCompanyName: varchar("merchant_company_name", { length: 255 }),
    branchAddressSnapshot: jsonb("branch_address_snapshot"),
    auditDetails: jsonb("audit_details").default({}).notNull(),
  },
  (table) => [
    check("skat_fiscal_audit_logs_audit_category_check", sql`audit_category IN (${sqlList(SKAT_AUDIT_CATEGORIES)})`),
    index("idx_skat_audit_merchant_date").on(table.merchantId, table.recordedAt),
  ]
);

/**
 * Cash put into or taken out of a drawer outside a sale (migration 0027). Append-only (trigger),
 * numbered without gaps per merchant under the receipt lock so Z-reports can cover them exactly.
 */
export const cashMovements = pgTable(
  "cash_movements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    movementNumber: integer("movement_number").notNull(),
    shiftId: uuid("shift_id")
      .notNull()
      .references(() => shifts.id, { onDelete: "restrict" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "restrict" }),
    deviceId: uuid("device_id").references(() => posRegisters.id, { onDelete: "restrict" }),
    staffUserId: uuid("staff_user_id").references(() => posStaffAccounts.id, { onDelete: "restrict" }),
    staffSessionId: uuid("staff_session_id"),
    actorUserId: text("actor_user_id"),
    type: varchar("type", { length: 10 }).notNull(),
    amountOre: integer("amount_ore").notNull(),
    reason: varchar("reason", { length: 200 }).notNull(),
    clientMovementId: varchar("client_movement_id", { length: 64 }),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    check("cash_movements_type_check", sql`type IN ('cash_in', 'cash_out')`),
    check("cash_movements_amount_ore_check", sql`amount_ore > 0`),
    uniqueIndex("cash_movements_merchant_number_idx").on(table.merchantId, table.movementNumber),
    uniqueIndex("cash_movements_merchant_client_idx")
      .on(table.merchantId, table.clientMovementId)
      .where(sql`client_movement_id IS NOT NULL`),
    index("cash_movements_shift_idx").on(table.shiftId),
  ]
);

/** Diagnostic logs sent by tills, for support (migration 0027). Not fiscal; kept 30 days. */
export const deviceLogs = pgTable(
  "device_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    merchantId: text("merchant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    registerId: uuid("register_id")
      .notNull()
      .references(() => posRegisters.id, { onDelete: "cascade" }),
    deviceTokenId: uuid("device_token_id").references(() => posDeviceTokens.id, { onDelete: "set null" }),
    clientLogId: varchar("client_log_id", { length: 64 }),
    level: varchar("level", { length: 8 }).notNull(),
    tag: varchar("tag", { length: 60 }),
    message: varchar("message", { length: 2000 }).notNull(),
    context: jsonb("context"),
    appVersion: varchar("app_version", { length: 50 }),
    loggedAt: timestamp("logged_at", { withTimezone: true, mode: "date" }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    check("device_logs_level_check", sql`level IN ('debug', 'info', 'warn', 'error')`),
    uniqueIndex("device_logs_register_client_idx").on(table.registerId, table.clientLogId).where(sql`client_log_id IS NOT NULL`),
    index("device_logs_register_logged_idx").on(table.registerId, table.loggedAt),
    index("device_logs_received_idx").on(table.receivedAt),
  ]
);
