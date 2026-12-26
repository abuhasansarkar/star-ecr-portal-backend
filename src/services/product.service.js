import { db } from "../config/db.js";
import {
  products,
  productCategories,
  taxes,
  revenueAccounts,
  branches,
  productPriceHistory,
  productChangeLogs,
  productLinks,
  syncOutboundQueue,
  user,
} from "../db/schema.js";
import { recordConfigAudit } from "../utils/audit.js";
import { eq, and, or, ilike, isNull, gt, inArray, asc, desc, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { env } from "../config/env.js";
import {
  QUICK_KEY_LIMIT,
  LOW_MARGIN_THRESHOLD_PCT,
  MAX_PRICE_ORE,
  MAX_SEQUENCE,
  MAX_UNIT_LENGTH,
  MAX_BARCODE_LENGTH,
  dkkToOre,
  oreToDkk,
  taxRateToBps,
  bpsToTaxRate,
  calculateProductMetrics,
  serializeProduct,
  parseMoneyInputToDkk,
} from "../utils/pricing.js";
import { ensureDefaultCatalogMeta } from "./catalogMeta.service.js";
import {
  assertNeverSold,
  assertSequenceFree,
  assertTaxChangeAllowed,
  assertUndoKeepsRules,
  nextSequence,
} from "./productRules.js";
import { getLowMarginPct } from "./settings.service.js";
import { localDateString } from "../utils/localDate.js";
import {
  lockMerchantCatalog,
  recordPriceHistorySnapshot,
  recordProductAuditAndSync,
} from "./catalogSync.js";
import {
  parseProductImportFile,
  parseSpreadsheetBoolean,
  parseSpreadsheetMoney,
  buildProductExportFile,
} from "../utils/spreadsheet.js";

function mapJoinedProduct(row) {
  return serializeProduct({
    ...row.product,
    category: row.category?.id
      ? {
          id: row.category.id,
          name: row.category.name,
          slug: row.category.slug,
          icon: row.category.icon,
        }
      : null,
    tax: row.tax?.id
      ? {
          id: row.tax.id,
          name: row.tax.name,
          code: row.tax.code,
          rate: bpsToTaxRate(row.tax.rateBps),
        }
      : null,
    revenueAccount: row.revenueAccount?.id
      ? {
          id: row.revenueAccount.id,
          code: row.revenueAccount.code,
          name: row.revenueAccount.name,
        }
      : null,
  });
}

async function fetchJoinedProduct(executor, merchantId, productId, includeDeleted = false) {
  const conditions = [eq(products.id, productId), eq(products.merchantId, merchantId)];
  if (!includeDeleted) conditions.push(isNull(products.deletedAt));

  const rows = await executor
    .select({
      product: products,
      category: productCategories,
      tax: taxes,
      revenueAccount: revenueAccounts,
    })
    .from(products)
    .leftJoin(productCategories, eq(products.categoryId, productCategories.id))
    .leftJoin(taxes, eq(products.taxId, taxes.id))
    .leftJoin(revenueAccounts, eq(products.revenueAccountId, revenueAccounts.id))
    .where(and(...conditions))
    .limit(1);

  return rows[0] ? mapJoinedProduct(rows[0]) : null;
}

async function assertBranchOwned(executor, merchantId, branchId) {
  if (!branchId) return;
  const [branchRow] = await executor
    .select({ id: branches.id })
    .from(branches)
    .where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId)))
    .limit(1);
  if (!branchRow) {
    throw new ApiError(404, "Selected branch does not exist for this merchant.");
  }
}

async function assertCategoryOwned(executor, merchantId, categoryId) {
  const [cat] = await executor
    .select({ id: productCategories.id })
    .from(productCategories)
    .where(and(eq(productCategories.id, categoryId), eq(productCategories.merchantId, merchantId)))
    .limit(1);
  if (!cat) {
    throw new ApiError(404, "Selected category does not exist for this merchant.");
  }
}

/** A VAT rate can have a first and last day; outside them it cannot be put on a product. */
function isTaxValidToday(tax, today = localDateString()) {
  return (!tax.validFrom || tax.validFrom <= today) && (!tax.validTo || tax.validTo >= today);
}

async function resolveTaxInput(
  executor,
  merchantId,
  { taxId, taxRate, currentTaxId = null },
  fallbackRateBps = env.DEFAULT_VAT_RATE_BPS
) {
  if (taxId) {
    const [taxRow] = await executor
      .select()
      .from(taxes)
      .where(and(eq(taxes.id, taxId), eq(taxes.merchantId, merchantId)))
      .limit(1);
    if (!taxRow) {
      throw new ApiError(404, "Selected tax record does not exist for this merchant.");
    }
    // Inactive rates stay on the products that already use them but cannot be picked again.
    if (!taxRow.isActive && taxRow.id !== currentTaxId) {
      throw new ApiError(409, `The VAT rate "${taxRow.name}" is inactive. Activate it or choose another rate.`);
    }
    if (!isTaxValidToday(taxRow) && taxRow.id !== currentTaxId) {
      throw new ApiError(409, `The VAT rate "${taxRow.name}" is not valid today. Check its start and end date or choose another rate.`);
    }
    return {
      taxId: taxRow.id,
      taxRateBps: taxRate !== undefined ? taxRateToBps(taxRate) : taxRow.rateBps,
    };
  }
  if (taxRate !== undefined) {
    return { taxId: null, taxRateBps: taxRateToBps(taxRate) };
  }
  return { taxId: null, taxRateBps: fallbackRateBps };
}

async function assertRevenueAccountOwned(executor, merchantId, revenueAccountId, currentAccountId = null) {
  if (!revenueAccountId) return;
  const [acct] = await executor
    .select({ id: revenueAccounts.id, name: revenueAccounts.name, isActive: revenueAccounts.isActive })
    .from(revenueAccounts)
    .where(and(eq(revenueAccounts.id, revenueAccountId), eq(revenueAccounts.merchantId, merchantId)))
    .limit(1);
  if (!acct) {
    throw new ApiError(404, "Selected revenue account does not exist for this merchant.");
  }
  if (!acct.isActive && acct.id !== currentAccountId) {
    throw new ApiError(409, `The revenue account "${acct.name}" is inactive. Activate it or choose another account.`);
  }
}

function getSortColumn(sortBy) {
  switch (sortBy) {
    case "name":
      return products.name;
    case "barcode":
      return products.barcode;
    case "salePrice":
      return products.salePriceOre;
    case "purchasePrice":
      return products.purchasePriceOre;
    case "updatedAt":
      return products.updatedAt;
    case "sequence":
    default:
      return products.sequence;
  }
}

