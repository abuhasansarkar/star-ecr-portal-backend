import { db } from "../config/db.js";
import { productCategories, taxes, revenueAccounts, products, branches } from "../db/schema.js";
import { eq, and, asc, isNull, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { taxRateToBps, bpsToTaxRate, serializeProduct } from "../utils/pricing.js";
import { env } from "../config/env.js";
import { recordConfigAudit } from "../utils/audit.js";
import { lockMerchantCatalog } from "./catalogSync.js";
import { recordSkatTaxChange } from "./skat.service.js";

function toSlug(name) {
  return name
    .trim()
    .toLowerCase()
    .replace(/æ/g, "ae")
    .replace(/ø/g, "oe")
    .replace(/å/g, "aa")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "category";
}

function serializeTax(row) {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    rate: bpsToTaxRate(row.rateBps),
    validFrom: row.validFrom || null,
    validTo: row.validTo || null,
    isDefault: row.isDefault,
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Ensures new merchants have standard Danish VAT rates and default revenue accounts.
 */
export async function ensureDefaultCatalogMeta(merchantId) {
  const [existingTaxes, existingAccounts] = await Promise.all([
    db.select({ id: taxes.id }).from(taxes).where(eq(taxes.merchantId, merchantId)).limit(1),
    db
      .select({ id: revenueAccounts.id })
      .from(revenueAccounts)
      .where(eq(revenueAccounts.merchantId, merchantId))
      .limit(1),
  ]);

  if (existingTaxes.length === 0) {
    await db
      .insert(taxes)
      .values([
        {
          merchantId,
          name: "Standard Moms 25%",
          code: "MOMS25",
          rateBps: env.DEFAULT_VAT_RATE_BPS,
          isDefault: true,
          isActive: true,
        },
        {
          merchantId,
          name: "Zero VAT 0%",
          code: "MOMS0",
          rateBps: 0,
          isDefault: false,
          isActive: true,
        },
      ])
      .onConflictDoNothing();
  }

  if (existingAccounts.length === 0) {
    await db
      .insert(revenueAccounts)
      .values([
        {
          merchantId,
          code: "1010",
          name: "Salg af varer og ydelser",
          isDefault: true,
          isActive: true,
        },
        {
          merchantId,
          code: "1020",
          name: "Salg af ydelser",
          isDefault: false,
          isActive: true,
        },
      ])
      .onConflictDoNothing();
  }
}

// ---------------- Categories ----------------

export async function listCategories(
  merchantId,
  { includeProducts = false, includeInactive = false } = {}
) {
  const catConditions = [eq(productCategories.merchantId, merchantId)];
  if (!includeInactive) {
    catConditions.push(eq(productCategories.isActive, true));
  }

  const rows = await db
    .select({
      id: productCategories.id,
      branchId: productCategories.branchId,
      categoryCode: productCategories.categoryCode,
      name: productCategories.name,
      slug: productCategories.slug,
      icon: productCategories.icon,
      sequence: productCategories.sequence,
      isActive: productCategories.isActive,
      createdAt: productCategories.createdAt,
      updatedAt: productCategories.updatedAt,
      productCount: sql`COALESCE(COUNT(${products.id}) FILTER (WHERE ${products.deletedAt} IS NULL AND ${products.isActive} = true), 0)::int`,
    })
    .from(productCategories)
    .leftJoin(products, eq(products.categoryId, productCategories.id))
    .where(and(...catConditions))
    .groupBy(productCategories.id)
    .orderBy(asc(productCategories.sequence), asc(productCategories.name));

  if (!includeProducts) {
    return rows;
  }

  const prodConditions = [eq(products.merchantId, merchantId), isNull(products.deletedAt)];
  if (!includeInactive) {
    prodConditions.push(eq(products.isActive, true));
  }

  const productRows = await db
    .select({
      product: products,
      tax: taxes,
      revenueAccount: revenueAccounts,
    })
    .from(products)
    .leftJoin(taxes, eq(products.taxId, taxes.id))
    .leftJoin(revenueAccounts, eq(products.revenueAccountId, revenueAccounts.id))
    .where(and(...prodConditions))
    .orderBy(asc(products.sequence), asc(products.createdAt));

  const byCategory = new Map();
  for (const row of productRows) {
    const serialized = serializeProduct({
      ...row.product,
      tax: row.tax?.id
        ? { id: row.tax.id, name: row.tax.name, code: row.tax.code, rate: bpsToTaxRate(row.tax.rateBps) }
        : null,
      revenueAccount: row.revenueAccount?.id
        ? { id: row.revenueAccount.id, code: row.revenueAccount.code, name: row.revenueAccount.name }
        : null,
    });
    const list = byCategory.get(row.product.categoryId) || [];
    list.push(serialized);
    byCategory.set(row.product.categoryId, list);
  }

  return rows.map((cat) => ({
    ...cat,
    products: byCategory.get(cat.id) || [],
  }));
}

export async function createCategory(
  merchantId,
  { branchId = null, categoryCode = null, name, icon = null, sequence = 0, isActive = true }
) {
  if (branchId) {
    const [b] = await db
      .select({ id: branches.id })
      .from(branches)
      .where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId)))
      .limit(1);
    if (!b) throw new ApiError(404, "Selected branch does not exist for this merchant.");
  }

  const cleanName = name.trim();
  const slug = toSlug(cleanName);

  const [created] = await db
    .insert(productCategories)
    .values({
      merchantId,
      branchId,
      categoryCode: categoryCode?.trim() || null,
      name: cleanName,
      slug,
      icon,
      sequence,
      isActive,
    })
    .returning();

  await recordConfigAudit(db, {
    merchantId,
    entityType: "category",
    entityId: created.id,
    action: "create",
    newValues: created,
  });

  return { ...created, productCount: 0 };
}

