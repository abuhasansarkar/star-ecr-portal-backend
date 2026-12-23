/**
 * Sales, discounts and refunds of a Z-report, per VAT rate. Amounts include VAT: the VAT code on the line makes the
 * bookkeeping system split the VAT off.
 *
 * mapping.vat              sales per rate (required)
 * mapping.revenueAccounts  optional: per portal revenue account (its code) and rate, e.g. food and drinks apart
 * mapping.discounts        optional: book discounts on their own account; sales are then booked before discount
 * mapping.refunds          optional: book refunds on their own account (at the amount paid back) instead of net
 *
 * Per receipt line: gross is after discount; a refund line has negative amounts.
 *   sales     - (gross + discount when discounts are separate)
 *   discount  + discount
 *   refund    - gross (a positive debit)
 * Together they are always -gross, so the voucher balances against the payments.
 */
import { collector, forRate, percent } from "./shared.js";

export const salesEvents = {
  key: "sales",
  mappingKeys: ["vat", "revenueAccounts", "discounts", "refunds"],
  appliesTo: (facts) => facts.source.type === "z_report",
  build(facts, mapping) {
    const out = collector();
    const discountsApart = Boolean(mapping?.discounts);
    const refundsApart = Boolean(mapping?.refunds);

    for (const l of facts.lines) {
      const rate = l.rateBps;
      if (l.isRefund && refundsApart) {
        const target = forRate(mapping.refunds, rate);
        if (!target) out.problem({ code: "refund", rateBps: rate });
        out.line(`refund|${rate}`, {
          kind: "refund",
          text: `Returvarer ${percent(rate)}% moms`,
          rateBps: rate,
          accountNumber: target?.accountNumber ?? null,
          vatCode: target?.vatCode ?? null,
          amountOre: -l.grossOre,
        });
        continue;
      }

      const own = l.revenueCode ? forRate(mapping?.revenueAccounts?.[l.revenueCode], rate) : null;
      const target = own ?? forRate(mapping?.vat, rate);
      if (!target) out.problem({ code: "vat", rateBps: rate });
      out.line(`sales|${rate}|${own ? l.revenueCode : ""}`, {
        kind: "sales",
        text: own ? `Salg ${percent(rate)}% moms - ${l.revenueName || l.revenueCode}` : `Salg ${percent(rate)}% moms`,
        rateBps: rate,
        accountNumber: target?.accountNumber ?? null,
        vatCode: target?.vatCode ?? null,
        revenueCode: own ? l.revenueCode : null,
        amountOre: -(discountsApart ? l.grossOre + l.discountOre : l.grossOre),
      });

      if (discountsApart && l.discountOre) {
        const discount = forRate(mapping.discounts, rate);
        if (!discount) out.problem({ code: "discount", rateBps: rate });
        out.line(`discount|${rate}`, {
          kind: "discount",
          text: `Rabat ${percent(rate)}% moms`,
          rateBps: rate,
          accountNumber: discount?.accountNumber ?? null,
          vatCode: discount?.vatCode ?? null,
          amountOre: l.discountOre,
        });
      }
    }
    return out.result();
  },
};
