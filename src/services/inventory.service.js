import { and, asc, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { productChangeLogs, products, stockMovements } from "../db/schema.js";
import { lockMerchantCatalog, recordProductAuditAndSync } from "./catalogSync.js";
import { ApiError } from "../utils/ApiError.js";
import { recordConfigAudit } from "../utils/audit.js";
import { oreToDkk } from "../utils/pricing.js";
import { createNotification } from "./notification.service.js";

export const MANUAL_STOCK_KINDS = ["receive", "adjust", "count", "waste"];
const MAX_STOCK_MILLI = 2_000_000_000; // integer column headroom (2 million units)

const toMilli = (qty) => Math.round(Number(qty) * 1000);
const fromMilli = (milli) => (milli === null || milli === undefined ? null : milli / 1000);

/** out (0 or less, red) → critical (at/below the critical level, red) → low (at/below the low level, yellow) → ok. */
function stockStatus(p) {
  if (!p.trackStock) return "untracked";
  if (p.stockQuantityMilli <= 0) return "out";
  if (p.criticalStockThresholdMilli !== null && p.stockQuantityMilli <= p.criticalStockThresholdMilli) return "critical";
  if (p.lowStockThresholdMilli !== null && p.stockQuantityMilli <= p.lowStockThresholdMilli) return "low";
  return "ok";
}

/** The two levels must stay ordered: critical below low (each may be unset). */
function assertLevelsOrdered(lowMilli, criticalMilli) {
  if (lowMilli !== null && criticalMilli !== null && criticalMilli >= lowMilli) {
    throw new ApiError(400, "The critical level must be below the low-stock level.");
  }
}

const SQL_CRITICAL = sql`${products.stockQuantityMilli} > 0 AND ${products.criticalStockThresholdMilli} IS NOT NULL AND ${products.stockQuantityMilli} <= ${products.criticalStockThresholdMilli}`;
const SQL_LOW = sql`${products.stockQuantityMilli} > 0 AND ${products.lowStockThresholdMilli} IS NOT NULL AND ${products.stockQuantityMilli} <= ${products.lowStockThresholdMilli}
  AND NOT (${products.criticalStockThresholdMilli} IS NOT NULL AND ${products.stockQuantityMilli} <= ${products.criticalStockThresholdMilli})`;

function serializeItem(p) {
  const qty = p.stockQuantityMilli;
  return {
    productId: p.id,
    name: p.name,
    barcode: p.barcode,
    productCode: p.productCode,
    unit: p.unit,
    categoryId: p.categoryId,
    isActive: p.isActive,
    trackStock: p.trackStock,
    stockQuantity: fromMilli(qty),
    lowStockThreshold: fromMilli(p.lowStockThresholdMilli),
    criticalStockThreshold: fromMilli(p.criticalStockThresholdMilli),
    stockUpdatedAt: p.stockUpdatedAt ?? null,
    purchasePrice: oreToDkk(p.purchasePriceOre),
    salePrice: oreToDkk(p.salePriceOre),
    stockValue: p.trackStock && qty > 0 ? oreToDkk(Math.round((p.purchasePriceOre * qty) / 1000)) : 0,
    status: stockStatus(p),
  };
}

function serializeMovement(m) {
  return {
    id: m.id,
    productId: m.productId,
    productName: m.productName ?? null,
    kind: m.kind,
    quantity: fromMilli(m.quantityMilli),
    balanceAfter: fromMilli(m.balanceAfterMilli),
    unitCost: m.unitCostOre === null || m.unitCostOre === undefined ? null : oreToDkk(m.unitCostOre),
    reason: m.reason,
    transactionId: m.transactionId,
    createdByUserId: m.createdByUserId,
    createdAt: m.createdAt,
  };
}

/**
 * Applies one stock change to a product that tracks stock (others are skipped and return null).
 * Locks the product row, writes the movement, and raises a low/out-of-stock alert when the level
 * crosses the threshold on the way down. Stock may go negative: a sale is never refused because the
 * shelf count drifted; the negative figure tells the merchant to recount.
 */
export async function applyStockMovement(tx, { merchantId, productId, deltaMilli, kind, reason = null, transactionId = null, actorUserId = null, unitCostOre = null }) {
  const [p] = await tx
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.merchantId, merchantId)))
    .for("update")
    .limit(1);
  if (!p || !p.trackStock) return null;

  const before = p.stockQuantityMilli;
  const after = before + deltaMilli;
  if (Math.abs(after) > MAX_STOCK_MILLI) throw new ApiError(400, "Stock level is out of range.");

  await tx.update(products).set({ stockQuantityMilli: after, stockUpdatedAt: new Date() }).where(eq(products.id, p.id));
  // The cost at this moment (the product's buy price unless a price was given), so the bookkeeping can value sales,
  // waste and counts later at the price that applied then.
  const [movement] = await tx
    .insert(stockMovements)
    .values({ merchantId, productId: p.id, kind, quantityMilli: deltaMilli, balanceAfterMilli: after, unitCostOre: unitCostOre ?? p.purchasePriceOre ?? null, reason, transactionId, createdByUserId: actorUserId })
    .returning();

  const threshold = p.lowStockThresholdMilli;
  const critical = p.criticalStockThresholdMilli;
  const crossedOut = before > 0 && after <= 0;
  const crossedCritical = !crossedOut && critical !== null && before > critical && after <= critical;
  const crossedLow = !crossedOut && !crossedCritical && threshold !== null && before > threshold && after <= threshold;
  if (crossedOut || crossedCritical || crossedLow) {
    await createNotification(tx, {
      merchantId,
      type: crossedOut ? "out_of_stock" : crossedCritical ? "critical_stock" : "low_stock",
      severity: crossedOut || crossedCritical ? "critical" : "warning",
      title: crossedOut
        ? `${p.name} is out of stock`
        : crossedCritical
          ? `${p.name} is at the critical stock level`
          : `${p.name} is running low`,
      body: `${fromMilli(after)} ${p.unit} left.`,
      link: "/dashboard/inventory",
      data: { productId: p.id, name: p.name, unit: p.unit, quantity: fromMilli(after), threshold: fromMilli(crossedCritical ? critical : threshold) },
      dedupeKey: `stock:${movement.id}`,
    });
  }
  return { ...serializeMovement(movement), productName: p.name };
}

