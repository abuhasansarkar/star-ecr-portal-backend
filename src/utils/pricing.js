export const QUICK_KEY_LIMIT = 20;
export const LOW_MARGIN_THRESHOLD_PCT = 60;
/** Catalog field limits (till display): prices up to 9999.99 (7 characters), 4-digit sequence, 8-character unit. */
export const MAX_PRICE_DKK = 9999.99;
export const MAX_PRICE_ORE = 999999;
export const MAX_SEQUENCE = 9999;
export const MAX_UNIT_LENGTH = 8;
/** Longest barcode accepted (EAN-13/GTIN-14 and in-store codes fit). */
export const MAX_BARCODE_LENGTH = 20;

/**
 * Parses a decimal DKK number or Danish/standard numeric string ("10,00" or "10.00")
 * into numeric DKK. Returns null if invalid.
 */
export function parseMoneyInputToDkk(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string") return null;

  let trimmed = value.trim();
  if (!trimmed) return null;

  if (trimmed.includes(",") && trimmed.includes(".")) {
    // Danish format: "1.234,50" (period = thousands, comma = decimal). English "1,234.5" is refused:
    // read as Danish it would become 1.23.
    if (trimmed.lastIndexOf(",") < trimmed.lastIndexOf(".")) return null;
    trimmed = trimmed.replace(/\./g, "").replace(",", ".");
  } else if (trimmed.includes(",")) {
    trimmed = trimmed.replace(",", ".");
  } else if (/^-?[1-9]\d{0,2}(\.\d{3})+$/.test(trimmed)) {
    // Danish thousands separators without decimals: "1.000" = 1000, "12.500.000" = 12500000.
    // "0.250" starts with a zero, so it can only be a decimal number (a quarter).
    trimmed = trimmed.replace(/\./g, "");
  }

  if (!/^-?\d+(\.\d{1,4})?$/.test(trimmed)) {
    return null;
  }

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Danish cash rounding: totals paid in cash are rounded to the nearest 50 øre
 * (0.01-0.24 down, 0.25-0.74 to 0.50, 0.75-0.99 up).
 */
export function roundToCashOre(ore) {
  const sign = ore < 0 ? -1 : 1;
  return sign * Math.round(Math.abs(ore) / 50) * 50;
}

export function dkkToOre(dkkValue) {
  return Math.round(dkkValue * 100);
}

export function oreToDkk(oreValue) {
  return Math.round(oreValue) / 100;
}

export function taxRateToBps(ratePct) {
  return Math.round(ratePct * 100);
}

export function bpsToTaxRate(bps) {
  return Math.round(bps) / 100;
}

/**
 * Computes net ex-VAT price, gross inc-VAT price, and ex-VAT gross margin percentage.
 */
export function calculateProductMetrics({ salePriceOre, purchasePriceOre, taxRateBps, isTaxInclusive }) {
  const multiplier = 1 + taxRateBps / 10000;
  const netPriceOreFloat = isTaxInclusive
    ? multiplier > 0
      ? salePriceOre / multiplier
      : salePriceOre
    : salePriceOre;
  const netPriceOre = Math.round(netPriceOreFloat);
  const grossPriceOre = isTaxInclusive ? salePriceOre : Math.round(salePriceOre * multiplier);

  const grossMarginPct =
    netPriceOreFloat <= 0
      ? 0
      : Math.round(((netPriceOreFloat - purchasePriceOre) / netPriceOreFloat) * 1000) / 10;

  return {
    netPriceOre,
    grossPriceOre,
    netPrice: oreToDkk(netPriceOre),
    grossPrice: oreToDkk(grossPriceOre),
    grossMarginPct,
    isLowMargin: grossMarginPct < LOW_MARGIN_THRESHOLD_PCT,
  };
}

/**
 * Serializes a joined product database row into the API response shape.
 */
export function serializeProduct(row) {
  const metrics = calculateProductMetrics({
    salePriceOre: row.salePriceOre,
    purchasePriceOre: row.purchasePriceOre,
    taxRateBps: row.taxRateBps,
    isTaxInclusive: row.isTaxInclusive,
  });

  return {
    id: row.id,
    branchId: row.branchId || null,
    productCode: row.productCode || null,
    barcode: row.barcode,
    name: row.name,
    unit: row.unit || "pcs",
    sequence: row.sequence,
    description: row.description,
    currency: row.currency,
    salePrice: oreToDkk(row.salePriceOre),
    purchasePrice: oreToDkk(row.purchasePriceOre),
    taxRate: bpsToTaxRate(row.taxRateBps),
    isTaxInclusive: row.isTaxInclusive,
    isStarred: row.isStarred,
    isActive: row.isActive,
    categoryId: row.categoryId,
    category: row.category || null,
    taxId: row.taxId || null,
    tax: row.tax || null,
    revenueAccountId: row.revenueAccountId || null,
    revenueAccount: row.revenueAccount || null,
    netPrice: metrics.netPrice,
    grossPrice: metrics.grossPrice,
    grossMarginPct: metrics.grossMarginPct,
    isLowMargin: metrics.isLowMargin,
    version: row.version,
    syncedAt: row.syncedAt || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt || null,
  };
}