function escapeLikePattern(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function buildProductWhereExpr(merchantId, filters) {
  const {
    q,
    branchId,
    categoryId,
    starredOnly,
    lowMarginOnly,
    maxMargin = LOW_MARGIN_THRESHOLD_PCT,
    includeInactive,
    status,
  } = filters;

  const conditions = [eq(products.merchantId, merchantId), isNull(products.deletedAt)];

  // Products are never deleted, only paused (isActive = false), so the list can show them.
  if (status === "paused") {
    conditions.push(eq(products.isActive, false));
  } else if (status === "active" || (status === undefined && !includeInactive)) {
    conditions.push(eq(products.isActive, true));
  }
  if (branchId) {
    conditions.push(eq(products.branchId, branchId));
  }
  if (categoryId) {
    conditions.push(eq(products.categoryId, categoryId));
  }
  if (starredOnly) {
    conditions.push(eq(products.isStarred, true));
  }
  if (q) {
    const pattern = `%${escapeLikePattern(q)}%`;
    conditions.push(
      or(
        ilike(products.name, pattern),
        ilike(products.description, pattern),
        ilike(products.barcode, pattern),
        ilike(products.productCode, pattern)
      )
    );
  }
  if (lowMarginOnly) {
    conditions.push(sql`
      (CASE
        WHEN ${products.isTaxInclusive} THEN
          CASE WHEN ${products.salePriceOre} <= 0 THEN 0
          ELSE (
            (${products.salePriceOre} / (1.0 + ${products.taxRateBps} / 10000.0)) - ${products.purchasePriceOre}
          ) / (${products.salePriceOre} / (1.0 + ${products.taxRateBps} / 10000.0)) * 100.0
          END
        ELSE
          CASE WHEN ${products.salePriceOre} <= 0 THEN 0
          ELSE (${products.salePriceOre} - ${products.purchasePriceOre})::float / ${products.salePriceOre} * 100.0
          END
      END) < ${maxMargin}
    `);
  }

  return and(...conditions);
}

/** The merchant's own low-margin level replaces the built-in default on serialized products. */
function applyMarginThreshold(items, pct) {
  for (const item of items) item.isLowMargin = item.grossMarginPct < pct;
  return items;
}

/**
 * Adds `links` (products sold automatically with each product, same quantity) to serialized
 * products. Tills use it to add e.g. the bottle deposit; the portal shows it in the editor.
 */
async function attachLinks(executor, merchantId, items) {
  if (!items.length) return items;
  const ids = items.map((i) => i.id);
  const rows = await executor
    .select({
      productId: productLinks.productId,
      id: products.id,
      name: products.name,
      barcode: products.barcode,
      salePriceOre: products.salePriceOre,
      isActive: products.isActive,
      deletedAt: products.deletedAt,
    })
    .from(productLinks)
    .innerJoin(products, eq(products.id, productLinks.linkedProductId))
    .where(and(eq(productLinks.merchantId, merchantId), inArray(productLinks.productId, ids)))
    .orderBy(asc(productLinks.sort), asc(products.name));
  const byProduct = new Map();
  for (const r of rows) {
    if (r.deletedAt) continue;
    if (!byProduct.has(r.productId)) byProduct.set(r.productId, []);
    byProduct.get(r.productId).push({ id: r.id, name: r.name, barcode: r.barcode, salePrice: oreToDkk(r.salePriceOre), isActive: r.isActive });
  }
  for (const item of items) item.links = byProduct.get(item.id) ?? [];
  return items;
}

export const MAX_PRODUCT_LINKS = 5;

/**
 * Replaces the products sold automatically with `productId` (same quantity, own receipt line).
 * One level only: a product that is itself auto-added cannot have links, and a product with
 * links cannot be auto-added, so a sale can never loop.
 */
export async function setProductLinks(merchantId, productId, linkedProductIds, actorUserId) {
  const wanted = [...new Set(linkedProductIds)];
  if (wanted.length > MAX_PRODUCT_LINKS) throw new ApiError(400, `A product can have at most ${MAX_PRODUCT_LINKS} linked products.`);
  if (wanted.includes(productId)) throw new ApiError(400, "A product cannot be linked to itself.");
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    const [existing] = await tx
      .select()
      .from(products)
      .where(and(eq(products.id, productId), eq(products.merchantId, merchantId), isNull(products.deletedAt)))
      .limit(1);
    if (!existing) throw new ApiError(404, "Product not found.");

    if (wanted.length) {
      const found = await tx
        .select({ id: products.id, name: products.name })
        .from(products)
        .where(and(eq(products.merchantId, merchantId), inArray(products.id, wanted), isNull(products.deletedAt)));
      if (found.length !== wanted.length) throw new ApiError(400, "One or more linked products do not exist.");
      const [isChild] = await tx
        .select({ id: productLinks.id })
        .from(productLinks)
        .where(and(eq(productLinks.merchantId, merchantId), eq(productLinks.linkedProductId, productId)))
        .limit(1);
      if (isChild) {
        throw new ApiError(409, `"${existing.name}" is itself added automatically with another product, so it cannot have linked products.`);
      }
      const parents = await tx
        .select({ productId: productLinks.productId })
        .from(productLinks)
        .where(and(eq(productLinks.merchantId, merchantId), inArray(productLinks.productId, wanted)))
        .limit(1);
      if (parents.length) {
        const name = found.find((f) => f.id === parents[0].productId)?.name ?? "";
        throw new ApiError(409, `"${name}" has linked products of its own, so it cannot be added automatically.`);
      }
    }

    const before = await tx
      .select({ linkedProductId: productLinks.linkedProductId })
      .from(productLinks)
      .where(and(eq(productLinks.merchantId, merchantId), eq(productLinks.productId, productId)))
      .orderBy(asc(productLinks.sort));
    await tx.delete(productLinks).where(and(eq(productLinks.merchantId, merchantId), eq(productLinks.productId, productId)));
    if (wanted.length) {
      await tx.insert(productLinks).values(wanted.map((linkedProductId, sort) => ({ merchantId, productId, linkedProductId, sort })));
    }
    // New version so tills pick up the changed links on their next sync.
    const [updated] = await tx
      .update(products)
      .set({ updatedAt: new Date(), version: sql`nextval('catalog_sync_version_seq')` })
      .where(and(eq(products.id, productId), eq(products.merchantId, merchantId)))
      .returning();
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "product_links",
      entityId: productId,
      action: "update",
      oldValues: { productId, name: existing.name, linkedProductIds: before.map((b) => b.linkedProductId) },
      newValues: { productId, name: existing.name, linkedProductIds: wanted },
    });
    await tx.insert(syncOutboundQueue).values({
      merchantId,
      entityType: "product",
      entityId: productId,
      operation: "update",
      payload: JSON.stringify({ ...updated, linkedProductIds: wanted }),
      status: "pending",
    });
    const [product] = await attachLinks(tx, merchantId, [await fetchJoinedProduct(tx, merchantId, productId)]);
    return product;
  });
}

export async function listProducts(merchantId, filters) {
  const {
    sortBy = "sequence",
    sortDir = "asc",
    page = 1,
    limit = 50,
  } = filters;

  const lowMarginPct = await getLowMarginPct(merchantId);
  const whereExpr = buildProductWhereExpr(merchantId, { ...filters, maxMargin: filters.maxMargin ?? lowMarginPct });
  const sortCol = getSortColumn(sortBy);
  const orderExpr = sortDir === "desc" ? desc(sortCol) : asc(sortCol);
  const offset = (page - 1) * limit;

  const [rows, countRows, summaryRows, categoryRows] = await Promise.all([
    db
      .select({
        product: products,
        category: productCategories,
        tax: taxes,
        revenueAccount: revenueAccounts,
      })
      .from(products)
      .leftJoin(productCategories, eq(products.categoryId, productCategories.id))
      .leftJoin(taxes, eq(products.taxId, taxes.id))
      .leftJoin(revenueAccounts, eq(products.revenueAccountId, revenueAccounts.id))
      .where(whereExpr)
      .orderBy(orderExpr, asc(products.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ total: sql`COUNT(*)::int` })
      .from(products)
      .where(whereExpr),
    db
      .select({
        totalActiveItems: sql`COUNT(*) FILTER (WHERE ${products.isActive} = true)::int`,
        pausedCount: sql`COUNT(*) FILTER (WHERE ${products.isActive} = false)::int`,
        starredCount: sql`COUNT(*) FILTER (WHERE ${products.isStarred} = true AND ${products.isActive} = true)::int`,
        avgGrossMargin: sql`COALESCE(ROUND(AVG(
          CASE
            WHEN ${products.isTaxInclusive} THEN
              CASE WHEN ${products.salePriceOre} <= 0 THEN 0::numeric
              ELSE ROUND((
                ((${products.salePriceOre} / (1.0 + ${products.taxRateBps} / 10000.0)) - ${products.purchasePriceOre})
                / (${products.salePriceOre} / (1.0 + ${products.taxRateBps} / 10000.0)) * 100.0
              )::numeric, 1)
              END
            ELSE
              CASE WHEN ${products.salePriceOre} <= 0 THEN 0::numeric
              ELSE ROUND((
                (${products.salePriceOre} - ${products.purchasePriceOre})::float / ${products.salePriceOre} * 100.0
              )::numeric, 1)
              END
          END
        ) FILTER (WHERE ${products.isActive} = true), 1), 0)::float`,
      })
      .from(products)
      .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt))),
    db
      .select({
        id: productCategories.id,
        name: productCategories.name,
        slug: productCategories.slug,
        sequence: productCategories.sequence,
        count: sql`COALESCE(COUNT(${products.id}) FILTER (WHERE ${products.deletedAt} IS NULL AND ${products.isActive} = true), 0)::int`,
      })
      .from(productCategories)
      .leftJoin(products, eq(products.categoryId, productCategories.id))
      .where(eq(productCategories.merchantId, merchantId))
      .groupBy(productCategories.id)
      .orderBy(asc(productCategories.sequence), asc(productCategories.name)),
  ]);

  const total = countRows[0]?.total || 0;
  const totalActiveItems = summaryRows[0]?.totalActiveItems || 0;
  const pausedCount = summaryRows[0]?.pausedCount || 0;
  const starredCount = summaryRows[0]?.starredCount || 0;
  const avgGrossMargin = Number(summaryRows[0]?.avgGrossMargin || 0);

  const items = applyMarginThreshold(rows.map(mapJoinedProduct), lowMarginPct);
  await attachLinks(db, merchantId, items);
  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
    summary: {
      totalActiveItems,
      pausedCount,
      avgGrossMargin,
      starredCount,
      quickKeyLimit: QUICK_KEY_LIMIT,
      lowMarginPct,
    },
    categoryCounts: categoryRows,
  };
}