/**
 * Stock effect of a live sale or refund: one movement per tracked product (lines for the same
 * product are summed). Products are locked in id order so concurrent writers cannot deadlock.
 */
export async function applyReceiptStock(tx, { merchantId, lines, kind, transactionId, reason = null }) {
  const byProduct = new Map();
  for (const l of lines) {
    if (!l.productId || !l.quantityMilli) continue;
    byProduct.set(l.productId, (byProduct.get(l.productId) || 0) + l.quantityMilli);
  }
  const movements = [];
  for (const productId of [...byProduct.keys()].sort()) {
    // A sale line of +2 units takes 2 off the shelf; a refund line of -2 units puts 2 back.
    const m = await applyStockMovement(tx, { merchantId, productId, deltaMilli: -byProduct.get(productId), kind, reason, transactionId });
    if (m) movements.push(m);
  }
  return movements;
}

async function loadOwnedProduct(executor, merchantId, productId, { lock = false } = {}) {
  let q = executor
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.merchantId, merchantId), isNull(products.deletedAt)))
    .limit(1);
  if (lock) q = q.for("update");
  const [p] = await q;
  if (!p) throw new ApiError(404, "Product not found.");
  return p;
}

export async function listInventory(merchantId, { search = "", filter = "all", page = 1, limit = 50 } = {}) {
  const conditions = [eq(products.merchantId, merchantId), isNull(products.deletedAt)];
  const term = search.trim();
  if (term) {
    const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    conditions.push(or(ilike(products.name, like), ilike(products.barcode, like), ilike(products.productCode, like)));
  }
  if (filter === "tracked") conditions.push(eq(products.trackStock, true));
  if (filter === "untracked") conditions.push(eq(products.trackStock, false));
  if (filter === "out") conditions.push(eq(products.trackStock, true), sql`${products.stockQuantityMilli} <= 0`);
  if (filter === "critical") conditions.push(eq(products.trackStock, true), SQL_CRITICAL);
  if (filter === "low") conditions.push(eq(products.trackStock, true), SQL_LOW);
  const where = and(...conditions);
  const offset = (page - 1) * limit;

  const [rows, [{ total }], [summary]] = await Promise.all([
    db
      .select()
      .from(products)
      .where(where)
      // Problems first: out of stock, then low, then the rest by name.
      .orderBy(
        desc(products.trackStock),
        sql`CASE WHEN ${products.stockQuantityMilli} <= 0 THEN 0 WHEN ${SQL_CRITICAL} THEN 1 WHEN ${SQL_LOW} THEN 2 ELSE 3 END`,
        asc(products.name)
      )
      .limit(limit)
      .offset(offset),
    db.select({ total: sql`COUNT(*)::int` }).from(products).where(where),
    db
      .select({
        tracked: sql`COUNT(*) FILTER (WHERE ${products.trackStock})::int`,
        out: sql`COUNT(*) FILTER (WHERE ${products.trackStock} AND ${products.stockQuantityMilli} <= 0)::int`,
        critical: sql`COUNT(*) FILTER (WHERE ${products.trackStock} AND ${SQL_CRITICAL})::int`,
        low: sql`COUNT(*) FILTER (WHERE ${products.trackStock} AND ${SQL_LOW})::int`,
        valueOre: sql`COALESCE(SUM(CASE WHEN ${products.trackStock} AND ${products.stockQuantityMilli} > 0 THEN ROUND(${products.purchasePriceOre}::numeric * ${products.stockQuantityMilli} / 1000) ELSE 0 END), 0)::bigint`,
      })
      .from(products)
      .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt))),
  ]);

  return {
    items: rows.map(serializeItem),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    summary: { trackedCount: summary.tracked, criticalCount: summary.critical, lowCount: summary.low, outCount: summary.out, stockValue: oreToDkk(Number(summary.valueOre)) },
  };
}