export async function updateCategory(merchantId, categoryId, patch) {
  if (patch.branchId) {
    const [b] = await db
      .select({ id: branches.id })
      .from(branches)
      .where(and(eq(branches.id, patch.branchId), eq(branches.merchantId, merchantId)))
      .limit(1);
    if (!b) throw new ApiError(404, "Selected branch does not exist for this merchant.");
  }

  const updates = { updatedAt: new Date() };
  if (patch.branchId !== undefined) updates.branchId = patch.branchId;
  if (patch.categoryCode !== undefined) updates.categoryCode = patch.categoryCode?.trim() || null;
  if (patch.name !== undefined) {
    updates.name = patch.name.trim();
    updates.slug = toSlug(updates.name);
  }
  if (patch.icon !== undefined) updates.icon = patch.icon;
  if (patch.sequence !== undefined) updates.sequence = patch.sequence;
  if (patch.isActive !== undefined) updates.isActive = patch.isActive;

  const [updated] = await db
    .update(productCategories)
    .set(updates)
    .where(and(eq(productCategories.id, categoryId), eq(productCategories.merchantId, merchantId)))
    .returning();

  if (!updated) {
    throw new ApiError(404, "Category not found.");
  }

  await recordConfigAudit(db, {
    merchantId,
    entityType: "category",
    entityId: updated.id,
    action: "update",
    newValues: { ...patch, id: updated.id },
  });

  return updated;
}

export async function deleteCategory(merchantId, categoryId) {
  const existing = await db
    .select({ id: productCategories.id })
    .from(productCategories)
    .where(and(eq(productCategories.id, categoryId), eq(productCategories.merchantId, merchantId)))
    .limit(1);

  if (!existing.length) {
    throw new ApiError(404, "Category not found.");
  }

  const linkedProducts = await db
    .select({ id: products.id })
    .from(products)
    .where(
      and(
        eq(products.merchantId, merchantId),
        eq(products.categoryId, categoryId),
        isNull(products.deletedAt)
      )
    )
    .limit(1);

  if (linkedProducts.length > 0) {
    throw new ApiError(
      409,
      "Cannot delete a category that still contains products. Move those products to another category first."
    );
  }

  const [tombstoneRef] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.merchantId, merchantId), eq(products.categoryId, categoryId)))
    .limit(1);

  if (tombstoneRef) {
    // Deleted products are kept as sync tombstones and still reference this category,
    // so archive it instead: hide it and free its name/slug for reuse.
    const suffix = categoryId.slice(0, 8);
    const [archived] = await db
      .update(productCategories)
      .set({
        isActive: false,
        name: sql`LEFT(${productCategories.name}, 100) || ' (archived ' || ${suffix} || ')'`,
        slug: sql`LEFT(${productCategories.slug}, 100) || '-archived-' || ${suffix}`,
        updatedAt: new Date(),
      })
      .where(and(eq(productCategories.id, categoryId), eq(productCategories.merchantId, merchantId)))
      .returning();
    await recordConfigAudit(db, {
      merchantId,
      entityType: "category",
      entityId: categoryId,
      action: "archive",
      newValues: archived,
    });
    return { deleted: true, archived: true, id: categoryId };
  }

  await db
    .delete(productCategories)
    .where(and(eq(productCategories.id, categoryId), eq(productCategories.merchantId, merchantId)));

  await recordConfigAudit(db, { merchantId, entityType: "category", entityId: categoryId, action: "delete" });

  return { deleted: true, id: categoryId };
}

// ---------------- Taxes ----------------

export async function listTaxes(merchantId) {
  await ensureDefaultCatalogMeta(merchantId);
  const rows = await db
    .select()
    .from(taxes)
    .where(eq(taxes.merchantId, merchantId))
    .orderBy(asc(taxes.rateBps), asc(taxes.name));
  return rows.map(serializeTax);
}

