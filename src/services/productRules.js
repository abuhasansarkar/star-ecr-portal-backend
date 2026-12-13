/**
 * Catalog rules shared by single edits, batch create, bulk updates, import and undo.
 * Every function expects to run inside a transaction that holds lockMerchantCatalog.
 */
import { and, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { products, productCategories, transactionLines } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { MAX_SEQUENCE } from "../utils/pricing.js";

export const TAX_CHANGE_NEEDS_Z_REPORT = "TAX_CHANGE_NEEDS_Z_REPORT";
export const SEQUENCE_TAKEN = "SEQUENCE_TAKEN";

function rowsOf(result) {
  return result?.rows ?? result ?? [];
}

/**
 * Next sequence number: highest used + 1 across all of the merchant's products (not deleted).
 * When that would pass 9999, the lowest unused number is taken instead.
 */
export async function nextSequence(tx, merchantId) {
  const [row] = await tx
    .select({ maxSeq: sql`COALESCE(MAX(${products.sequence}), 0)::int` })
    .from(products)
    .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt)));
  const next = (row?.maxSeq || 0) + 1;
  if (next <= MAX_SEQUENCE) return next;
  const [gap] = rowsOf(
    await tx.execute(sql`
      SELECT s::int AS seq FROM generate_series(1, ${MAX_SEQUENCE}) s
      WHERE NOT EXISTS (
        SELECT 1 FROM products p
        WHERE p.merchant_id = ${merchantId} AND p.deleted_at IS NULL AND p.sequence = s
      )
      ORDER BY s LIMIT 1`)
  );
  if (!gap) throw new ApiError(409, "There is no free sequence number left (1-9999).");
  return gap.seq;
}

/** The product (other than exceptId) that already uses this sequence, if any. */
export async function sequenceHolder(tx, merchantId, sequence, exceptId = null) {
  const conditions = [eq(products.merchantId, merchantId), eq(products.sequence, sequence), isNull(products.deletedAt)];
  if (exceptId) conditions.push(ne(products.id, exceptId));
  const [holder] = await tx
    .select({ id: products.id, name: products.name, categoryName: productCategories.name })
    .from(products)
    .leftJoin(productCategories, eq(productCategories.id, products.categoryId))
    .where(and(...conditions))
    .limit(1);
  return holder || null;
}

/** Sequence numbers are unique across all of the merchant's products: 409 when one already has it. */
export async function assertSequenceFree(tx, merchantId, sequence, exceptId = null) {
  const holder = await sequenceHolder(tx, merchantId, sequence, exceptId);
  if (!holder) return;
  const where = holder.categoryName ? ` in "${holder.categoryName}"` : "";
  throw new ApiError(409, `Sequence ${sequence} is already used by "${holder.name}"${where}. Choose another sequence.`, [
    { code: SEQUENCE_TAKEN, sequence, productId: holder.id, productName: holder.name },
  ]);
}

/** Products that were ever on a receipt (training included) cannot be removed again, e.g. by undo. */
export async function assertNeverSold(tx, productId) {
  const [line] = await tx
    .select({ id: transactionLines.id })
    .from(transactionLines)
    .where(eq(transactionLines.productId, productId))
    .limit(1);
  if (line) {
    throw new ApiError(409, "This product has already been sold, so it can't be removed. Deactivate it instead (Active = off).");
  }
}

/**
 * Undo restores earlier product states. It must not break the catalog rules: no two products with
 * the same sequence, and no VAT change while a sold product's period is open.
 * `previousStates` are stored product rows (id, categoryId, sequence, taxRateBps, name).
 */
export async function assertUndoKeepsRules(tx, merchantId, previousStates) {
  const states = previousStates.filter((p) => p?.id);
  if (!states.length) return;
  const ids = states.map((p) => p.id);
  const current = await tx
    .select()
    .from(products)
    .where(and(eq(products.merchantId, merchantId), inArray(products.id, ids)));
  const currentById = new Map(current.map((r) => [r.id, r]));

  const wanted = new Set();
  for (const prev of states) {
    const key = prev.sequence;
    if (wanted.has(key)) throw new ApiError(409, "Undo would give two products the same sequence.");
    wanted.add(key);
    // Products restored together may swap numbers, so only products outside the undo can block.
    const [holder] = await tx
      .select({ name: products.name })
      .from(products)
      .where(
        and(
          eq(products.merchantId, merchantId),
          eq(products.sequence, prev.sequence),
          isNull(products.deletedAt),
          notInArray(products.id, ids)
        )
      )
      .limit(1);
    if (holder) {
      throw new ApiError(409, `Undo is not possible: sequence ${prev.sequence} is now used by "${holder.name}".`);
    }
  }

  for (const prev of states) {
    const now = currentById.get(prev.id);
    if (now && prev.taxRateBps !== undefined && prev.taxRateBps !== now.taxRateBps) {
      await assertTaxChangeAllowed(tx, merchantId, [now], prev.taxRateBps);
    }
  }
}

/**
 * Live (non-training) sales of the product that no Z-report has closed yet, per register scope.
 * A scope is a register (device) or the portal web terminal; it is open above its latest Z watermark.
 */
export async function openSalesScopes(tx, merchantId, productIds) {
  if (!productIds.length) return [];
  const ids = sql.join(productIds.map((id) => sql`${id}`), sql`, `);
  return rowsOf(
    await tx.execute(sql`
      SELECT DISTINCT l.product_id AS product_id, COALESCE(t.device_id::text, 'web') AS scope_key,
        r.name AS register_name, r.terminal_id AS terminal_id
      FROM transaction_lines l
      JOIN pos_transactions t ON t.id = l.transaction_id
      LEFT JOIN pos_registers r ON r.id = t.device_id
      WHERE t.merchant_id = ${merchantId} AND NOT t.is_training AND l.product_id IN (${ids})
        AND t.receipt_number > COALESCE((
          SELECT MAX(z.receipt_watermark) FROM z_reports z
          WHERE z.merchant_id = t.merchant_id AND z.scope_key = COALESCE(t.device_id::text, 'web')
        ), 0)`)
  );
}

/**
 * Changing the VAT rate of a product that was sold since the last Z-report would mix two rates in
 * one period's VAT totals. Refuse it (409, code TAX_CHANGE_NEEDS_Z_REPORT) until a Z-report closes
 * the open period on every register where it was sold.
 */
export async function assertTaxChangeAllowed(tx, merchantId, rows, newTaxRateBps) {
  const changing = rows.filter((r) => r.taxRateBps !== newTaxRateBps);
  if (!changing.length) return;
  const open = await openSalesScopes(tx, merchantId, changing.map((r) => r.id));
  if (!open.length) return;
  const byId = new Map(changing.map((r) => [r.id, r]));
  const soldIds = [...new Set(open.map((o) => o.product_id))];
  const first = byId.get(soldIds[0]);
  const currentTax = `MOMS${first.taxRateBps / 100}`;
  const registers = [...new Map(open.map((o) => [o.scope_key, {
    scopeKey: o.scope_key,
    deviceId: o.scope_key === "web" ? null : o.scope_key,
    name: o.scope_key === "web" ? "Portal web terminal" : `${o.terminal_id} (${o.register_name})`,
  }])).values()];
  const names = soldIds.map((id) => `"${byId.get(id).name}"`).join(", ");
  throw new ApiError(
    409,
    `Run a Z-report before changing the tax rate: ${names} has already been sold during the current open period (${currentTax}).`,
    [{ code: TAX_CHANGE_NEEDS_Z_REPORT, currentTax, productIds: soldIds, registers }]
  );
}