/** Turns tracking on/off and sets the low-stock threshold; an opening count can be given. */
export async function updateStockSettings(merchantId, productId, { trackStock, lowStockThreshold, criticalStockThreshold, initialQuantity }, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    const p = await loadOwnedProduct(tx, merchantId, productId, { lock: true });
    const patch = {};
    if (trackStock !== undefined) patch.trackStock = trackStock;
    if (lowStockThreshold !== undefined) patch.lowStockThresholdMilli = lowStockThreshold === null ? null : toMilli(lowStockThreshold);
    if (criticalStockThreshold !== undefined) {
      patch.criticalStockThresholdMilli = criticalStockThreshold === null ? null : toMilli(criticalStockThreshold);
    }
    assertLevelsOrdered(
      patch.lowStockThresholdMilli !== undefined ? patch.lowStockThresholdMilli : p.lowStockThresholdMilli,
      patch.criticalStockThresholdMilli !== undefined ? patch.criticalStockThresholdMilli : p.criticalStockThresholdMilli
    );
    if (Object.keys(patch).length) {
      await tx.update(products).set({ ...patch, stockUpdatedAt: new Date() }).where(eq(products.id, p.id));
      await recordConfigAudit(tx, {
        merchantId,
        actorUserId,
        entityType: "product_stock_settings",
        entityId: p.id,
        action: "update",
        oldValues: {
          trackStock: p.trackStock,
          lowStockThreshold: fromMilli(p.lowStockThresholdMilli),
          criticalStockThreshold: fromMilli(p.criticalStockThresholdMilli),
        },
        newValues: {
          trackStock: patch.trackStock ?? p.trackStock,
          lowStockThreshold: fromMilli(patch.lowStockThresholdMilli !== undefined ? patch.lowStockThresholdMilli : p.lowStockThresholdMilli),
          criticalStockThreshold: fromMilli(
            patch.criticalStockThresholdMilli !== undefined ? patch.criticalStockThresholdMilli : p.criticalStockThresholdMilli
          ),
        },
      });
    }
    const tracking = patch.trackStock ?? p.trackStock;
    if (initialQuantity !== undefined && initialQuantity !== null) {
      if (!tracking) throw new ApiError(400, "Turn on stock tracking to record an opening count.");
      const delta = toMilli(initialQuantity) - p.stockQuantityMilli;
      if (delta !== 0) await applyStockMovement(tx, { merchantId, productId: p.id, deltaMilli: delta, kind: "count", reason: "Opening count", actorUserId });
    }
    const [fresh] = await tx.select().from(products).where(eq(products.id, p.id));
    return serializeItem(fresh);
  });
}