export async function getProductById(merchantId, productId) {
  const product = await fetchJoinedProduct(db, merchantId, productId);
  if (!product) {
    throw new ApiError(404, "Product not found.");
  }
  const [lowMarginPct, [lastChange]] = await Promise.all([
    getLowMarginPct(merchantId),
    db
      .select({ at: productChangeLogs.createdAt, action: productChangeLogs.action, byName: user.name, byEmail: user.email })
      .from(productChangeLogs)
      .leftJoin(user, eq(user.id, productChangeLogs.createdBy))
      .where(and(eq(productChangeLogs.merchantId, merchantId), eq(productChangeLogs.productId, productId)))
      .orderBy(desc(productChangeLogs.createdAt))
      .limit(1),
  ]);
  applyMarginThreshold([product], lowMarginPct);
  await attachLinks(db, merchantId, [product]);
  product.lastChange = lastChange ? { at: lastChange.at, action: lastChange.action, byName: lastChange.byName || lastChange.byEmail || null } : null;
  return product;
}

// AIM symbology identifier some scanners put in front of the data (e.g. "]E0" for EAN-13).
const AIM_PREFIX = /^\][A-Za-z][0-9]/;
const GTIN_LENGTHS = [8, 12, 13, 14];

/**
 * What a scanner sends, cleaned up: no surrounding whitespace, no Enter/Tab suffix, no AIM prefix.
 * Internal codes ("1001") are kept exactly as typed.
 */
export function cleanScannedBarcode(raw) {
  // eslint-disable-next-line no-control-regex
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(AIM_PREFIX, "").trim();
}

/**
 * Spellings of one scanned code that GS1 treats as the same product. GTIN-8/12/13/14 are equal once
 * zero-padded to 14 digits, so a UPC-A scan ("012345678905") finds a product saved as EAN-13
 * ("0012345678905") and the other way round. Only codes that look like a GTIN are widened; short
 * shop codes such as "1001" must match exactly, never "100001".
 */
export function barcodeCandidates(code) {
  const candidates = new Set([code]);
  if (/^\d+$/.test(code) && GTIN_LENGTHS.includes(code.length)) {
    const significant = code.replace(/^0+/, "");
    for (const len of GTIN_LENGTHS) {
      if (len >= significant.length) candidates.add(significant.padStart(len, "0"));
    }
  }
  return [...candidates];
}

/**
 * Product for a scanned barcode, with its price, VAT and auto-added linked products (bottle
 * deposit). Exact match only (unlike the list search, which also matches parts of names).
 * Paused products are refused with PRODUCT_INACTIVE unless `includeInactive` (portal look-ups).
 */
export async function findProductByBarcode(merchantId, rawCode, { includeInactive = false } = {}) {
  const code = cleanScannedBarcode(rawCode);
  if (!code) throw new ApiError(400, "Scan or enter a barcode.", [{ code: "BARCODE_REQUIRED" }]);

  const candidates = barcodeCandidates(code);
  const rows = await db
    .select({ product: products, category: productCategories, tax: taxes, revenueAccount: revenueAccounts })
    .from(products)
    .leftJoin(productCategories, eq(products.categoryId, productCategories.id))
    .leftJoin(taxes, eq(products.taxId, taxes.id))
    .leftJoin(revenueAccounts, eq(products.revenueAccountId, revenueAccounts.id))
    .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt), inArray(products.barcode, candidates)));

  if (rows.length === 0) {
    throw new ApiError(404, `No product has the barcode ${code}.`, [{ code: "PRODUCT_NOT_FOUND", barcode: code }]);
  }
  // Prefer the exact spelling that was scanned, then an active product.
  rows.sort(
    (a, b) =>
      Number(b.product.barcode === code) - Number(a.product.barcode === code) ||
      Number(b.product.isActive) - Number(a.product.isActive)
  );
  const product = mapJoinedProduct(rows[0]);
  if (!product.isActive && !includeInactive) {
    throw new ApiError(409, `${product.name} is paused and cannot be sold. Turn it on under Products.`, [
      { code: "PRODUCT_INACTIVE", barcode: product.barcode, productId: product.id, name: product.name },
    ]);
  }
  applyMarginThreshold([product], await getLowMarginPct(merchantId));
  await attachLinks(db, merchantId, [product]);
  return { ...product, scannedCode: code };
}

export async function listProductsByCategory(merchantId, categoryId, { includeInactive = false } = {}) {
  const [category] = await db
    .select()
    .from(productCategories)
    .where(and(eq(productCategories.id, categoryId), eq(productCategories.merchantId, merchantId)))
    .limit(1);

  if (!category) {
    throw new ApiError(404, "Category not found.");
  }

  const conditions = [
    eq(products.merchantId, merchantId),
    eq(products.categoryId, categoryId),
    isNull(products.deletedAt),
  ];
  if (!includeInactive) {
    conditions.push(eq(products.isActive, true));
  }

  const rows = await db
    .select({
      product: products,
      category: productCategories,
      tax: taxes,
      revenueAccount: revenueAccounts,
    })
    .from(products)
    .leftJoin(productCategories, eq(products.categoryId, productCategories.id))
    .leftJoin(taxes, eq(products.taxId, taxes.id))
    .leftJoin(revenueAccounts, eq(products.revenueAccountId, revenueAccounts.id))
    .where(and(...conditions))
    .orderBy(asc(products.sequence), asc(products.createdAt));

  return {
    category,
    items: rows.map(mapJoinedProduct),
  };
}

