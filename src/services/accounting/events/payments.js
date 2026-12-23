/**
 * Money received, per payment method (cash, card, MobilePay, ...), and the cash rounding.
 * Payments already have change and refunds deducted. Payments = gross sales + rounding.
 *
 * mapping.payments        payment method code → account (required for every method used)
 * mapping.roundingAccount the rounding added to all-cash sales (required when there is any)
 */
import { collector } from "./shared.js";

export const paymentEvents = {
  key: "payments",
  mappingKeys: ["payments", "roundingAccount"],
  appliesTo: (facts) => facts.source.type === "z_report",
  build(facts, mapping) {
    const out = collector();
    for (const p of facts.payments) {
      if (!p.amountOre) continue;
      const accountNumber = mapping?.payments?.[p.code] ?? null;
      if (!accountNumber) out.problem({ code: "payment", paymentCode: p.code, name: p.description });
      // StarPay takes payments in DKK only; a foreign amount would need an exchange rate the portal does not have.
      if (p.currencies.some((c) => c !== "DKK")) out.problem({ code: "currency", paymentCode: p.code });
      out.line(`payment|${p.code}`, { kind: "payment", text: p.description || p.code, paymentCode: p.code, accountNumber, amountOre: p.amountOre });
    }
    if (facts.roundingOre) {
      const accountNumber = mapping?.roundingAccount ?? null;
      if (!accountNumber) out.problem({ code: "rounding" });
      out.line("rounding", { kind: "rounding", text: "Øreafrunding", accountNumber, amountOre: -facts.roundingOre });
    }
    return out.result();
  },
};