/**
 * The same stock settings for many products at once (inventory "select all"). Products are locked
 * in id order; each change is audited like a single update.
 */
export async function bulkUpdateStockSettings(merchantId, { productIds, trackStock, lowStockThreshold, criticalStockThreshold }, actorUserId = merchantId) {
  const ids = [...new Set(productIds)].sort();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(products)
      .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt), sql`${products.id} IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`))
      .orderBy(asc(products.id))
      .for("update");
    if (rows.length !== ids.length) throw new ApiError(404, "One or more products were not found.");
    const patch = {};
    if (trackStock !== undefined) patch.trackStock = trackStock;
    if (lowStockThreshold !== undefined) patch.lowStockThresholdMilli = lowStockThreshold === null ? null : toMilli(lowStockThreshold);
    if (criticalStockThreshold !== undefined) {
      patch.criticalStockThresholdMilli = criticalStockThreshold === null ? null : toMilli(criticalStockThreshold);
    }
    let updated = 0;
    for (const p of rows) {
      const changed = Object.entries(patch).some(([k, v]) => p[k] !== v);
      if (!changed) continue;
      try {
        assertLevelsOrdered(
          patch.lowStockThresholdMilli !== undefined ? patch.lowStockThresholdMilli : p.lowStockThresholdMilli,
          patch.criticalStockThresholdMilli !== undefined ? patch.criticalStockThresholdMilli : p.criticalStockThresholdMilli
        );
      } catch {
        throw new ApiError(400, `The critical level must be below the low-stock level ("${p.name}").`);
      }
      await tx.update(products).set({ ...patch, stockUpdatedAt: new Date() }).where(eq(products.id, p.id));
      await recordConfigAudit(tx, {
        merchantId,
        actorUserId,
        entityType: "product_stock_settings",
        entityId: p.id,
        action: "bulk_update",
        oldValues: {
          name: p.name,
          trackStock: p.trackStock,
          lowStockThreshold: fromMilli(p.lowStockThresholdMilli),
          criticalStockThreshold: fromMilli(p.criticalStockThresholdMilli),
        },
        newValues: {
          name: p.name,
          trackStock: patch.trackStock ?? p.trackStock,
          lowStockThreshold: fromMilli(patch.lowStockThresholdMilli !== undefined ? patch.lowStockThresholdMilli : p.lowStockThresholdMilli),
          criticalStockThreshold: fromMilli(
            patch.criticalStockThresholdMilli !== undefined ? patch.criticalStockThresholdMilli : p.criticalStockThresholdMilli
          ),
        },
      });
      updated++;
    }
    return { selected: rows.length, updated };
  });
}

/**
 * Manual stock entry: receive (+), waste (-), adjust (signed correction) or count (set the level
 * to what is on the shelf). Every entry is kept in the movement history with its reason.
 */
