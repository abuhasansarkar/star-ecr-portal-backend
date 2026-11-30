import { db } from "../config/db.js";
import {
  productCategories,
  products,
  taxes,
  revenueAccounts,
  branches,
  posRegisters,
  posTransactions,
} from "../db/schema.js";
import { eq, and, isNull } from "drizzle-orm";
import { env } from "../config/env.js";
import { ensureDefaultCatalogMeta } from "./catalogMeta.service.js";
import {
  ensureDefaultBranch,
  ensureDefaultRoles,
  ensureDefaultPaymentMethods,
  listPosRoles,
  listStaffAccounts,
  createStaffAccount,
  openShift,
  closeShift,
} from "./branch.service.js";
import { recordRegisterHeartbeat } from "./register.service.js";
import { createProductsInCategory } from "./product.service.js";
import { createPosTransaction } from "./transaction.service.js";

const DEMO_CATEGORIES = [
  {
    name: "Coffee & Tea",
    categoryCode: "BEV",
    icon: "coffee",
    sequence: 1,
    products: [
      {
        barcode: "1001",
        productCode: "CAP01",
        name: "Cappuccino",
        unit: "cup",
        description: "Double espresso, steamed oat milk",
        salePrice: 45.0,
        purchasePrice: 9.5,
        isTaxInclusive: true,
        isStarred: true,
      },
      {
        barcode: "1003",
        productCode: "COR01",
        name: "Cortado Spanish Roast",
        unit: "cup",
        description: "1:1 espresso & warm textured milk",
        salePrice: 35.0,
        purchasePrice: 5.8,
        isTaxInclusive: true,
        isStarred: true,
      },
      {
        barcode: "1007",
        productCode: "BAT01",
        name: "Batch Brew Coffee Large",
        unit: "cup",
        description: "Ethiopian Yirgacheffe light roast",
        salePrice: 30.0,
        purchasePrice: 4.2,
        isTaxInclusive: true,
        isStarred: true,
      },
      {
        barcode: "1008",
        productCode: "MAT01",
        name: "Matcha Oat Latte",
        unit: "cup",
        description: "Ceremonial Uji matcha, steamed oat milk",
        salePrice: 48.0,
        purchasePrice: 11.0,
        isTaxInclusive: true,
        isStarred: false,
      },
    ],
  },
  {
    name: "Bakery & Pastries",
    categoryCode: "BAK",
    icon: "croissant",
    sequence: 2,
    products: [
      {
        barcode: "1002",
        productCode: "SRD01",
        name: "Sourdough Roll w/ Aged Cheese",
        unit: "pcs",
        description: "Organic butter & mature Vesterhavsost",
        salePrice: 38.0,
        purchasePrice: 7.2,
        isTaxInclusive: true,
        isStarred: false,
      },
      {
        barcode: "1005",
        productCode: "CRO01",
        name: "French Butter Croissant",
        unit: "pcs",
        description: "Normandy butter, flaky & freshly baked",
        salePrice: 26.0,
        purchasePrice: 4.9,
        isTaxInclusive: true,
        isStarred: true,
      },
      {
        barcode: "1009",
        productCode: "KAR01",
        name: "Cardamom Bun",
        unit: "pcs",
        description: "Freshly baked sourdough kardemommesnurre",
        salePrice: 32.0,
        purchasePrice: 6.5,
        isTaxInclusive: true,
        isStarred: true,
      },
    ],
  },
  {
    name: "Cold Drinks",
    categoryCode: "CLD",
    icon: "drink",
    sequence: 3,
    products: [
      {
        barcode: "1004",
        productCode: "CCZ01",
        name: "Coca Cola Zero 33cl Glass",
        unit: "bottle",
        description: "Chilled 33cl glass bottle",
        salePrice: 28.0,
        purchasePrice: 6.1,
        isTaxInclusive: true,
        isStarred: false,
      },
      {
        barcode: "100001",
        productCode: "COK01",
        name: "coke",
        unit: "can",
        description: "coca cola",
        salePrice: 10.0,
        purchasePrice: 8.0,
        isTaxInclusive: true,
        isStarred: false,
      },
      {
        barcode: "1010",
        productCode: "ELD01",
        name: "Sparkling Elderflower Soda",
        unit: "bottle",
        description: "Organic Danish hyldeblomst 275ml",
        salePrice: 34.0,
        purchasePrice: 7.5,
        isTaxInclusive: true,
        isStarred: false,
      },
    ],
  },
  {
    name: "Lunch & Food",
    categoryCode: "FOD",
    icon: "utensils",
    sequence: 4,
    products: [
      {
        barcode: "1006",
        productCode: "AVO01",
        name: "Avocado Toast w/ Poached Egg",
        unit: "plate",
        description: "Chili flakes, toasted seeds, sourdough",
        salePrice: 85.0,
        purchasePrice: 18.0,
        isTaxInclusive: true,
        isStarred: false,
      },
      {
        barcode: "1011",
        productCode: "SAL01",
        name: "Smoked Salmon Rye Sandwich",
        unit: "plate",
        description: "Rye bread, dill cream cheese, capers",
        salePrice: 95.0,
        purchasePrice: 24.0,
        isTaxInclusive: true,
        isStarred: true,
      },
      {
        barcode: "1012",
        productCode: "YOG01",
        name: "Greek Yogurt & Granola Bowl",
        unit: "bowl",
        description: "Honey roasted oats & seasonal berries",
        salePrice: 65.0,
        purchasePrice: 14.5,
        isTaxInclusive: true,
        isStarred: false,
      },
    ],
  },
];

