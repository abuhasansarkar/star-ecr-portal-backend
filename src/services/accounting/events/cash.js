/**
 * Cash that moved outside sales: put into or taken out of the drawer, and the differences counted at shift close.
 *
 * mapping.cash.drawerAccount      the cash drawer (usually the same account as cash payments)
 * mapping.cash.cashInAccount      where cash put in comes from (e.g. bank or a transfer account)
 * mapping.cash.cashOutAccount     where cash taken out goes (e.g. bank deposit or a transfer account)
 * mapping.cash.differenceAccount  shortages and surpluses ("kassedifference")
 *
 *   cash in      drawer +       cashIn -
 *   cash out     cashOut +      drawer -
 *   difference   drawer ±       difference ∓   (a shortage is negative: less cash in the drawer)
 * Cash taken out for an expense is booked on cashOutAccount without VAT; the accountant moves it to the right
 * expense account. The reasons are listed on the Bilag.
 */
import { collector } from "./shared.js";

export const cashEvents = {
  key: "cash",
  mappingKeys: ["cash"],
  appliesTo: (facts) => facts.source.type === "z_report",
  build(facts, mapping) {
    const out = collector();
    const cash = mapping?.cash ?? null;
    const total = (type) => facts.cashMovements.filter((m) => m.type === type).reduce((s, m) => s + m.amountOre, 0);
    const cashIn = total("cash_in");
    const cashOut = total("cash_out");
    const difference = facts.cashDifferences.reduce((s, d) => s + d.differenceOre, 0);
    const drawer = cash?.drawerAccount ?? null;

    if ((cashIn || cashOut || difference) && !drawer) out.problem({ code: "cash", field: "drawerAccount" });
    if (cashIn) {
      if (!cash?.cashInAccount) out.problem({ code: "cash", field: "cashInAccount" });
      out.line("cash_in|drawer", { kind: "cash_in", text: "Indskud i kasse", accountNumber: drawer, amountOre: cashIn });
      out.line("cash_in|from", { kind: "cash_in", text: "Indskud i kasse - modpost", accountNumber: cash?.cashInAccount ?? null, amountOre: -cashIn });
    }
    if (cashOut) {
      if (!cash?.cashOutAccount) out.problem({ code: "cash", field: "cashOutAccount" });
      out.line("cash_out|to", { kind: "cash_out", text: "Udtag fra kasse", accountNumber: cash?.cashOutAccount ?? null, amountOre: cashOut });
      out.line("cash_out|drawer", { kind: "cash_out", text: "Udtag fra kasse - kassebeholdning", accountNumber: drawer, amountOre: -cashOut });
    }
    if (difference) {
      if (!cash?.differenceAccount) out.problem({ code: "cash", field: "differenceAccount" });
      const text = difference < 0 ? "Kassedifference (manko)" : "Kassedifference (overskud)";
      out.line("difference|drawer", { kind: "cash_difference", text, accountNumber: drawer, amountOre: difference });
      out.line("difference|account", { kind: "cash_difference", text, accountNumber: cash?.differenceAccount ?? null, amountOre: -difference });
    }
    return out.result();
  },
};
