import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import pg from "pg";
import { env } from "../config/env.js";
import { db, pool, initializeDatabase } from "../config/db.js";
import {
  user as userTable,
  branches,
  productCategories,
  taxes,
  products,
  productPriceHistory,
  posRegisters,
  posRoles,
  posStaffAccounts,
  posStaffSessions,
  paymentMethods,
  shifts,
  posTransactions,
  transactionLines,
  transactionPayments,
  saftExports,
  configAuditLogs,
  syncOutboundQueue,
} from "./schema.js";
import { eq, and, isNull } from "drizzle-orm";
import { parseStarEcrSqlDump } from "./starEcrParser.js";
import { appendJournalEvent } from "../utils/journal.js";
import { backfillSaftSignatures } from "../utils/saftBackfill.js";
import { lockMerchantCatalog } from "../services/catalogSync.js";
import { nextSequence, sequenceHolder } from "../services/productRules.js";
import { MAX_SEQUENCE } from "../utils/pricing.js";

const DEFAULT_ROLE_PERMISSIONS = {
  manager: { sale: true, refund: true, discount: true, shiftClose: true },
  cashier: { sale: true, refund: false, discount: false, shiftClose: true },
};

/**
 * star_ecr stores free-form permission blobs (often not JSON). StarPay roles are deny-by-default,
 * so translate them: keep valid JSON objects, otherwise fall back to sensible defaults by role name
 * (unknown roles get sale + shift close only).
 */
function normalizeImportedPermissions(name, blob) {
  try {
    const parsed = JSON.parse(blob);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return JSON.stringify(parsed);
  } catch {
    // fall through to defaults
  }
  const preset = DEFAULT_ROLE_PERMISSIONS[String(name).trim().toLowerCase()] || {
    sale: true,
    refund: false,
    discount: false,
    shiftClose: true,
  };
  return JSON.stringify(preset);
}

function parseArgs(argv) {
  const args = {
    file: null,
    sourceUrl: null,
    targetMerchantId: null,
    targetEmail: null,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--file" && argv[i + 1]) args.file = argv[++i];
    else if (a === "--source-url" && argv[i + 1]) args.sourceUrl = argv[++i];
    else if (a === "--target-merchant-id" && argv[i + 1]) args.targetMerchantId = argv[++i];
    else if (a === "--target-email" && argv[i + 1]) args.targetEmail = argv[++i];
    else if (a === "--dry-run") args.dryRun = true;
  }
  return args;
}

function decimalToOre(val) {
  if (val === null || val === undefined || val === "") return 0;
  const num = Number(val);
  return Number.isFinite(num) ? Math.round(num * 100) : 0;
}