export async function createProductsInCategory(merchantId, categoryId, items, actorUserId) {
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    await assertCategoryOwned(tx, merchantId, categoryId);

    const createdProducts = [];
    for (const payload of items) {
      await assertBranchOwned(tx, merchantId, payload.branchId);
      await assertRevenueAccountOwned(tx, merchantId, payload.revenueAccountId);
      const resolvedTax = await resolveTaxInput(tx, merchantId, {
        taxId: payload.taxId,
        taxRate: payload.taxRate,
      });

      // Sequence numbers are unique across all products; rows are inserted one by one, so the next free
      // number already accounts for the rows created before it in this batch.
      let sequence = payload.sequence;
      if (sequence === undefined) sequence = await nextSequence(tx, merchantId);
      else await assertSequenceFree(tx, merchantId, sequence);
      const cleanBarcode = payload.barcode.trim();

      const [created] = await tx
        .insert(products)
        .values({
          merchantId,
          branchId: payload.branchId ?? null,
          categoryId,
          taxId: resolvedTax.taxId,
          revenueAccountId: payload.revenueAccountId ?? null,
          productCode: payload.productCode?.trim() || cleanBarcode.slice(0, 30),
          barcode: cleanBarcode,
          name: payload.name.trim(),
          unit: payload.unit?.trim() || "pcs",
          sequence,
          description: payload.description?.trim() ?? "",
          currency: env.DEFAULT_CURRENCY,
          salePriceOre: dkkToOre(payload.salePrice),
          purchasePriceOre: dkkToOre(payload.purchasePrice),
          taxRateBps: resolvedTax.taxRateBps,
          isTaxInclusive: payload.isTaxInclusive ?? true,
          isStarred: payload.isStarred ?? false,
          isActive: payload.isActive ?? true,
        })
        .returning();

      await recordPriceHistorySnapshot(tx, merchantId, created);
      await tx.insert(productChangeLogs).values({
        merchantId,
        productId: created.id,
        action: "create",
        previousState: null,
        newState: created,
        createdBy: actorUserId,
      });
      await recordProductAuditAndSync(tx, {
        merchantId,
        actorUserId,
        productRow: created,
        operation: "create",
      });

      const joined = await fetchJoinedProduct(tx, merchantId, created.id);
      createdProducts.push(joined);
    }

    return createdProducts;
  });
}

export async function getProductPriceHistory(merchantId, productId) {
  await getProductById(merchantId, productId);
  const rows = await db
    .select()
    .from(productPriceHistory)
    .where(and(eq(productPriceHistory.merchantId, merchantId), eq(productPriceHistory.productId, productId)))
    .orderBy(desc(productPriceHistory.id));

  return rows.map((row) => ({
    id: row.id,
    productId: row.productId,
    validFrom: row.validFrom,
    validTo: row.validTo,
    priceExVat: oreToDkk(row.priceExVatOre),
    priceInclVat: oreToDkk(row.priceInclVatOre),
    createdAt: row.createdAt,
  }));
}

export async function createProduct(merchantId, payload, actorUserId) {
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    await assertBranchOwned(tx, merchantId, payload.branchId);
    await assertCategoryOwned(tx, merchantId, payload.categoryId);
    await assertRevenueAccountOwned(tx, merchantId, payload.revenueAccountId);
    const resolvedTax = await resolveTaxInput(tx, merchantId, {
      taxId: payload.taxId,
      taxRate: payload.taxRate,
    });

    // Sequence: next free number, or the given one if no other product has it.
    let sequence = payload.sequence;
    if (sequence === undefined) sequence = await nextSequence(tx, merchantId);
    else await assertSequenceFree(tx, merchantId, sequence);

    const cleanBarcode = payload.barcode.trim();

    const [created] = await tx
      .insert(products)
      .values({
        merchantId,
        branchId: payload.branchId ?? null,
        categoryId: payload.categoryId,
        taxId: resolvedTax.taxId,
        revenueAccountId: payload.revenueAccountId ?? null,
        productCode: payload.productCode?.trim() || cleanBarcode.slice(0, 30),
        barcode: cleanBarcode,
        name: payload.name.trim(),
        unit: payload.unit?.trim() || "pcs",
        sequence,
        description: payload.description?.trim() ?? "",
        currency: env.DEFAULT_CURRENCY,
        salePriceOre: dkkToOre(payload.salePrice),
        purchasePriceOre: dkkToOre(payload.purchasePrice),
        taxRateBps: resolvedTax.taxRateBps,
        isTaxInclusive: payload.isTaxInclusive ?? true,
        isStarred: payload.isStarred ?? false,
        isActive: payload.isActive ?? true,
      })
      .returning();

    await recordPriceHistorySnapshot(tx, merchantId, created);
    await tx.insert(productChangeLogs).values({
      merchantId,
      productId: created.id,
      action: "create",
      previousState: null,
      newState: created,
      createdBy: actorUserId,
    });
    await recordProductAuditAndSync(tx, {
      merchantId,
      actorUserId,
      productRow: created,
      operation: "create",
    });

    return fetchJoinedProduct(tx, merchantId, created.id);
  });
}

export async function updateProduct(merchantId, productId, patch, actorUserId) {
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    const [existing] = await tx
      .select()
      .from(products)
      .where(
        and(eq(products.id, productId), eq(products.merchantId, merchantId), isNull(products.deletedAt))
      )
      .limit(1);

    if (!existing) {
      throw new ApiError(404, "Product not found.");
    }

    if (patch.version !== undefined && patch.version !== existing.version) {
      throw new ApiError(
        409,
        "Product was modified concurrently. Please refresh and retry your edit."
      );
    }

    if (patch.branchId !== undefined) await assertBranchOwned(tx, merchantId, patch.branchId);
    if (patch.categoryId !== undefined) await assertCategoryOwned(tx, merchantId, patch.categoryId);
    if (patch.revenueAccountId !== undefined) {
      await assertRevenueAccountOwned(tx, merchantId, patch.revenueAccountId, existing.revenueAccountId);
    }

    const updates = {
      updatedAt: new Date(),
      version: sql`nextval('catalog_sync_version_seq')`,
    };

    if (patch.branchId !== undefined) updates.branchId = patch.branchId;
    if (patch.productCode !== undefined) updates.productCode = patch.productCode?.trim() || null;
    if (patch.barcode !== undefined) updates.barcode = patch.barcode.trim();
    if (patch.name !== undefined) updates.name = patch.name.trim();
    if (patch.unit !== undefined) updates.unit = patch.unit.trim();
    if (patch.sequence !== undefined) updates.sequence = patch.sequence;
    if (patch.description !== undefined) updates.description = patch.description.trim();
    if (patch.categoryId !== undefined) updates.categoryId = patch.categoryId;
    if (patch.revenueAccountId !== undefined) updates.revenueAccountId = patch.revenueAccountId;
    if (patch.salePrice !== undefined) updates.salePriceOre = dkkToOre(patch.salePrice);
    if (patch.purchasePrice !== undefined) updates.purchasePriceOre = dkkToOre(patch.purchasePrice);
    if (patch.isTaxInclusive !== undefined) updates.isTaxInclusive = patch.isTaxInclusive;
    if (patch.isStarred !== undefined) updates.isStarred = patch.isStarred;
    if (patch.isActive !== undefined) updates.isActive = patch.isActive;

    // Sequence numbers are unique across all products; moving category keeps the number.
    if (patch.sequence !== undefined) {
      await assertSequenceFree(tx, merchantId, patch.sequence, existing.id);
    }

    if (patch.taxId !== undefined || patch.taxRate !== undefined) {
      const resolvedTax = await resolveTaxInput(
        tx,
        merchantId,
        { taxId: patch.taxId, taxRate: patch.taxRate, currentTaxId: existing.taxId },
        existing.taxRateBps
      );
      await assertTaxChangeAllowed(tx, merchantId, [existing], resolvedTax.taxRateBps);
      updates.taxId = patch.taxId === null ? null : resolvedTax.taxId;
      updates.taxRateBps = resolvedTax.taxRateBps;
    }

    const [updated] = await tx
      .update(products)
      .set(updates)
      .where(and(eq(products.id, productId), eq(products.merchantId, merchantId)))
      .returning();

    const priceChanged =
      updated.salePriceOre !== existing.salePriceOre ||
      updated.taxRateBps !== existing.taxRateBps ||
      updated.isTaxInclusive !== existing.isTaxInclusive;

    if (priceChanged) {
      await recordPriceHistorySnapshot(tx, merchantId, updated);
    }

    await tx.insert(productChangeLogs).values({
      merchantId,
      productId: updated.id,
      action: "update",
      previousState: existing,
      newState: updated,
      createdBy: actorUserId,
    });
    await recordProductAuditAndSync(tx, {
      merchantId,
      actorUserId,
      productRow: updated,
      operation: "update",
      previousState: existing,
    });

    return fetchJoinedProduct(tx, merchantId, updated.id);
  });
}