export async function createTax(
  merchantId,
  { name, code = null, rate, validFrom = null, validTo = null, isDefault = false, isActive = true }
) {
  const rateBps = taxRateToBps(rate);
  if (isDefault && !isActive) throw new ApiError(400, "An inactive VAT rate cannot be the default.");
  return db.transaction(async (tx) => {
    if (isDefault) {
      await tx.update(taxes).set({ isDefault: false }).where(eq(taxes.merchantId, merchantId));
    }
    const [created] = await tx
      .insert(taxes)
      .values({
        merchantId,
        name: name.trim(),
        code: code?.trim() || null,
        rateBps,
        validFrom,
        validTo,
        isDefault,
        isActive,
      })
      .returning();
    await recordConfigAudit(tx, {
      merchantId,
      entityType: "tax",
      entityId: created.id,
      action: "create",
      newValues: created,
    });
    await recordSkatTaxChange(tx, merchantId, "create", created);
    return serializeTax(created);
  });
}

/**
 * Taxes are create-only: name, code and rate are fixed once created (they are printed on past
 * receipts and in SAF-T). Only the default flag and active status can change, and there must
 * always be one active default.
 */
async function applyDefaultActive(tx, { table, merchantId, id, patch, existing, label }) {
  const nextActive = patch.isActive !== undefined ? patch.isActive : existing.isActive;
  const nextDefault = patch.isDefault !== undefined ? patch.isDefault : existing.isDefault;
  if (existing.isDefault && patch.isDefault === false) {
    throw new ApiError(409, `There must be a default ${label}. Set another one as default instead.`);
  }
  if (nextDefault && !nextActive) {
    throw new ApiError(
      409,
      existing.isDefault
        ? `This is the default ${label}. Set another one as default before deactivating it.`
        : `An inactive ${label} cannot be the default. Activate it first.`
    );
  }
  if (patch.isDefault === true && !existing.isDefault) {
    await tx.update(table).set({ isDefault: false, updatedAt: new Date() }).where(eq(table.merchantId, merchantId));
  }
  const updates = { updatedAt: new Date() };
  if (patch.isDefault !== undefined) updates.isDefault = patch.isDefault;
  if (patch.isActive !== undefined) updates.isActive = patch.isActive;
  const [updated] = await tx
    .update(table)
    .set(updates)
    .where(and(eq(table.id, id), eq(table.merchantId, merchantId)))
    .returning();
  return updated;
}

export async function updateTax(merchantId, taxId, patch, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    const [existing] = await tx
      .select()
      .from(taxes)
      .where(and(eq(taxes.id, taxId), eq(taxes.merchantId, merchantId)))
      .limit(1);
    if (!existing) throw new ApiError(404, "Tax record not found.");

    const updated = await applyDefaultActive(tx, { table: taxes, merchantId, id: taxId, patch, existing, label: "VAT rate" });
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "tax",
      entityId: taxId,
      action: "update",
      oldValues: { isDefault: existing.isDefault, isActive: existing.isActive },
      newValues: { isDefault: updated.isDefault, isActive: updated.isActive },
    });
    await recordSkatTaxChange(tx, merchantId, "update", updated);
    return serializeTax(updated);
  });
}

// ---------------- Revenue Accounts ----------------

export async function listRevenueAccounts(merchantId) {
  await ensureDefaultCatalogMeta(merchantId);
  return db
    .select()
    .from(revenueAccounts)
    .where(eq(revenueAccounts.merchantId, merchantId))
    .orderBy(asc(revenueAccounts.code));
}

export async function createRevenueAccount(merchantId, { code, name, isDefault = false, isActive = true }) {
  if (isDefault && !isActive) throw new ApiError(400, "An inactive revenue account cannot be the default.");
  return db.transaction(async (tx) => {
    if (isDefault) {
      await tx
        .update(revenueAccounts)
        .set({ isDefault: false })
        .where(eq(revenueAccounts.merchantId, merchantId));
    }
    const [created] = await tx
      .insert(revenueAccounts)
      .values({
        merchantId,
        code: code.trim(),
        name: name.trim(),
        isDefault,
        isActive,
      })
      .returning();
    await recordConfigAudit(tx, {
      merchantId,
      entityType: "revenue_account",
      entityId: created.id,
      action: "create",
      newValues: created,
    });
    return created;
  });
}

export async function updateRevenueAccount(merchantId, accountId, patch, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);
    const [existing] = await tx
      .select()
      .from(revenueAccounts)
      .where(and(eq(revenueAccounts.id, accountId), eq(revenueAccounts.merchantId, merchantId)))
      .limit(1);
    if (!existing) throw new ApiError(404, "Revenue account not found.");

    const updated = await applyDefaultActive(tx, {
      table: revenueAccounts,
      merchantId,
      id: accountId,
      patch,
      existing,
      label: "revenue account",
    });
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "revenue_account",
      entityId: accountId,
      action: "update",
      oldValues: { isDefault: existing.isDefault, isActive: existing.isActive },
      newValues: { isDefault: updated.isDefault, isActive: updated.isActive },
    });
    return updated;
  });
}