function nullableDecimalToOre(val) {
  if (val === null || val === undefined || val === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? Math.round(num * 100) : null;
}

function decimalToMilli(val) {
  if (val === null || val === undefined || val === "") return 0;
  const num = Number(val);
  return Number.isFinite(num) ? Math.round(num * 1000) : 0;
}

function percentToBps(val, fallback = env.DEFAULT_VAT_RATE_BPS) {
  if (val === null || val === undefined || val === "") return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? Math.round(num * 100) : fallback;
}

function toSlug(name) {
  return (
    String(name || "category")
      .trim()
      .toLowerCase()
      .replace(/æ/g, "ae")
      .replace(/ø/g, "oe")
      .replace(/å/g, "aa")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "category"
  );
}

function toDateOrNull(val) {
  if (!val) return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
}

const STAR_ECR_TABLES = [
  "client",
  "branch",
  "category",
  "vat_rate",
  "product",
  "product_price_history",
  "device",
  "role",
  "user_account",
  "user_session",
  "payment_method",
  "shift",
  "pos_transaction",
  "transaction_line",
  "transaction_payment",
  "electronic_journal_event",
  "saft_export",
  "config_audit_log",
  "sync_outbound_queue",
];

async function loadFromSourcePostgres(sourceUrl) {
  const sourcePool = new pg.Pool({ connectionString: sourceUrl });
  const tables = {};
  try {
    for (const table of STAR_ECR_TABLES) {
      const exists = await sourcePool.query(
        "SELECT to_regclass($1) IS NOT NULL AS exists;",
        [`public.${table}`]
      );
      if (!exists.rows[0]?.exists) {
        tables[table] = [];
        continue;
      }
      const res = await sourcePool.query(`SELECT * FROM public."${table}";`);
      tables[table] = res.rows;
    }
    return tables;
  } finally {
    await sourcePool.end();
  }
}

export async function migrateStarEcrData(tables, options = {}) {
  const { dryRun = false, targetMerchantId = null, targetEmail = null } = options;

  const clients = tables.client || [];
  const legacyPasswordAlerts = [];

  const summary = {
    dryRun,
    sourceCounts: Object.fromEntries(STAR_ECR_TABLES.map((t) => [t, (tables[t] || []).length])),
    imported: {
      merchants: 0,
      branches: 0,
      categories: 0,
      taxes: 0,
      products: 0,
      priceHistory: 0,
      registers: 0,
      roles: 0,
      staffAccounts: 0,
      staffSessions: 0,
      paymentMethods: 0,
      shifts: 0,
      transactions: 0,
      transactionLines: 0,
      transactionPayments: 0,
      journalEvents: 0,
      saftExports: 0,
      auditLogs: 0,
      syncQueue: 0,
    },
    warnings: [],
  };

  for (const ua of tables.user_account || []) {
    if (ua.password_hash && !String(ua.password_hash).startsWith("scrypt:")) {
      legacyPasswordAlerts.push(
        `user_account '${ua.username}' (client_id=${ua.client_id}) uses non-scrypt hash (${String(ua.password_hash).slice(0, 7)}...); reset PIN/password in Portal before POS login.`
      );
    }
  }
  summary.warnings.push(...legacyPasswordAlerts);

  if (dryRun) {
    return summary;
  }

  await db.transaction(async (tx) => {
    const clientIdToMerchantId = new Map();

    // 1. Resolve or create merchant user(s)
    for (const c of clients) {
      let merchantId = null;

      if (targetMerchantId && clients.length === 1) {
        const [found] = await tx
          .select({ id: userTable.id })
          .from(userTable)
          .where(eq(userTable.id, targetMerchantId))
          .limit(1);
        if (!found) throw new Error(`Target merchant ID '${targetMerchantId}' not found.`);
        merchantId = found.id;
      } else if (targetEmail && clients.length === 1) {
        const [found] = await tx
          .select({ id: userTable.id })
          .from(userTable)
          .where(eq(userTable.email, targetEmail.trim().toLowerCase()))
          .limit(1);
        if (!found) throw new Error(`Target merchant email '${targetEmail}' not found.`);
        merchantId = found.id;
      } else {
        const cleanCvr = c.cvr_number ? String(c.cvr_number).replace(/\D/g, "").slice(0, 8) : null;
        if (cleanCvr && cleanCvr !== "00000000") {
          const [byCvr] = await tx
            .select({ id: userTable.id })
            .from(userTable)
            .where(eq(userTable.cvr, cleanCvr))
            .limit(1);
          if (byCvr) merchantId = byCvr.id;
        }

        if (!merchantId) {
          const fallbackEmail = `starpay-ecr-client-${c.client_id}@migrated.starpay.local`;
          const [byEmail] = await tx
            .select({ id: userTable.id })
            .from(userTable)
            .where(eq(userTable.email, fallbackEmail))
            .limit(1);

          if (byEmail) {
            merchantId = byEmail.id;
          } else {
            const newId = crypto.randomUUID();
            await tx.insert(userTable).values({
              id: newId,
              name: c.name || `Migrated Client ${c.client_id}`,
              email: fallbackEmail,
              emailVerified: false,
              cvr: cleanCvr || "00000000",
              companyName: c.name || null,
              addressStreet: c.address_street || null,
              postCode: c.address_postal || null,
              city: c.address_city || null,
              mobileNo: c.mobile_no || null,
              countryCode: c.country_code ? String(c.country_code).trim().slice(0, 2).toUpperCase() : null,
              isCryptoOnly: !cleanCvr || cleanCvr === "00000000",
              role: "merchant",
            });
            merchantId = newId;
            summary.imported.merchants++;
          }
        }
      }

      clientIdToMerchantId.set(c.client_id, merchantId);
    }

    const resolveMerchant = (clientId) => {
      const mId = clientIdToMerchantId.get(clientId);
      if (!mId) throw new Error(`Missing mapped merchant for star_ecr client_id=${clientId}`);
      return mId;
    };

    // Serialize with live catalog writers so POS sync versions stay commit-ordered.
    for (const mId of new Set(clientIdToMerchantId.values())) {
      await lockMerchantCatalog(tx, mId);
    }

    const branchMap = new Map();
    for (const b of tables.branch || []) {
      const merchantId = resolveMerchant(b.client_id);
      const name = (b.name || `Branch ${b.branch_id}`).trim();
      const [existing] = await tx
        .select({ id: branches.id })
        .from(branches)
        .where(and(eq(branches.merchantId, merchantId), eq(branches.name, name)))
        .limit(1);
      if (existing) {
        branchMap.set(b.branch_id, existing.id);
      } else {
        const [inserted] = await tx
          .insert(branches)
          .values({
            merchantId,
            name,
            addressStreet: b.address_street || null,
            addressPostal: b.address_postal || null,
            addressCity: b.address_city || null,
            phone: b.phone || null,
            timeZone: b.time_zone || env.DEFAULT_TIMEZONE,
            active: b.active ?? true,
          })
          .returning({ id: branches.id });
        branchMap.set(b.branch_id, inserted.id);
        summary.imported.branches++;
      }
    }

    const categoryMap = new Map();
    const uncategorizedByMerchant = new Map();
    for (const cat of tables.category || []) {
      const merchantId = resolveMerchant(cat.client_id);
      const name = (cat.name || `Category ${cat.category_id}`).trim();
      const slug = `${toSlug(name)}-${cat.category_id}`;
      const [existing] = await tx
        .select({ id: productCategories.id })
        .from(productCategories)
        .where(and(eq(productCategories.merchantId, merchantId), eq(productCategories.name, name)))
        .limit(1);
      if (existing) {
        categoryMap.set(cat.category_id, existing.id);
      } else {
        const [inserted] = await tx
          .insert(productCategories)
          .values({
            merchantId,
            branchId: cat.branch_id ? branchMap.get(cat.branch_id) || null : null,
            categoryCode: cat.category_code || null,
            name,
            slug,
            sequence: cat.category_id || 0,
            isActive: cat.active ?? true,
          })
          .returning({ id: productCategories.id });
        categoryMap.set(cat.category_id, inserted.id);
        summary.imported.categories++;
      }
    }

    const getOrCreateFallbackCategory = async (merchantId) => {
      if (uncategorizedByMerchant.has(merchantId)) return uncategorizedByMerchant.get(merchantId);
      const [existing] = await tx
        .select({ id: productCategories.id })
        .from(productCategories)
        .where(and(eq(productCategories.merchantId, merchantId), eq(productCategories.slug, "uncategorized")))
        .limit(1);
      if (existing) {
        uncategorizedByMerchant.set(merchantId, existing.id);
        return existing.id;
      }
      const [inserted] = await tx
        .insert(productCategories)
        .values({
          merchantId,
          name: "Uncategorized",
          slug: "uncategorized",
          sequence: 999,
          isActive: true,
        })
        .returning({ id: productCategories.id });
      uncategorizedByMerchant.set(merchantId, inserted.id);
      summary.imported.categories++;
      return inserted.id;
    };

    const taxMap = new Map();
    const taxRateBpsMap = new Map();
    for (const v of tables.vat_rate || []) {
      const merchantId = resolveMerchant(v.client_id);
      const rateBps = percentToBps(v.rate_percent);
      const name = (v.description || v.code || `VAT ${rateBps / 100}%`).trim();
      const [existing] = await tx
        .select({ id: taxes.id })
        .from(taxes)
        .where(and(eq(taxes.merchantId, merchantId), eq(taxes.name, name)))
        .limit(1);
      if (existing) {
        taxMap.set(v.vat_rate_id, existing.id);
        taxRateBpsMap.set(v.vat_rate_id, rateBps);
      } else {
        const [inserted] = await tx
          .insert(taxes)
          .values({
            merchantId,
            name,
            code: v.code || null,
            rateBps,
            validFrom: v.valid_from || null,
            validTo: v.valid_to || null,
            isDefault: Boolean(v.is_default),
            isActive: true,
          })
          .returning({ id: taxes.id });
        taxMap.set(v.vat_rate_id, inserted.id);
        taxRateBpsMap.set(v.vat_rate_id, rateBps);
        summary.imported.taxes++;
      }
    }

    // Index latest price per product_id from product_price_history
    const latestPriceByProductId = new Map();
    for (const ph of tables.product_price_history || []) {
      const prev = latestPriceByProductId.get(ph.product_id);
      if (!prev || ph.valid_to === null || (ph.price_id && ph.price_id > prev.price_id)) {
        latestPriceByProductId.set(ph.product_id, ph);
      }
    }

    const productMap = new Map();
    for (const p of tables.product || []) {
      const merchantId = resolveMerchant(p.client_id);
      const categoryId =
        (p.category_id ? categoryMap.get(p.category_id) : null) ||
        (await getOrCreateFallbackCategory(merchantId));
      const taxId = p.vat_rate_id ? taxMap.get(p.vat_rate_id) || null : null;
      const taxRateBps = p.vat_rate_id
        ? taxRateBpsMap.get(p.vat_rate_id) ?? env.DEFAULT_VAT_RATE_BPS
        : env.DEFAULT_VAT_RATE_BPS;
      const latestPrice = latestPriceByProductId.get(p.product_id);
      const salePriceOre = latestPrice
        ? decimalToOre(latestPrice.price_incl_vat ?? latestPrice.price_ex_vat)
        : 0;
      const barcode = (p.barcode || p.product_code || `MIG-${p.product_id}`).trim();

      const [existingProduct] = await tx
        .select({ id: products.id })
        .from(products)
        .where(
          and(
            eq(products.merchantId, merchantId),
            eq(products.barcode, barcode),
            isNull(products.deletedAt)
          )
        )
        .limit(1);

      if (existingProduct) {
        productMap.set(p.product_id, existingProduct.id);
      } else {
        // Keep the ECR product id as the sequence when it is valid and still free; sequence numbers
        // are unique across the merchant's products.
        const ecrSeq = Number(p.product_id);
        const sequence =
          Number.isInteger(ecrSeq) && ecrSeq >= 1 && ecrSeq <= MAX_SEQUENCE && !(await sequenceHolder(tx, merchantId, ecrSeq))
            ? ecrSeq
            : await nextSequence(tx, merchantId);
        const [inserted] = await tx
          .insert(products)
          .values({
            merchantId,
            branchId: p.branch_id ? branchMap.get(p.branch_id) || null : null,
            categoryId,
            taxId,
            productCode: p.product_code || barcode.slice(0, 30),
            barcode,
            name: (p.name || `Product ${p.product_id}`).trim(),
            unit: p.unit || "pcs",
            sequence,
            description: "",
            currency: env.DEFAULT_CURRENCY,
            salePriceOre,
            purchasePriceOre: 0,
            taxRateBps,
            isTaxInclusive: true,
            isStarred: false,
            isActive: p.active ?? true,
          })
          .returning({ id: products.id });

        productMap.set(p.product_id, inserted.id);
        summary.imported.products++;
      }
    }

    for (const ph of tables.product_price_history || []) {
      const merchantId = resolveMerchant(ph.client_id);
      const productId = productMap.get(ph.product_id);
      if (!productId) continue;
      await tx.insert(productPriceHistory).values({
        merchantId,
        productId,
        validFrom: ph.valid_from || new Date().toISOString().slice(0, 10),
        validTo: ph.valid_to || null,
        priceExVatOre: decimalToOre(ph.price_ex_vat),
        priceInclVatOre: decimalToOre(ph.price_incl_vat),
      });
      summary.imported.priceHistory++;
    }

    const deviceMap = new Map();
    for (const d of tables.device || []) {
      const merchantId = resolveMerchant(d.client_id);
      const terminalId = (d.serial_number || `ECR-${d.device_id}`).trim();
      const [existing] = await tx
        .select({ id: posRegisters.id })
        .from(posRegisters)
        .where(and(eq(posRegisters.merchantId, merchantId), eq(posRegisters.terminalId, terminalId)))
        .limit(1);
      if (existing) {
        deviceMap.set(d.device_id, existing.id);
      } else {
        const [inserted] = await tx
          .insert(posRegisters)
          .values({
            merchantId,
            branchId: d.branch_id ? branchMap.get(d.branch_id) || null : null,
            name: d.model || `Register ${terminalId}`,
            terminalId,
            serialNumber: d.serial_number || null,
            model: d.model || null,
            saftVersion: d.saft_version || env.SAFT_VERSION,
            status: d.active === false ? "offline" : "online",
          })
          .returning({ id: posRegisters.id });
        deviceMap.set(d.device_id, inserted.id);
        summary.imported.registers++;
      }
    }

    const roleMap = new Map();
    for (const r of tables.role || []) {
      const merchantId = resolveMerchant(r.client_id);
      const name = (r.name || `role_${r.role_id}`).trim();
      const [existing] = await tx
        .select({ id: posRoles.id })
        .from(posRoles)
        .where(and(eq(posRoles.merchantId, merchantId), eq(posRoles.name, name)))
        .limit(1);
      if (existing) {
        roleMap.set(r.role_id, existing.id);
      } else {
        const [inserted] = await tx
          .insert(posRoles)
          .values({
            merchantId,
            name,
            permissionsBlob: normalizeImportedPermissions(name, r.permissions_blob),
          })
          .returning({ id: posRoles.id });
        roleMap.set(r.role_id, inserted.id);
        summary.imported.roles++;
      }
    }

    const staffMap = new Map();
    for (const ua of tables.user_account || []) {
      const merchantId = resolveMerchant(ua.client_id);
      const username = (ua.username || `staff_${ua.user_id}`).trim().toLowerCase();
      const [existing] = await tx
        .select({ id: posStaffAccounts.id })
        .from(posStaffAccounts)
        .where(and(eq(posStaffAccounts.merchantId, merchantId), eq(posStaffAccounts.username, username)))
        .limit(1);
      if (existing) {
        staffMap.set(ua.user_id, existing.id);
      } else {
        const [inserted] = await tx
          .insert(posStaffAccounts)
          .values({
            merchantId,
            branchId: ua.branch_id ? branchMap.get(ua.branch_id) || null : null,
            roleId: ua.role_id ? roleMap.get(ua.role_id) || null : null,
            username,
            passwordHash: ua.password_hash,
            active: ua.active ?? true,
          })
          .returning({ id: posStaffAccounts.id });
        staffMap.set(ua.user_id, inserted.id);
        summary.imported.staffAccounts++;
      }
    }

    const sessionMap = new Map();
    for (const s of tables.user_session || []) {
      const merchantId = resolveMerchant(s.client_id);
      const staffUserId = staffMap.get(s.user_id);
      if (!staffUserId) continue;
      const [inserted] = await tx
        .insert(posStaffSessions)
        .values({
          merchantId,
          staffUserId,
          deviceId: s.device_id ? deviceMap.get(s.device_id) || null : null,
          loginTime: toDateOrNull(s.login_time) || new Date(),
          logoutTime: toDateOrNull(s.logout_time),
        })
        .returning({ id: posStaffSessions.id });
      sessionMap.set(s.session_id, inserted.id);
      summary.imported.staffSessions++;
    }

    const paymentMethodMap = new Map();
    for (const pm of tables.payment_method || []) {
      const merchantId = resolveMerchant(pm.client_id);
      const code = (pm.code || `PM${pm.payment_method_id}`).trim().toUpperCase();
      const [existing] = await tx
        .select({ id: paymentMethods.id })
        .from(paymentMethods)
        .where(and(eq(paymentMethods.merchantId, merchantId), eq(paymentMethods.code, code)))
        .limit(1);
      if (existing) {
        paymentMethodMap.set(pm.payment_method_id, existing.id);
      } else {
        const [inserted] = await tx
          .insert(paymentMethods)
          .values({
            merchantId,
            code,
            description: pm.description || code,
            isDigital: Boolean(pm.is_digital),
            isActive: true,
          })
          .returning({ id: paymentMethods.id });
        paymentMethodMap.set(pm.payment_method_id, inserted.id);
        summary.imported.paymentMethods++;
      }
    }

    const shiftMap = new Map();
    for (const sh of tables.shift || []) {
      const merchantId = resolveMerchant(sh.client_id);
      const [inserted] = await tx
        .insert(shifts)
        .values({
          merchantId,
          staffUserId: sh.user_id ? staffMap.get(sh.user_id) || null : null,
          deviceId: sh.device_id ? deviceMap.get(sh.device_id) || null : null,
          startTime: toDateOrNull(sh.start_time) || new Date(),
          endTime: toDateOrNull(sh.end_time),
          openingFloatOre: decimalToOre(sh.opening_float_amount),
          closingCashCountedOre: nullableDecimalToOre(sh.closing_cash_counted),
          cashDifferenceOre: nullableDecimalToOre(sh.cash_difference),
        })
        .returning({ id: shifts.id });
      shiftMap.set(sh.shift_id, inserted.id);
      summary.imported.shifts++;
    }

    const txMap = new Map();
    const skippedExistingTxIds = new Set();
    // Fiscal rows are append-only, so a refund's link to its original sale must be set at insert
    // time: import original sales first, then refunds.
    const sourceTxs = [...(tables.pos_transaction || [])].sort(
      (a, b) => Number(Boolean(a.original_transaction_id)) - Number(Boolean(b.original_transaction_id))
    );
    for (const t of sourceTxs) {
      const merchantId = resolveMerchant(t.client_id);
      const receiptNumber = t.receipt_number ?? t.transaction_id;
      const [existingTx] = await tx
        .select({ id: posTransactions.id })
        .from(posTransactions)
        .where(
          and(
            eq(posTransactions.merchantId, merchantId),
            eq(posTransactions.isTraining, Boolean(t.is_training)),
            eq(posTransactions.receiptNumber, receiptNumber)
          )
        )
        .limit(1);

      if (existingTx) {
        txMap.set(t.transaction_id, existingTx.id);
        skippedExistingTxIds.add(t.transaction_id);
        continue;
      }

      const [inserted] = await tx
        .insert(posTransactions)
        .values({
          merchantId,
          branchId: t.branch_id ? branchMap.get(t.branch_id) || null : null,
          deviceId: t.device_id ? deviceMap.get(t.device_id) || null : null,
          staffUserId: t.user_id ? staffMap.get(t.user_id) || null : null,
          shiftId: t.shift_id ? shiftMap.get(t.shift_id) || null : null,
          staffSessionId: t.session_id ? sessionMap.get(t.session_id) || null : null,
          receiptNumber,
          transactionDatetime: toDateOrNull(t.transaction_datetime) || new Date(),
          netAmountOre: decimalToOre(t.net_amount),
          totalVatAmountOre: decimalToOre(t.total_vat_amount),
          grossAmountOre: decimalToOre(t.gross_amount),
          status: t.status || "completed",
          originalTransactionId: t.original_transaction_id ? txMap.get(t.original_transaction_id) || null : null,
          customerReference: t.customer_id !== null && t.customer_id !== undefined ? String(t.customer_id) : null,
          isTraining: Boolean(t.is_training),
        })
        .returning({ id: posTransactions.id });

      txMap.set(t.transaction_id, inserted.id);
      summary.imported.transactions++;
    }

    for (const l of tables.transaction_line || []) {
      if (skippedExistingTxIds.has(l.transaction_id)) continue;
      const merchantId = resolveMerchant(l.client_id);
      const transactionId = txMap.get(l.transaction_id);
      if (!transactionId) continue;
      await tx.insert(transactionLines).values({
        merchantId,
        transactionId,
        sequenceNo: l.sequence_no ?? 1,
        productId: l.product_id ? productMap.get(l.product_id) || null : null,
        productCode: l.product_code || null,
        productName: l.product_name || "Item",
        quantityMilli: decimalToMilli(l.quantity),
        unitPriceExVatOre: decimalToOre(l.unit_price_ex_vat),
        lineDiscountOre: decimalToOre(l.line_discount_amount),
        lineNetOre: decimalToOre(l.line_net_amount),
        lineVatRateBps: percentToBps(l.line_vat_rate, 0),
        lineVatOre: decimalToOre(l.line_vat_amount),
        lineGrossOre: decimalToOre(l.line_gross_amount),
      });
      summary.imported.transactionLines++;
    }

    for (const tp of tables.transaction_payment || []) {
      if (skippedExistingTxIds.has(tp.transaction_id)) continue;
      const transactionId = txMap.get(tp.transaction_id);
      if (!transactionId) continue;
      await tx.insert(transactionPayments).values({
        transactionId,
        paymentMethodId: tp.payment_method_id ? paymentMethodMap.get(tp.payment_method_id) || null : null,
        amountOre: decimalToOre(tp.amount),
        currency: tp.currency || env.DEFAULT_CURRENCY,
        externalReference: tp.external_reference || null,
        isChange: Boolean(tp.is_change),
      });
      summary.imported.transactionPayments++;
    }

    const sourceEvents = [...(tables.electronic_journal_event || [])].sort(
      (a, b) =>
        (toDateOrNull(a.event_datetime)?.getTime() || 0) - (toDateOrNull(b.event_datetime)?.getTime() || 0) ||
        Number(a.event_id ?? 0) - Number(b.event_id ?? 0)
    );
    for (const ej of sourceEvents) {
      const merchantId = resolveMerchant(ej.client_id);
      await appendJournalEvent(tx, {
        merchantId,
        branchId: ej.branch_id ? branchMap.get(ej.branch_id) || null : null,
        deviceId: ej.device_id ? deviceMap.get(ej.device_id) || null : null,
        staffUserId: ej.user_id ? staffMap.get(ej.user_id) || null : null,
        staffSessionId: ej.session_id ? sessionMap.get(ej.session_id) || null : null,
        eventDatetime: toDateOrNull(ej.event_datetime) || new Date(),
        eventType: ej.event_type || "EVENT",
        transactionId: ej.transaction_id ? txMap.get(ej.transaction_id) || null : null,
        data: ej.data || null,
      });
      summary.imported.journalEvents++;
    }

    for (const se of tables.saft_export || []) {
      const merchantId = resolveMerchant(se.client_id);
      await tx.insert(saftExports).values({
        merchantId,
        branchId: se.branch_id ? branchMap.get(se.branch_id) || null : null,
        deviceId: se.device_id ? deviceMap.get(se.device_id) || null : null,
        exportType: se.export_type || "PERIODIC",
        saftVersion: se.saft_version || env.SAFT_VERSION,
        periodStart: toDateOrNull(se.period_start) || new Date(),
        periodEnd: toDateOrNull(se.period_end) || new Date(),
        generatedAt: toDateOrNull(se.generated_at) || new Date(),
        generatedByUserId: merchantId,
        fileHash: se.file_hash || null,
        filePath: se.file_path || null,
        sentToServerAt: toDateOrNull(se.sent_to_server_at),
      });
      summary.imported.saftExports++;
    }

    for (const ca of tables.config_audit_log || []) {
      const merchantId = resolveMerchant(ca.client_id);
      await tx.insert(configAuditLogs).values({
        merchantId,
        actorUserId: merchantId,
        entityType: ca.entity_type || "unknown",
        entityId: String(ca.entity_id ?? ""),
        action: ca.action || "update",
        changeDatetime: toDateOrNull(ca.change_datetime) || new Date(),
        oldValues: ca.old_values || null,
        newValues: ca.new_values || null,
      });
      summary.imported.auditLogs++;
    }

    for (const sq of tables.sync_outbound_queue || []) {
      const merchantId = resolveMerchant(sq.client_id);
      await tx.insert(syncOutboundQueue).values({
        merchantId,
        entityType: sq.entity_type || "unknown",
        entityId: String(sq.entity_id ?? ""),
        operation: sq.operation || "update",
        payload: sq.payload || "{}",
        createdAt: toDateOrNull(sq.created_at) || new Date(),
        sentAt: toDateOrNull(sq.sent_at),
        status: sq.status || "pending",
      });
      summary.imported.syncQueue++;
    }

    // Imported sales arrive without SAF-T signatures: sign each register chain in time order.
    if (summary.imported.transactions > 0) {
      const signing = await backfillSaftSignatures(tx);
      summary.imported.saftSignedTransactions = signing.signed;
    }
  });

  return summary;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file && !args.sourceUrl) {
    console.error(
      "Usage: node src/db/importStarEcr.js (--file <dump.sql> | --source-url <pg_url>) [--target-merchant-id <id> | --target-email <email>] [--dry-run]"
    );
    process.exit(1);
  }

  let tables;
  if (args.file) {
    const resolvedPath = path.resolve(process.cwd(), args.file);
    const sqlText = await fs.readFile(resolvedPath, "utf8");
    const parsed = parseStarEcrSqlDump(sqlText);
    tables = parsed.tables;
  } else {
    tables = await loadFromSourcePostgres(args.sourceUrl);
  }

  if (!args.dryRun) {
    await initializeDatabase();
  }

  const summary = await migrateStarEcrData(tables, {
    dryRun: args.dryRun,
    targetMerchantId: args.targetMerchantId,
    targetEmail: args.targetEmail,
  });

  console.log("=== STAR_ECR MIGRATION SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectRun) {
  main()
    .catch((err) => {
      console.error("star_ecr migration failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end().catch(() => {});
    });
}