export async function bulkUpdateProducts(merchantId, { productIds, operation }, actorUserId) {
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    const existingRows = await tx
      .select()
      .from(products)
      .where(
        and(
          eq(products.merchantId, merchantId),
          inArray(products.id, productIds),
          isNull(products.deletedAt)
        )
      );

    if (existingRows.length === 0) {
      throw new ApiError(404, "No matching products found for bulk update.");
    }

    if (operation.type === "category") {
      await assertCategoryOwned(tx, merchantId, operation.categoryId);
    } else if (operation.type === "revenue_account") {
      await assertRevenueAccountOwned(tx, merchantId, operation.revenueAccountId);
    }

    let resolvedTax = null;
    if (operation.type === "tax") {
      resolvedTax = await resolveTaxInput(tx, merchantId, {
        taxId: operation.taxId,
        taxRate: operation.taxRate,
      });
      await assertTaxChangeAllowed(tx, merchantId, existingRows, resolvedTax.taxRateBps);
    }

    const now = new Date();
    const logItems = [];

    for (const row of existingRows) {
      const updates = {
        updatedAt: now,
        version: sql`nextval('catalog_sync_version_seq')`,
      };

      switch (operation.type) {
        case "sale_price_percent":
          updates.salePriceOre = Math.max(
            0,
            Math.round(row.salePriceOre * (1 + operation.percent / 100))
          );
          if (updates.salePriceOre > MAX_PRICE_ORE) {
            throw new ApiError(400, `The new sale price of "${row.name}" would exceed 9999.99 DKK.`);
          }
          break;
        case "sale_price_fixed":
          updates.salePriceOre = dkkToOre(operation.salePrice);
          break;
        case "purchase_price_percent":
          updates.purchasePriceOre = Math.max(
            0,
            Math.round(row.purchasePriceOre * (1 + operation.percent / 100))
          );
          if (updates.purchasePriceOre > MAX_PRICE_ORE) {
            throw new ApiError(400, `The new purchase price of "${row.name}" would exceed 9999.99 DKK.`);
          }
          break;
        case "category":
          if (row.categoryId !== operation.categoryId) {
            updates.categoryId = operation.categoryId;
          }
          break;
        case "tax":
          updates.taxId = operation.taxId === null ? null : resolvedTax.taxId;
          updates.taxRateBps = resolvedTax.taxRateBps;
          break;
        case "revenue_account":
          updates.revenueAccountId = operation.revenueAccountId;
          break;
        case "is_tax_inclusive":
          updates.isTaxInclusive = operation.isTaxInclusive;
          break;
        case "is_starred":
          updates.isStarred = operation.isStarred;
          break;
        case "is_active":
          updates.isActive = operation.isActive;
          break;
      }

      const [updated] = await tx
        .update(products)
        .set(updates)
        .where(and(eq(products.id, row.id), eq(products.merchantId, merchantId)))
        .returning();

      if (
        updated.salePriceOre !== row.salePriceOre ||
        updated.taxRateBps !== row.taxRateBps ||
        updated.isTaxInclusive !== row.isTaxInclusive
      ) {
        await recordPriceHistorySnapshot(tx, merchantId, updated);
      }

      await recordProductAuditAndSync(tx, {
        merchantId,
        actorUserId,
        productRow: updated,
        operation: "update",
        previousState: row,
      });

      logItems.push({
        id: row.id,
        previousState: row,
        newState: updated,
      });
    }

    await tx.insert(productChangeLogs).values({
      merchantId,
      productId: null,
      action: "bulk_update",
      previousState: { items: logItems.map((i) => i.previousState) },
      newState: { items: logItems.map((i) => i.newState) },
      createdBy: actorUserId,
    });

    return {
      updatedCount: logItems.length,
      updatedIds: logItems.map((i) => i.id),
    };
  });
}

function toRestorableFields(snapshot) {
  return {
    branchId: snapshot.branchId ?? null,
    categoryId: snapshot.categoryId,
    taxId: snapshot.taxId ?? null,
    revenueAccountId: snapshot.revenueAccountId ?? null,
    productCode: snapshot.productCode ?? null,
    barcode: snapshot.barcode,
    name: snapshot.name,
    unit: snapshot.unit ?? "pcs",
    sequence: snapshot.sequence,
    description: snapshot.description ?? "",
    salePriceOre: snapshot.salePriceOre,
    purchasePriceOre: snapshot.purchasePriceOre,
    taxRateBps: snapshot.taxRateBps,
    isTaxInclusive: snapshot.isTaxInclusive,
    isStarred: snapshot.isStarred,
    isActive: snapshot.isActive,
    deletedAt: snapshot.deletedAt ? new Date(snapshot.deletedAt) : null,
  };
}

export async function undoLastChange(merchantId, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    const [lastLog] = await tx
      .select()
      .from(productChangeLogs)
      .where(and(eq(productChangeLogs.merchantId, merchantId), isNull(productChangeLogs.revertedAt)))
      .orderBy(desc(productChangeLogs.id))
      .limit(1);

    if (!lastLog) {
      throw new ApiError(404, "No recent product changes available to undo.");
    }

    const now = new Date();
    const affectedIds = [];

    if (lastLog.action === "create" && lastLog.productId) {
      await assertNeverSold(tx, lastLog.productId);
      const [reverted] = await tx
        .update(products)
        .set({
          deletedAt: now,
          isActive: false,
          isStarred: false,
          updatedAt: now,
          version: sql`nextval('catalog_sync_version_seq')`,
        })
        .where(and(eq(products.id, lastLog.productId), eq(products.merchantId, merchantId)))
        .returning();
      if (reverted) {
        await recordProductAuditAndSync(tx, {
          merchantId,
          actorUserId,
          productRow: reverted,
          operation: "delete",
        });
      }
      affectedIds.push(lastLog.productId);
    } else if ((lastLog.action === "update" || lastLog.action === "delete") && lastLog.productId && lastLog.previousState) {
      const prev = lastLog.previousState;
      await assertUndoKeepsRules(tx, merchantId, [prev]);
      const [restored] = await tx
        .update(products)
        .set({
          ...toRestorableFields(prev),
          updatedAt: now,
          version: sql`nextval('catalog_sync_version_seq')`,
        })
        .where(and(eq(products.id, lastLog.productId), eq(products.merchantId, merchantId)))
        .returning();
      if (restored) {
        await recordPriceHistorySnapshot(tx, merchantId, restored);
        await recordProductAuditAndSync(tx, {
          merchantId,
          actorUserId,
          productRow: restored,
          operation: "update",
        });
      }
      affectedIds.push(lastLog.productId);
    } else if (lastLog.action === "bulk_update" && Array.isArray(lastLog.previousState?.items)) {
      await assertUndoKeepsRules(tx, merchantId, lastLog.previousState.items);
      for (const prev of lastLog.previousState.items) {
        const [restored] = await tx
          .update(products)
          .set({
            ...toRestorableFields(prev),
            updatedAt: now,
            version: sql`nextval('catalog_sync_version_seq')`,
          })
          .where(and(eq(products.id, prev.id), eq(products.merchantId, merchantId)))
          .returning();
        if (restored) {
          await recordPriceHistorySnapshot(tx, merchantId, restored);
          await recordProductAuditAndSync(tx, {
            merchantId,
            actorUserId,
            productRow: restored,
            operation: "update",
          });
        }
        affectedIds.push(prev.id);
      }
    } else if (lastLog.action === "import" && lastLog.previousState) {
      const createdIds = Array.isArray(lastLog.previousState.createdIds)
        ? lastLog.previousState.createdIds
        : [];
      const updatedItems = Array.isArray(lastLog.previousState.updatedItems)
        ? lastLog.previousState.updatedItems
        : [];

      for (const createdId of createdIds) await assertNeverSold(tx, createdId);
      await assertUndoKeepsRules(tx, merchantId, updatedItems);
      for (const createdId of createdIds) {
        const [reverted] = await tx
          .update(products)
          .set({
            deletedAt: now,
            isActive: false,
            isStarred: false,
            updatedAt: now,
            version: sql`nextval('catalog_sync_version_seq')`,
          })
          .where(and(eq(products.id, createdId), eq(products.merchantId, merchantId)))
          .returning();
        if (reverted) {
          await recordProductAuditAndSync(tx, {
            merchantId,
            actorUserId,
            productRow: reverted,
            operation: "delete",
          });
        }
        affectedIds.push(createdId);
      }

      for (const prev of updatedItems) {
        const [restored] = await tx
          .update(products)
          .set({
            ...toRestorableFields(prev),
            updatedAt: now,
            version: sql`nextval('catalog_sync_version_seq')`,
          })
          .where(and(eq(products.id, prev.id), eq(products.merchantId, merchantId)))
          .returning();
        if (restored) {
          await recordPriceHistorySnapshot(tx, merchantId, restored);
          await recordProductAuditAndSync(tx, {
            merchantId,
            actorUserId,
            productRow: restored,
            operation: "update",
          });
        }
        affectedIds.push(prev.id);
      }
    }

    await tx
      .update(productChangeLogs)
      .set({ revertedAt: now })
      .where(eq(productChangeLogs.id, lastLog.id));

    return {
      revertedLogId: lastLog.id,
      revertedAction: lastLog.action,
      affectedIds,
    };
  });
}

