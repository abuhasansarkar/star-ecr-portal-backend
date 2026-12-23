/**
 * Stock, only when the merchant lets the portal manage it (settings.inventory). Goods received are not booked here:
 * they come with the supplier's invoice, and booking them twice would double the stock.
 *
 * mapping.inventory.cogsAccount        cost of goods sold ("vareforbrug")
 * mapping.inventory.inventoryAccount   stock ("varelager", balance sheet)
 * mapping.inventory.adjustmentAccount  waste, counts and corrections ("lagerregulering")
 *
 *   Z-report:       cogs + cost of what was sold (less what came back)   inventory -
 *   stock day:      adjustment + loss                                    inventory - loss  (a gain the other way)
 * Values use the buy price stored on each stock movement when it happened.
 */
import { collector } from "./shared.js";

/** The value of a movement: quantity (1000 = one unit) × buy price; null when the buy price is missing. */
const value = (m) => (m.unitCostOre > 0 ? Math.round((m.quantityMilli * m.unitCostOre) / 1000) : null);

function missingCost(out, movements) {
  const names = [...new Set(movements.filter((m) => value(m) === null && m.quantityMilli).map((m) => m.productName))];
  if (names.length) out.problem({ code: "cost_missing", products: names.slice(0, 5), more: Math.max(0, names.length - 5) });
}

export const costOfSalesEvents = {
  key: "cogs",
  mappingKeys: ["inventory"],
  appliesTo: (facts) => facts.source.type === "z_report" && Array.isArray(facts.stock),
  build(facts, mapping) {
    const out = collector();
    missingCost(out, facts.stock);
    // A sale takes goods out (negative quantity), so its cost is the opposite of the movement's value.
    const cost = facts.stock.reduce((s, m) => s - (value(m) ?? 0), 0);
    if (cost) {
      const inv = mapping?.inventory ?? null;
      if (!inv) out.problem({ code: "inventory" });
      out.line("cogs", { kind: "cogs", text: "Vareforbrug", accountNumber: inv?.cogsAccount ?? null, amountOre: cost });
      out.line("cogs|stock", { kind: "cogs", text: "Varelager", accountNumber: inv?.inventoryAccount ?? null, amountOre: -cost });
    }
    return out.result();
  },
};

export const inventoryAdjustmentEvents = {
  key: "inventoryAdjustments",
  mappingKeys: ["inventory"],
  appliesTo: (facts) => facts.source.type === "inventory_day",
  build(facts, mapping) {
    const out = collector();
    missingCost(out, facts.movements);
    const change = facts.movements.reduce((s, m) => s + (value(m) ?? 0), 0);
    if (change) {
      const inv = mapping?.inventory ?? null;
      if (!inv) out.problem({ code: "inventory" });
      const text = change < 0 ? "Lagerregulering (svind)" : "Lagerregulering (tilgang)";
      out.line("adjustment", { kind: "inventory_adjustment", text, accountNumber: inv?.adjustmentAccount ?? null, amountOre: -change });
      out.line("adjustment|stock", { kind: "inventory_adjustment", text: "Varelager", accountNumber: inv?.inventoryAccount ?? null, amountOre: change });
    }
    return out.result();
  },
};
