import { and, eq, isNull, sql } from "drizzle-orm";
import { productPriceHistory, syncOutboundQueue } from "../db/schema.js";
import { calculateProductMetrics } from "../utils/pricing.js";
import { recordConfigAudit } from "../utils/audit.js";
import { localDateString } from "../utils/localDate.js";

/**
 * Serializes catalog writes per merchant for the rest of the transaction.
 *
 * Product `version` values come from a global sequence. Without serialization, two concurrent
 * transactions can commit out of version order, and a POS that synced in between would skip the
 * lower version forever. Holding this lock makes commit order equal version order per merchant.
 * Must be called inside a transaction, before any product row is written.
 */
export async function lockMerchantCatalog(tx, merchantId) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('catalog:' || ${merchantId}))`);
}

export async function recordPriceHistorySnapshot(tx, merchantId, productRow) {
  const today = localDateString();
  const metrics = calculateProductMetrics({
    salePriceOre: productRow.salePriceOre,
    purchasePriceOre: productRow.purchasePriceOre,
    taxRateBps: productRow.taxRateBps,
    isTaxInclusive: productRow.isTaxInclusive,
  });

  await tx
    .update(productPriceHistory)
    .set({ validTo: today })
    .where(
      and(
        eq(productPriceHistory.merchantId, merchantId),
        eq(productPriceHistory.productId, productRow.id),
        isNull(productPriceHistory.validTo)
      )
    );

  await tx.insert(productPriceHistory).values({
    merchantId,
    productId: productRow.id,
    validFrom: today,
    validTo: null,
    priceExVatOre: metrics.netPriceOre,
    priceInclVatOre: metrics.grossPriceOre,
  });
}

export async function recordProductAuditAndSync(
  tx,
  { merchantId, actorUserId, productRow, operation, previousState = null }
) {
  await recordConfigAudit(tx, {
    merchantId,
    actorUserId,
    entityType: "product",
    entityId: productRow.id,
    action: operation,
    oldValues: previousState,
    newValues: productRow,
  });

  await tx.insert(syncOutboundQueue).values({
    merchantId,
    entityType: "product",
    entityId: productRow.id,
    operation,
    payload: JSON.stringify(productRow),
    status: "pending",
  });
}