// Products are never deleted (sales, SAF-T and price history refer to them): they are deactivated
// with isActive = false instead. There is deliberately no deleteProduct.

export async function getSyncDelta(merchantId, sinceVersion = 0, limit = 200) {
  const rows = await db
    .select({
      product: products,
      category: productCategories,
      tax: taxes,
      revenueAccount: revenueAccounts,
    })
    .from(products)
    .leftJoin(productCategories, eq(products.categoryId, productCategories.id))
    .leftJoin(taxes, eq(products.taxId, taxes.id))
    .leftJoin(revenueAccounts, eq(products.revenueAccountId, revenueAccounts.id))
    .where(and(eq(products.merchantId, merchantId), gt(products.version, sinceVersion)))
    .orderBy(asc(products.version))
    .limit(limit);

  const items = applyMarginThreshold(rows.map(mapJoinedProduct), await getLowMarginPct(merchantId));
  await attachLinks(db, merchantId, items);
  const latestVersion = items.length > 0 ? items[items.length - 1].version : sinceVersion;

  return {
    items,
    sinceVersion,
    latestVersion,
    hasMore: items.length === limit,
  };
}

function toCategorySlug(name) {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/æ/g, "ae")
      .replace(/ø/g, "oe")
      .replace(/å/g, "aa")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "category"
  );
}

/**
 * Parses, validates, previews (dryRun=true), or commits (dryRun=false) a CSV/XLSX product import.
 */
