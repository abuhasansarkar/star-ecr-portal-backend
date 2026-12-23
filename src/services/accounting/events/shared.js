/** Small helpers for the event handlers. Amounts in øre; debit is positive, credit negative. */

/** 2500 → "25", 1250 → "12,5" (Danish decimal comma, as on the voucher texts). */
export const percent = (bps) => String(bps / 100).replace(".", ",");

/** The mapping entry for a VAT rate; JSON keys are strings. */
export const forRate = (byRate, rateBps) => byRate?.[String(rateBps)] ?? null;

/**
 * Collects lines under a key, adding up amounts, and problems once each.
 * `line(key, values)` adds `values.amountOre` to the line with that key, creating it from `values` the first time.
 */
export function collector() {
  const lines = new Map();
  const problems = new Map();
  return {
    line(key, values) {
      const found = lines.get(key);
      if (found) found.amountOre += values.amountOre;
      else lines.set(key, { vatCode: null, rateBps: null, ...values });
    },
    problem(problem) {
      problems.set(JSON.stringify(problem), problem);
    },
    result() {
      return { lines: [...lines.values()].filter((l) => l.amountOre !== 0), problems: [...problems.values()] };
    },
  };
}