function slugify(name) {
  return name
    .trim()
    .toLowerCase()
    .replace(/æ/g, "ae")
    .replace(/ø/g, "oe")
    .replace(/å/g, "aa")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Idempotently seeds demo branch, registers, staff, categories, products, shift & transactions for a merchant.
 */
export async function seedDemoDataForMerchant(merchantId) {
  await Promise.all([
    ensureDefaultCatalogMeta(merchantId),
    ensureDefaultBranch(merchantId),
    ensureDefaultRoles(merchantId),
    ensureDefaultPaymentMethods(merchantId),
  ]);

  const [branchRows, taxRows, revRows] = await Promise.all([
    db.select().from(branches).where(eq(branches.merchantId, merchantId)).limit(1),
    db.select().from(taxes).where(eq(taxes.merchantId, merchantId)),
    db.select().from(revenueAccounts).where(eq(revenueAccounts.merchantId, merchantId)),
  ]);

  const mainBranch = branchRows[0];
  const defaultTax = taxRows.find((t) => t.isDefault) || taxRows[0];
  const defaultRev = revRows.find((r) => r.isDefault) || revRows[0];

  // Ensure demo POS staff account
  const existingStaff = await listStaffAccounts(merchantId);
  let cashierStaff = existingStaff.find((s) => s.username === "cashier1");
  if (!cashierStaff) {
    const roles = await listPosRoles(merchantId);
    const cashierRole = roles.find((r) => r.name === "cashier") || roles[0];
    cashierStaff = await createStaffAccount(merchantId, {
      branchId: mainBranch?.id || null,
      roleId: cashierRole?.id || null,
      username: "cashier1",
      password: "pin1234",
      active: true,
    });
  }

  // Ensure 3 POS registers synced
  const existingProducts = await db
    .select({ id: products.id, barcode: products.barcode, version: products.version })
    .from(products)
    .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt)));

  const existingBarcodes = new Set(existingProducts.map((p) => p.barcode));
  const existingCats = await db
    .select()
    .from(productCategories)
    .where(eq(productCategories.merchantId, merchantId));
  const catBySlug = new Map(existingCats.map((c) => [c.slug, c]));

  let categoriesCreated = 0;
  let productsCreated = 0;
  const seededProductIds = [];

  for (const catDef of DEMO_CATEGORIES) {
    const slug = slugify(catDef.name);
    let category = catBySlug.get(slug);

    if (!category) {
      const [insertedCat] = await db
        .insert(productCategories)
        .values({
          merchantId,
          branchId: mainBranch?.id || null,
          categoryCode: catDef.categoryCode,
          name: catDef.name,
          slug,
          icon: catDef.icon,
          sequence: catDef.sequence,
          isActive: true,
        })
        .returning();
      category = insertedCat;
      catBySlug.set(slug, category);
      categoriesCreated++;
    }

    const toCreate = catDef.products
      .filter((p) => !existingBarcodes.has(p.barcode))
      .map((p) => ({
        ...p,
        branchId: mainBranch?.id || null,
        taxId: defaultTax?.id || null,
        revenueAccountId: defaultRev?.id || null,
      }));

    if (toCreate.length > 0) {
      const createdList = await createProductsInCategory(merchantId, category.id, toCreate, merchantId);
      productsCreated += createdList.length;
      for (const item of createdList) {
        existingBarcodes.add(item.barcode);
        seededProductIds.push(item.id);
      }
    }
  }

  // Find latest catalog version for register sync
  const allProductsAfter = await db
    .select({ id: products.id, barcode: products.barcode, version: products.version })
    .from(products)
    .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt)));

  const latestVersion = allProductsAfter.reduce((max, p) => Math.max(max, p.version), 0);

  const registerDefs = [
    { terminalId: "POS-TERM-01", name: "Counter 1", serialNumber: "SN-SP-1001", model: "StarPay-T1" },
    { terminalId: "POS-TERM-02", name: "Counter 2", serialNumber: "SN-SP-1002", model: "StarPay-T1" },
    { terminalId: "POS-TERM-03", name: "Patio Terminal", serialNumber: "SN-SP-1003", model: "StarPay-M2" },
  ];

  let mainDevice = null;
  for (const reg of registerDefs) {
    const saved = await recordRegisterHeartbeat(merchantId, {
      branchId: mainBranch?.id || null,
      terminalId: reg.terminalId,
      name: reg.name,
      serialNumber: reg.serialNumber,
      model: reg.model,
      saftVersion: env.SAFT_VERSION,
      status: "online",
      lastSyncedVersion: latestVersion,
      pendingQueueCount: 0,
    });
    if (!mainDevice) mainDevice = saved;
  }

  // Seed sample shift + transactions only if merchant has zero transactions yet
  const existingTx = await db
    .select({ id: posTransactions.id })
    .from(posTransactions)
    .where(eq(posTransactions.merchantId, merchantId))
    .limit(1);

  let transactionsCreated = 0;
  if (existingTx.length === 0 && allProductsAfter.length >= 2) {
    const capp = allProductsAfter.find((p) => p.barcode === "1001") || allProductsAfter[0];
    const croissant = allProductsAfter.find((p) => p.barcode === "1005") || allProductsAfter[1];

    const shift = await openShift(merchantId, {
      branchId: mainBranch?.id || null,
      staffUserId: cashierStaff?.id || null,
      deviceId: mainDevice?.id || null,
      openingFloat: 500,
    });

    await createPosTransaction(merchantId, {
      branchId: mainBranch?.id || null,
      deviceId: mainDevice?.id || null,
      staffUserId: cashierStaff?.id || null,
      shiftId: shift.id,
      lines: [
        { productId: capp.id, quantity: 2 },
        { productId: croissant.id, quantity: 1 },
      ],
      payments: [{ paymentMethodCode: "CASH", amount: 150 }],
    });

    await createPosTransaction(merchantId, {
      branchId: mainBranch?.id || null,
      deviceId: mainDevice?.id || null,
      staffUserId: cashierStaff?.id || null,
      shiftId: shift.id,
      lines: [{ productId: capp.id, quantity: 1 }],
      payments: [{ paymentMethodCode: "MOBILEPAY", amount: 45 }],
    });

    await closeShift(merchantId, shift.id, { closingCashCounted: 616 });
    transactionsCreated = 2;
  }

  return {
    merchantId,
    branchId: mainBranch?.id || null,
    categoriesCreated,
    productsCreated,
    totalCategories: catBySlug.size,
    totalProducts: allProductsAfter.length,
    registersSynced: registerDefs.length,
    transactionsCreated,
  };
}