export async function importProductsFromSpreadsheet(
  merchantId,
  file,
  {
    dryRun = true,
    duplicateMode = "skip",
    errorMode = "all_or_nothing",
    autoCreateCategories = true,
    defaultCategoryId,
  },
  actorUserId
) {
  const parsedRows = await parseProductImportFile({
    buffer: file.buffer,
    originalname: file.originalname,
  });

  await ensureDefaultCatalogMeta(merchantId);

  const [existingCats, existingTaxes, existingAccounts, existingBranches, existingProducts] =
    await Promise.all([
      db.select().from(productCategories).where(eq(productCategories.merchantId, merchantId)),
      db.select().from(taxes).where(eq(taxes.merchantId, merchantId)),
      db.select().from(revenueAccounts).where(eq(revenueAccounts.merchantId, merchantId)),
      db.select().from(branches).where(eq(branches.merchantId, merchantId)),
      db
        .select()
        .from(products)
        .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt))),
    ]);

  let defaultCategory = null;
  if (defaultCategoryId) {
    defaultCategory = existingCats.find((c) => c.id === defaultCategoryId) || null;
    if (!defaultCategory) {
      throw new ApiError(404, "Selected default category does not exist for this merchant.");
    }
  }

  const catById = new Map(existingCats.map((c) => [c.id, c]));
  const catByName = new Map(existingCats.map((c) => [c.name.trim().toLowerCase(), c]));
  const catBySlug = new Map(existingCats.map((c) => [c.slug, c]));
  const catByCode = new Map(
    existingCats.filter((c) => c.categoryCode).map((c) => [c.categoryCode.trim().toLowerCase(), c])
  );

  // Only active VAT rates and revenue accounts can be picked by an import.
  const activeTaxes = existingTaxes.filter((t) => t.isActive && isTaxValidToday(t));
  const activeAccounts = existingAccounts.filter((a) => a.isActive);
  const taxByCode = new Map(
    activeTaxes.filter((t) => t.code).map((t) => [t.code.trim().toLowerCase(), t])
  );
  const taxByName = new Map(activeTaxes.map((t) => [t.name.trim().toLowerCase(), t]));
  const taxByRateBps = new Map(activeTaxes.map((t) => [t.rateBps, t]));
  const defaultTax = activeTaxes.find((t) => t.isDefault) || activeTaxes[0] || null;

  const acctByCode = new Map(activeAccounts.map((a) => [a.code.trim().toLowerCase(), a]));
  const acctByName = new Map(activeAccounts.map((a) => [a.name.trim().toLowerCase(), a]));
  const defaultAccount = activeAccounts.find((a) => a.isDefault) || activeAccounts[0] || null;

  const branchByName = new Map(existingBranches.map((b) => [b.name.trim().toLowerCase(), b]));
  const productByBarcode = new Map(existingProducts.map((p) => [p.barcode, p]));

  const seenBarcodes = new Map();
  // Sequence numbers are unique across all products: taken = existing products, plus rows earlier in the file.
  const sequenceOwner = new Map();
  for (const p of existingProducts) if (!p.deletedAt) sequenceOwner.set(p.sequence, { id: p.id, name: p.name });
  const fileSequences = new Map();
  const categoriesToCreateSet = new Set();
  const evaluatedRows = [];

  for (const { rowNumber, raw } of parsedRows) {
    const errors = [];
    const barcode = (raw.barcode || "").trim();
    const name = (raw.name || "").trim();

    if (!barcode) {
      errors.push("Barcode is required");
    } else if (barcode.length > MAX_BARCODE_LENGTH) {
      errors.push(`Barcode exceeds ${MAX_BARCODE_LENGTH} characters`);
    } else if (seenBarcodes.has(barcode)) {
      errors.push(`Duplicate barcode in file (first seen at row ${seenBarcodes.get(barcode)})`);
    } else {
      seenBarcodes.set(barcode, rowNumber);
    }

    if (!name) {
      errors.push("Product name is required");
    } else if (name.length > 160) {
      errors.push("Product name exceeds 160 characters");
    }

    const saleParsed = parseSpreadsheetMoney(raw.salePrice);
    if (!saleParsed.valid) {
      errors.push("Sale price must be a valid non-negative DKK amount of at most 9999.99 (e.g. 45.00 or 45,00)");
    }

    // When updating, a missing column or an empty cell keeps what the product already has.
    const existingProduct = barcode ? productByBarcode.get(barcode) || null : null;
    const kept = duplicateMode === "upsert" ? existingProduct : null;

    const purchaseParsed = parseSpreadsheetMoney(raw.purchasePrice, kept ? oreToDkk(kept.purchasePriceOre) : 0);
    if (!purchaseParsed.valid) {
      errors.push("Purchase price must be a valid non-negative DKK amount of at most 9999.99");
    }

    const productCode = raw.productCode ? raw.productCode.trim() : kept?.productCode ?? null;
    if (productCode && productCode.length > 30) {
      errors.push("Product code exceeds 30 characters");
    }

    const unit = raw.unit ? raw.unit.trim() : kept?.unit ?? "pcs";
    if (raw.unit && unit.length > MAX_UNIT_LENGTH) {
      errors.push(`Unit exceeds ${MAX_UNIT_LENGTH} characters`);
    }

    const description = raw.description ? raw.description.trim() : kept?.description ?? "";
    if (description.length > 1000) {
      errors.push("Description exceeds 1000 characters");
    }

    const taxInclParsed = parseSpreadsheetBoolean(raw.isTaxInclusive, kept?.isTaxInclusive ?? true);
    if (!taxInclParsed.valid) {
      errors.push("isTaxInclusive must be true/false, yes/no, or 1/0");
    }

    const starredParsed = parseSpreadsheetBoolean(raw.isStarred, kept?.isStarred ?? false);
    if (!starredParsed.valid) {
      errors.push("isStarred must be true/false, yes/no, or 1/0");
    }

    const activeParsed = parseSpreadsheetBoolean(raw.isActive, kept?.isActive ?? true);
    if (!activeParsed.valid) {
      errors.push("isActive must be true/false, yes/no, or 1/0");
    }

    let sequence;
    if (raw.sequence !== undefined && raw.sequence !== "") {
      const seqNum = Number(raw.sequence);
      if (!Number.isInteger(seqNum) || seqNum < 0 || seqNum > MAX_SEQUENCE) {
        errors.push("Sequence must be a whole number from 0 to 9999");
      } else {
        sequence = seqNum;
      }
    }

    // Resolve category
    const categoryRaw = (raw.category || "").trim();
    let resolvedCategory = null;
    let resolvedCategoryName = categoryRaw;
    let pendingCategoryToCreate = null;
    if (categoryRaw) {
      const key = categoryRaw.toLowerCase();
      resolvedCategory =
        catByName.get(key) || catByCode.get(key) || catBySlug.get(toCategorySlug(categoryRaw)) || null;
      if (!resolvedCategory) {
        if (autoCreateCategories) {
          if (categoryRaw.length > 120) {
            errors.push("Category name exceeds 120 characters");
          } else {
            pendingCategoryToCreate = categoryRaw;
          }
        } else if (defaultCategory) {
          resolvedCategory = defaultCategory;
          resolvedCategoryName = defaultCategory.name;
        } else {
          errors.push(`Category '${categoryRaw}' does not exist`);
        }
      } else {
        resolvedCategoryName = resolvedCategory.name;
      }
    } else if (kept) {
      resolvedCategory = catById.get(kept.categoryId) || null;
      resolvedCategoryName = resolvedCategory?.name || "";
    } else if (defaultCategory) {
      resolvedCategory = defaultCategory;
      resolvedCategoryName = defaultCategory.name;
    } else {
      errors.push("Category is required (or select a default fallback category)");
    }

    // Resolve tax
    let resolvedTaxId = kept ? kept.taxId : defaultTax?.id ?? null;
    let resolvedTaxRateBps = kept ? kept.taxRateBps : defaultTax?.rateBps ?? env.DEFAULT_VAT_RATE_BPS;
    const taxRaw = (raw.tax || "").trim();
    if (taxRaw) {
      const taxKey = taxRaw.toLowerCase();
      let matchedTax = taxByCode.get(taxKey) || taxByName.get(taxKey) || null;
      if (!matchedTax) {
        const numericStr = taxRaw.replace(/%$/, "").trim();
        const parsedPct = parseMoneyInputToDkk(numericStr);
        if (parsedPct !== null && parsedPct >= 0 && parsedPct <= 100) {
          const bps = taxRateToBps(parsedPct);
          matchedTax =
            defaultTax && defaultTax.rateBps === bps ? defaultTax : taxByRateBps.get(bps) || null;
          resolvedTaxId = matchedTax?.id ?? null;
          resolvedTaxRateBps = bps;
        } else {
          errors.push(`Unrecognized tax '${taxRaw}'`);
        }
      } else {
        resolvedTaxId = matchedTax.id;
        resolvedTaxRateBps = matchedTax.rateBps;
      }
    }

    // Resolve revenue account
    let resolvedRevenueAccountId = kept ? kept.revenueAccountId : defaultAccount?.id ?? null;
    const acctRaw = (raw.revenueAccount || "").trim();
    if (acctRaw) {
      const acctKey = acctRaw.toLowerCase();
      const matchedAcct = acctByCode.get(acctKey) || acctByName.get(acctKey) || null;
      if (!matchedAcct) {
        errors.push(`Revenue account '${acctRaw}' does not exist`);
      } else {
        resolvedRevenueAccountId = matchedAcct.id;
      }
    }

    // Resolve branch
    let resolvedBranchId = null;
    const branchRaw = (raw.branch || "").trim();
    if (branchRaw) {
      const matchedBranch = branchByName.get(branchRaw.toLowerCase()) || null;
      if (!matchedBranch) {
        errors.push(`Branch '${branchRaw}' does not exist`);
      } else {
        resolvedBranchId = matchedBranch.id;
      }
    }

    let action = "create";
    if (existingProduct) {
      if (duplicateMode === "fail") {
        errors.push(`Barcode '${barcode}' already exists in catalog`);
        action = "error";
      } else if (duplicateMode === "skip") {
        action = "skip";
      } else if (duplicateMode === "upsert") {
        action = "update";
      }
    }

    if (sequence !== undefined && (action === "create" || action === "update")) {
      const key = sequence;
      const owner = sequenceOwner.get(key);
      if (owner && owner.id !== existingProduct?.id) {
        errors.push(`Sequence ${sequence} is already used by "${owner.name}"`);
      } else if (fileSequences.has(key)) {
        errors.push(`Sequence ${sequence} is used twice in the file (first at row ${fileSequences.get(key)})`);
      } else {
        fileSequences.set(key, rowNumber);
      }
    }

    if (errors.length > 0) {
      action = "error";
    } else if (pendingCategoryToCreate && (action === "create" || action === "update")) {
      categoriesToCreateSet.add(pendingCategoryToCreate);
    }

    evaluatedRows.push({
      rowNumber,
      action,
      barcode,
      name,
      category: resolvedCategoryName || "Uncategorized",
      salePrice: saleParsed.valid ? saleParsed.value : null,
      purchasePrice: purchaseParsed.valid ? purchaseParsed.value : null,
      taxRate: bpsToTaxRate(resolvedTaxRateBps),
      errors,
      _resolved:
        action === "create" || action === "update"
          ? {
              existingProduct,
              resolvedCategory,
              categoryNameToCreate: !resolvedCategory ? categoryRaw : null,
              branchId: resolvedBranchId,
              taxId: resolvedTaxId,
              taxRateBps: resolvedTaxRateBps,
              revenueAccountId: resolvedRevenueAccountId,
              productCode: productCode || barcode.slice(0, 30),
              barcode,
              name,
              unit,
              sequence,
              description,
              salePriceOre: dkkToOre(saleParsed.value),
              purchasePriceOre: dkkToOre(purchaseParsed.value),
              isTaxInclusive: taxInclParsed.value,
              isStarred: starredParsed.value,
              isActive: activeParsed.value,
            }
          : null,
    });
  }

  const toCreate = evaluatedRows.filter((r) => r.action === "create");
  const toUpdate = evaluatedRows.filter((r) => r.action === "update");
  const toSkip = evaluatedRows.filter((r) => r.action === "skip");
  const errorRows = evaluatedRows.filter((r) => r.action === "error");

  const serializePreviewRow = (r) => ({
    rowNumber: r.rowNumber,
    action: r.action,
    barcode: r.barcode,
    name: r.name,
    category: r.category,
    salePrice: r.salePrice,
    purchasePrice: r.purchasePrice,
    taxRate: r.taxRate,
    errors: r.errors,
  });

  if (dryRun) {
    return {
      dryRun: true,
      fileName: file.originalname,
      summary: {
        totalRows: evaluatedRows.length,
        toCreate: toCreate.length,
        toUpdate: toUpdate.length,
        toSkip: toSkip.length,
        errorCount: errorRows.length,
        categoriesToCreate: [...categoriesToCreateSet],
      },
      rows: evaluatedRows.map(serializePreviewRow),
    };
  }

  if (errorMode === "all_or_nothing" && errorRows.length > 0) {
    throw new ApiError(
      400,
      `Import aborted: ${errorRows.length} row(s) failed validation.`,
      errorRows.map((r) => `Row ${r.rowNumber} (${r.barcode || "no barcode"}): ${r.errors.join("; ")}`)
    );
  }

  if (toCreate.length === 0 && toUpdate.length === 0) {
    return {
      dryRun: false,
      fileName: file.originalname,
      summary: {
        totalRows: evaluatedRows.length,
        createdCount: 0,
        updatedCount: 0,
        skippedCount: toSkip.length,
        errorCount: errorRows.length,
        categoriesCreated: [],
      },
      rows: evaluatedRows.map(serializePreviewRow),
    };
  }

  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    const createdCategoryNames = [];
    const createdCatMap = new Map();
    let nextCatSeq = existingCats.reduce((m, c) => Math.max(m, c.sequence || 0), 0) + 1;

    for (const catName of categoriesToCreateSet) {
      const key = catName.trim().toLowerCase();
      if (catByName.has(key) || createdCatMap.has(key)) continue;

      let candidateSlug = toCategorySlug(catName);
      let suffix = 2;
      while (catBySlug.has(candidateSlug)) {
        candidateSlug = `${toCategorySlug(catName)}-${suffix++}`;
      }

      const [newCat] = await tx
        .insert(productCategories)
        .values({
          merchantId,
          name: catName.trim(),
          slug: candidateSlug,
          sequence: nextCatSeq++,
          isActive: true,
        })
        .returning();

      catByName.set(key, newCat);
      catBySlug.set(newCat.slug, newCat);
      createdCatMap.set(key, newCat);
      createdCategoryNames.push(newCat.name);
    }

    const createdIds = [];
    const updatedPreviousStates = [];

    // Rows with a number of their own go first, so a number picked for another row never takes it.
    const numbered = (row) => row._resolved && row._resolved.sequence !== undefined;
    for (const row of [...evaluatedRows.filter(numbered), ...evaluatedRows.filter((r) => !numbered(r))]) {
      if (!row._resolved) continue;
      const spec = row._resolved;
      const resolvedCat =
        spec.resolvedCategory ||
        catByName.get(String(spec.categoryNameToCreate || "").trim().toLowerCase());

      if (row.action === "create") {
        let sequence = spec.sequence;
        if (sequence === undefined) sequence = await nextSequence(tx, merchantId);
        else await assertSequenceFree(tx, merchantId, sequence);
        const [created] = await tx
          .insert(products)
          .values({
            merchantId,
            branchId: spec.branchId,
            categoryId: resolvedCat.id,
            taxId: spec.taxId,
            revenueAccountId: spec.revenueAccountId,
            productCode: spec.productCode,
            barcode: spec.barcode,
            name: spec.name,
            unit: spec.unit,
            sequence,
            description: spec.description,
            currency: env.DEFAULT_CURRENCY,
            salePriceOre: spec.salePriceOre,
            purchasePriceOre: spec.purchasePriceOre,
            taxRateBps: spec.taxRateBps,
            isTaxInclusive: spec.isTaxInclusive,
            isStarred: spec.isStarred,
            isActive: spec.isActive,
          })
          .returning();

        await recordPriceHistorySnapshot(tx, merchantId, created);
        await recordProductAuditAndSync(tx, {
          merchantId,
          actorUserId,
          productRow: created,
          operation: "create",
        });
        createdIds.push(created.id);
      } else if (row.action === "update" && spec.existingProduct) {
        const prev = spec.existingProduct;
        const now = new Date();
        let sequence = prev.sequence;
        if (spec.sequence !== undefined) {
          sequence = spec.sequence;
          await assertSequenceFree(tx, merchantId, sequence, prev.id);
        }
        if (spec.taxRateBps !== prev.taxRateBps) await assertTaxChangeAllowed(tx, merchantId, [prev], spec.taxRateBps);
        const [updated] = await tx
          .update(products)
          .set({
            branchId: spec.branchId ?? prev.branchId,
            categoryId: resolvedCat.id,
            taxId: spec.taxId,
            revenueAccountId: spec.revenueAccountId,
            productCode: spec.productCode,
            name: spec.name,
            unit: spec.unit,
            sequence,
            description: spec.description,
            salePriceOre: spec.salePriceOre,
            purchasePriceOre: spec.purchasePriceOre,
            taxRateBps: spec.taxRateBps,
            isTaxInclusive: spec.isTaxInclusive,
            isStarred: spec.isStarred,
            isActive: spec.isActive,
            updatedAt: now,
            version: sql`nextval('catalog_sync_version_seq')`,
          })
          .where(and(eq(products.id, prev.id), eq(products.merchantId, merchantId)))
          .returning();

        if (
          updated.salePriceOre !== prev.salePriceOre ||
          updated.taxRateBps !== prev.taxRateBps ||
          updated.isTaxInclusive !== prev.isTaxInclusive
        ) {
          await recordPriceHistorySnapshot(tx, merchantId, updated);
        }

        await recordProductAuditAndSync(tx, {
          merchantId,
          actorUserId,
          productRow: updated,
          operation: "update",
          previousState: prev,
        });
        updatedPreviousStates.push(prev);
      }
    }

    await tx.insert(productChangeLogs).values({
      merchantId,
      productId: null,
      action: "import",
      previousState: {
        createdIds,
        updatedItems: updatedPreviousStates,
      },
      newState: {
        fileName: file.originalname,
        createdCount: createdIds.length,
        updatedCount: updatedPreviousStates.length,
        skippedCount: toSkip.length,
      },
      createdBy: actorUserId,
    });

    return {
      dryRun: false,
      fileName: file.originalname,
      summary: {
        totalRows: evaluatedRows.length,
        createdCount: createdIds.length,
        updatedCount: updatedPreviousStates.length,
        skippedCount: toSkip.length,
        errorCount: errorRows.length,
        categoriesCreated: createdCategoryNames,
      },
      rows: evaluatedRows.map(serializePreviewRow),
    };
  });
}