export async function adjustStock(
  merchantId,
  productId,
  { kind, quantity, reason, unitCost, costTaxInclusive = false, updatePurchasePrice = true },
  actorUserId = merchantId
) {
  if (!MANUAL_STOCK_KINDS.includes(kind)) throw new ApiError(400, "Unknown stock movement type.");
  if (unitCost !== undefined && kind !== "receive") throw new ApiError(400, "A buy price can only be given for goods received.");
  return db.transaction(async (tx) => {
    // A new purchase price is a catalog write: take the catalog lock before any row lock.
    const changesCatalog = kind === "receive" && unitCost !== undefined && updatePurchasePrice;
    if (changesCatalog) await lockMerchantCatalog(tx, merchantId);
    const p = await loadOwnedProduct(tx, merchantId, productId, { lock: true });
    if (!p.trackStock) throw new ApiError(409, "Turn on stock tracking for this product first.");
    const q = toMilli(quantity);
    let delta;
    if (kind === "receive") {
      if (q <= 0) throw new ApiError(400, "Received quantity must be greater than zero.");
      delta = q;
    } else if (kind === "waste") {
      if (q <= 0) throw new ApiError(400, "Wasted quantity must be greater than zero.");
      delta = -q;
    } else if (kind === "adjust") {
      if (q === 0) throw new ApiError(400, "A correction cannot be zero.");
      delta = q;
    } else {
      if (q < 0) throw new ApiError(400, "A counted quantity cannot be negative.");
      delta = q - p.stockQuantityMilli;
      if (delta === 0) {
        // Nothing changed, but the count itself is worth keeping as evidence.
        const [m] = await tx
          .insert(stockMovements)
          .values({ merchantId, productId: p.id, kind, quantityMilli: 0, balanceAfterMilli: p.stockQuantityMilli, reason: reason || null, createdByUserId: actorUserId })
          .returning();
        return { movement: { ...serializeMovement(m), productName: p.name }, item: serializeItem(p) };
      }
    }
    // Buy price is stored excl. VAT, like the product's purchase price.
    const unitCostOre =
      unitCost === undefined
        ? null
        : costTaxInclusive
          ? Math.round((unitCost * 100) / (1 + p.taxRateBps / 10000))
          : Math.round(unitCost * 100);
    const movement = await applyStockMovement(tx, { merchantId, productId: p.id, deltaMilli: delta, kind, reason: reason || null, actorUserId, unitCostOre });
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "stock_movement",
      entityId: movement.id,
      action: kind,
      oldValues: { productId: p.id, name: p.name, stockQuantity: fromMilli(p.stockQuantityMilli) },
      newValues: { productId: p.id, name: p.name, stockQuantity: movement.balanceAfter, change: movement.quantity, unitCost: movement.unitCost, reason: reason || null },
    });
    let purchasePriceUpdated = false;
    if (changesCatalog && unitCostOre !== p.purchasePriceOre) {
      const [updated] = await tx
        .update(products)
        .set({ purchasePriceOre: unitCostOre, updatedAt: new Date(), version: sql`nextval('catalog_sync_version_seq')` })
        .where(eq(products.id, p.id))
        .returning();
      await tx.insert(productChangeLogs).values({ merchantId, productId: p.id, action: "update", previousState: p, newState: updated, createdBy: actorUserId });
      await recordProductAuditAndSync(tx, { merchantId, actorUserId, productRow: updated, operation: "update", previousState: p });
      purchasePriceUpdated = true;
    }
    const [fresh] = await tx.select().from(products).where(eq(products.id, p.id));
    return { movement, item: serializeItem(fresh), purchasePriceUpdated };
  });
}

export async function listStockMovements(merchantId, { productId, page = 1, limit = 50 } = {}) {
  const where = productId
    ? and(eq(stockMovements.merchantId, merchantId), eq(stockMovements.productId, productId))
    : eq(stockMovements.merchantId, merchantId);
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: stockMovements.id,
        productId: stockMovements.productId,
        productName: products.name,
        kind: stockMovements.kind,
        quantityMilli: stockMovements.quantityMilli,
        balanceAfterMilli: stockMovements.balanceAfterMilli,
        unitCostOre: stockMovements.unitCostOre,
        reason: stockMovements.reason,
        transactionId: stockMovements.transactionId,
        createdByUserId: stockMovements.createdByUserId,
        createdAt: stockMovements.createdAt,
      })
      .from(stockMovements)
      .innerJoin(products, eq(products.id, stockMovements.productId))
      .where(where)
      .orderBy(desc(stockMovements.createdAt), desc(stockMovements.id))
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ total: sql`COUNT(*)::int` }).from(stockMovements).where(where),
  ]);
  return { items: rows.map(serializeMovement), pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}
