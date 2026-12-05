import { db } from "../config/db.js";
import { productCategories, taxes, revenueAccounts, products, branches } from "../db/schema.js";
import { eq, and, asc, isNull, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { taxRateToBps, bpsToTaxRate, serializeProduct } from "../utils/pricing.js";
import { env } from "../config/env.js";
import { recordConfigAudit } from "../utils/audit.js";
import { lockMerchantCatalog, recordPriceHistorySnapshot, recordProductAuditAndSync } from "./catalogSync.js";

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
      "Cannot delete category that still contains products. Reassign or delete those products first."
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
    return serializeTax(created);
  });
}

export async function updateTax(merchantId, taxId, patch) {
  return db.transaction(async (tx) => {
    await lockMerchantCatalog(tx, merchantId);

    const [existing] = await tx
      .select()
      .from(taxes)
      .where(and(eq(taxes.id, taxId), eq(taxes.merchantId, merchantId)))
      .limit(1);
    if (!existing) {
      throw new ApiError(404, "Tax record not found.");
    }

    if (patch.isDefault) {
      await tx.update(taxes).set({ isDefault: false }).where(eq(taxes.merchantId, merchantId));
    }
    const updates = { updatedAt: new Date() };
    if (patch.name !== undefined) updates.name = patch.name.trim();
    if (patch.code !== undefined) updates.code = patch.code?.trim() || null;
    if (patch.rate !== undefined) updates.rateBps = taxRateToBps(patch.rate);
    if (patch.validFrom !== undefined) updates.validFrom = patch.validFrom;
    if (patch.validTo !== undefined) updates.validTo = patch.validTo;
    if (patch.isDefault !== undefined) updates.isDefault = patch.isDefault;
    if (patch.isActive !== undefined) updates.isActive = patch.isActive;

    const [updated] = await tx
      .update(taxes)
      .set(updates)
      .where(and(eq(taxes.id, taxId), eq(taxes.merchantId, merchantId)))
      .returning();

    // Products store their effective VAT rate; keep linked products in step with the tax record
    // so POS prices and VAT calculations change when the rate changes.
    if (updated.rateBps !== existing.rateBps) {
      const linked = await tx
        .select()
        .from(products)
        .where(and(eq(products.merchantId, merchantId), eq(products.taxId, taxId), isNull(products.deletedAt)));

      for (const prev of linked) {
        const [productRow] = await tx
          .update(products)
          .set({
            taxRateBps: updated.rateBps,
            updatedAt: new Date(),
            version: sql`nextval('catalog_sync_version_seq')`,
          })
          .where(eq(products.id, prev.id))
          .returning();
        await recordPriceHistorySnapshot(tx, merchantId, productRow);
        await recordProductAuditAndSync(tx, {
          merchantId,
          actorUserId: merchantId,
          productRow,
          operation: "update",
          previousState: prev,
        });
      }
    }

    await recordConfigAudit(tx, {
      merchantId,
      entityType: "tax",
      entityId: taxId,
      action: "update",
      oldValues: existing,
      newValues: updated,
    });

    return serializeTax(updated);
  });
}

export async function deleteTax(merchantId, taxId) {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: taxes.id })
      .from(taxes)
      .where(and(eq(taxes.id, taxId), eq(taxes.merchantId, merchantId)))
      .limit(1);

    if (!existing) {
      throw new ApiError(404, "Tax record not found.");
    }

    await lockMerchantCatalog(tx, merchantId);
    await tx
      .update(products)
      .set({
        taxId: null,
        updatedAt: new Date(),
        version: sql`nextval('catalog_sync_version_seq')`,
      })
      .where(and(eq(products.merchantId, merchantId), eq(products.taxId, taxId)));

    await tx.delete(taxes).where(and(eq(taxes.id, taxId), eq(taxes.merchantId, merchantId)));
    await recordConfigAudit(tx, { merchantId, entityType: "tax", entityId: taxId, action: "delete" });

    return { deleted: true, id: taxId };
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

export async function updateRevenueAccount(merchantId, accountId, patch) {
  return db.transaction(async (tx) => {
    if (patch.isDefault) {
      await tx
        .update(revenueAccounts)
        .set({ isDefault: false })
        .where(eq(revenueAccounts.merchantId, merchantId));
    }
    const updates = { updatedAt: new Date() };
    if (patch.code !== undefined) updates.code = patch.code.trim();
    if (patch.name !== undefined) updates.name = patch.name.trim();
    if (patch.isDefault !== undefined) updates.isDefault = patch.isDefault;
    if (patch.isActive !== undefined) updates.isActive = patch.isActive;

    const [updated] = await tx
      .update(revenueAccounts)
      .set(updates)
      .where(and(eq(revenueAccounts.id, accountId), eq(revenueAccounts.merchantId, merchantId)))
      .returning();

    if (!updated) {
      throw new ApiError(404, "Revenue account not found.");
    }
    await recordConfigAudit(tx, {
      merchantId,
      entityType: "revenue_account",
      entityId: updated.id,
      action: "update",
      newValues: updated,
    });
    return updated;
  });
}

export async function deleteRevenueAccount(merchantId, accountId) {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: revenueAccounts.id })
      .from(revenueAccounts)
      .where(and(eq(revenueAccounts.id, accountId), eq(revenueAccounts.merchantId, merchantId)))
      .limit(1);

    if (!existing) {
      throw new ApiError(404, "Revenue account not found.");
    }

    await lockMerchantCatalog(tx, merchantId);
    await tx
      .update(products)
      .set({
        revenueAccountId: null,
        updatedAt: new Date(),
        version: sql`nextval('catalog_sync_version_seq')`,
      })
      .where(and(eq(products.merchantId, merchantId), eq(products.revenueAccountId, accountId)));

    await tx
      .delete(revenueAccounts)
      .where(and(eq(revenueAccounts.id, accountId), eq(revenueAccounts.merchantId, merchantId)));

    await recordConfigAudit(tx, { merchantId, entityType: "revenue_account", entityId: accountId, action: "delete" });

    return { deleted: true, id: accountId };
  });
}