const MAX_EXPORT_ROWS = 10000;

/**
 * Exports merchant products (filtered, selected IDs, or full catalog) as .csv or .xlsx.
 */
export async function exportProductsToSpreadsheet(merchantId, options) {
  const {
    format = "xlsx",
    delimiter = "comma",
    scope = "filtered",
    ids,
    sortBy = "sequence",
    sortDir = "asc",
    includeInactive,
  } = options;

  let whereExpr;
  if (scope === "selected" || (Array.isArray(ids) && ids.length > 0)) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new ApiError(400, "At least one product ID must be provided when scope is 'selected'.");
    }
    whereExpr = and(
      eq(products.merchantId, merchantId),
      isNull(products.deletedAt),
      inArray(products.id, ids)
    );
  } else if (scope === "all") {
    const conditions = [eq(products.merchantId, merchantId), isNull(products.deletedAt)];
    if (!includeInactive) {
      conditions.push(eq(products.isActive, true));
    }
    whereExpr = and(...conditions);
  } else {
    whereExpr = buildProductWhereExpr(merchantId, options);
  }

  const sortCol = getSortColumn(sortBy);
  const orderExpr = sortDir === "desc" ? desc(sortCol) : asc(sortCol);

  const rows = await db
    .select({
      product: products,
      category: productCategories,
      tax: taxes,
      revenueAccount: revenueAccounts,
      branch: branches,
    })
    .from(products)
    .leftJoin(productCategories, eq(products.categoryId, productCategories.id))
    .leftJoin(taxes, eq(products.taxId, taxes.id))
    .leftJoin(revenueAccounts, eq(products.revenueAccountId, revenueAccounts.id))
    .leftJoin(branches, eq(products.branchId, branches.id))
    .where(whereExpr)
    .orderBy(orderExpr, asc(products.createdAt))
    .limit(MAX_EXPORT_ROWS);

  const serialized = rows.map((row) => ({
    ...mapJoinedProduct(row),
    branchName: row.branch?.name || "",
  }));

  return buildProductExportFile(serialized, { format, delimiter });
}
