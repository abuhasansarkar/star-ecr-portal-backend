/**
 * Phase 3 suite, part 2: partial refunds (by line and quantity), refund method, cash rounding,
 * status transitions and the fiscal trigger.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5067;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = "http://localhost:3000";
let passed = 0;
let failed = 0;

function assert(condition, name, details = "") {
  if (condition) {
    console.log(`✅ PASS: ${name}`);
    passed++;
  } else {
    console.log(`❌ FAIL: ${name}${details ? ` -> ${details}` : ""}`);
    failed++;
  }
}
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

function client(cookie) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: cookie,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };
}

async function createMerchant(email, cvr) {
  const password = "Refunds#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Refund Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Retur ApS', "addressStreet" = 'Algade', "addressNumber" = '2',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2;`,
    [cvr, email.toLowerCase()]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return res.headers.get("set-cookie");
}

async function run() {
  console.log("=== STARTING PARTIAL REFUND SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();

  try {
    const api = client(await createMerchant(`ref_${stamp}@example.test`, String(stamp + 3).slice(-8)));
    const tax25 = await api("POST", "/api/v1/taxes", { name: `Moms ${stamp}`, rate: "25", isDefault: false, isActive: true });
    const tax0 = await api("POST", "/api/v1/taxes", { name: `Fri ${stamp}`, rate: "0", isDefault: false, isActive: true });
    const cat = await api("POST", "/api/v1/categories", { name: `Kat ${stamp}`, sequence: 1, isActive: true });
    const mk = (name, n, price, taxId) =>
      api("POST", "/api/v1/products", { barcode: `${n}${String(stamp).slice(-10)}`, name, salePrice: price, purchasePrice: "1", categoryId: cat.json?.data?.id, taxId, isTaxInclusive: true, isActive: true });
    const a = await mk("Tebirkes", 41, "12,30", tax25.json?.data?.id);
    const b = await mk("Frimærke", 42, "10,00", tax0.json?.data?.id);
    const c = await mk("Småkage", 43, "3,33", tax25.json?.data?.id);
    assert([a, b, c].every((r) => r.status === 201), "setup: products");

    // Sale: 3 x 12,30 + 1 x 10,00 = 46,90 paid by card
    const sale = await api("POST", "/api/v1/transactions", {
      lines: [{ productId: a.json.data.id, quantity: 3 }, { productId: b.json.data.id, quantity: 1 }],
      payments: [{ paymentMethodCode: "CARD", amount: 46.9 }],
    });
    const saleId = sale.json?.data?.id;
    const lineA = sale.json?.data?.lines?.find((l) => l.productName === "Tebirkes");
    const lineB = sale.json?.data?.lines?.find((l) => l.productName === "Frimærke");
    assert(sale.status === 201 && near(sale.json.data.grossAmount, 46.9), "setup: sale of 46,90 by card");

    // ---------- Partial refund 1: one Tebirkes back to the card ----------
    const r1 = await api("POST", `/api/v1/transactions/${saleId}/refund`, { lines: [{ lineId: lineA.id, quantity: 1 }], reason: "Brændt" });
    assert(r1.status === 201 && near(r1.json?.data?.grossAmount, -12.3) && near(r1.json?.data?.totalVatAmount, -2.46), "refunds one unit: -12,30 incl. -2,46 VAT", JSON.stringify([r1.status, r1.json?.message, r1.json?.data?.grossAmount]));
    assert(r1.json?.data?.lines?.length === 1 && r1.json.data.lines[0].quantity === -1, "refund receipt lists only the returned line");
    assert(r1.json?.data?.payments?.length === 1 && near(r1.json.data.payments[0].amount, -12.3) && near(r1.json.data.rounding, 0), "money goes back to the card, no cash rounding");
    let orig = await api("GET", `/api/v1/transactions/${saleId}`);
    assert(orig.json?.data?.status === "partially_refunded", "original becomes partially_refunded");
    const detailA = orig.json?.data?.lines?.find((l) => l.id === lineA.id);
    assert(detailA?.refundedQuantity === 1 && detailA?.refundableQuantity === 2 && orig.json?.data?.refunds?.length === 1, "detail shows refunded/refundable quantities and the refund", JSON.stringify(detailA));

    // ---------- Over-refund is blocked ----------
    const tooMany = await api("POST", `/api/v1/transactions/${saleId}/refund`, { lines: [{ lineId: lineA.id, quantity: 3 }] });
    assert(tooMany.status === 400 && /Only 2/.test(tooMany.json?.message || ""), "cannot refund more units than remain", JSON.stringify(tooMany.json?.message));
    const dup = await api("POST", `/api/v1/transactions/${saleId}/refund`, { lines: [{ lineId: lineA.id, quantity: 1 }, { lineId: lineA.id, quantity: 1 }] });
    assert(dup.status === 400, "the same line cannot appear twice");
    const foreign = await api("POST", `/api/v1/transactions/${saleId}/refund`, { lines: [{ lineId: "00000000-0000-4000-8000-000000000000", quantity: 1 }] });
    assert(foreign.status === 400, "a line from another receipt is rejected");
    const zero = await api("POST", `/api/v1/transactions/${saleId}/refund`, { lines: [{ lineId: lineA.id, quantity: 0 }] });
    assert(zero.status === 400, "zero quantity is rejected");

    // ---------- Partial refund 2: remaining Tebirkes paid out in cash (rounded) ----------
    const r2 = await api("POST", `/api/v1/transactions/${saleId}/refund`, { lines: [{ lineId: lineA.id, quantity: 2 }], refundPaymentMethodCode: "cash" });
    assert(r2.status === 201 && near(r2.json?.data?.grossAmount, -24.6), "refunds the last two units: -24,60", JSON.stringify([r2.status, r2.json?.message]));
    assert(near(r2.json?.data?.rounding, 0.1) && near(r2.json?.data?.amountDue, -24.5) && near(r2.json?.data?.payments?.[0]?.amount, -24.5), "cash payout is rounded to 24,50");
    const totalA = [r1, r2].reduce((sum, r) => sum + r.json.data.lines.reduce((s2, l) => s2 + l.lineGrossAmount, 0), 0);
    assert(near(totalA, -lineA.lineGrossAmount), "refunded total for the line equals exactly what was sold");
    orig = await api("GET", `/api/v1/transactions/${saleId}`);
    assert(orig.json?.data?.status === "partially_refunded", "still partially refunded while the stamp is not returned");
    const againA = await api("POST", `/api/v1/transactions/${saleId}/refund`, { lines: [{ lineId: lineA.id, quantity: 1 }] });
    assert(againA.status === 400 && /fully refunded/.test(againA.json?.message || ""), "a fully refunded line cannot be refunded again");
    const badMethod = await api("POST", `/api/v1/transactions/${saleId}/refund`, { lines: [{ lineId: lineB.id, quantity: 1 }], refundPaymentMethodCode: "BITCOIN" });
    assert(badMethod.status === 400, "an unknown refund method is rejected");

    // ---------- Refund the rest (no lines = everything left) ----------
    const r3 = await api("POST", `/api/v1/transactions/${saleId}/refund`, { reason: "Resten" });
    assert(r3.status === 201 && near(r3.json?.data?.grossAmount, -10) && r3.json?.data?.lines?.length === 1, "refund without lines returns only what is left (the stamp)", JSON.stringify([r3.status, r3.json?.message]));
    orig = await api("GET", `/api/v1/transactions/${saleId}`);
    assert(orig.json?.data?.status === "refunded" && orig.json?.data?.lines?.every((l) => l.refundableQuantity === 0), "original is fully refunded");
    const r4 = await api("POST", `/api/v1/transactions/${saleId}/refund`, {});
    assert(r4.status === 409, "nothing left to refund -> 409");
    const refundOfRefund = await api("POST", `/api/v1/transactions/${r1.json.data.id}/refund`, {});
    assert(refundOfRefund.status === 400, "a refund receipt cannot itself be refunded");

    // ---------- Pro-rating keeps øre exact ----------
    const sale2 = await api("POST", "/api/v1/transactions", { lines: [{ productId: c.json.data.id, quantity: 3 }], payments: [{ paymentMethodCode: "CARD", amount: 9.99 }] });
    const lineC = sale2.json?.data?.lines?.[0];
    const parts = [];
    for (let i = 0; i < 3; i++) parts.push(await api("POST", `/api/v1/transactions/${sale2.json.data.id}/refund`, { lines: [{ lineId: lineC.id, quantity: 1 }] }));
    const vatSum = parts.reduce((s2, r) => s2 + (r.json?.data?.totalVatAmount ?? 0), 0);
    const grossSum = parts.reduce((s2, r) => s2 + (r.json?.data?.grossAmount ?? 0), 0);
    assert(parts.every((r) => r.status === 201) && near(grossSum, -lineC.lineGrossAmount) && near(vatSum, -lineC.lineVatAmount), "three single-unit refunds add up to the exact line gross and VAT", JSON.stringify([grossSum, vatSum, lineC.lineGrossAmount, lineC.lineVatAmount]));
    const s2detail = await api("GET", `/api/v1/transactions/${sale2.json.data.id}`);
    assert(s2detail.json?.data?.status === "refunded", "refunding all units line by line ends as refunded");

    // ---------- Full refund (classic) still mirrors the sale ----------
    const sale3 = await api("POST", "/api/v1/transactions", { lines: [{ productId: a.json.data.id, quantity: 1 }], payments: [{ paymentMethodCode: "CASH", amount: 20 }] });
    const full = await api("POST", `/api/v1/transactions/${sale3.json.data.id}/refund`, {});
    assert(full.status === 201 && near(full.json?.data?.amountDue, -sale3.json.data.amountDue) && full.json?.data?.payments?.length === sale3.json.data.payments.length, "a plain full refund still mirrors payments, change and rounding");

    // ---------- Training refunds stay training ----------
    const tSale = await api("POST", "/api/v1/transactions", { isTraining: true, lines: [{ productId: a.json.data.id, quantity: 2 }], payments: [{ paymentMethodCode: "CARD", amount: 24.6 }] });
    const tRef = await api("POST", `/api/v1/transactions/${tSale.json.data.id}/refund`, { lines: [{ lineId: tSale.json.data.lines[0].id, quantity: 1 }] });
    assert(tRef.status === 201 && tRef.json?.data?.isTraining === true, "partial refund of a training sale is a training receipt");

    // ---------- List filter and journal ----------
    const p1 = await api("POST", "/api/v1/transactions", { lines: [{ productId: a.json.data.id, quantity: 2 }], payments: [{ paymentMethodCode: "CARD", amount: 24.6 }] });
    await api("POST", `/api/v1/transactions/${p1.json.data.id}/refund`, { lines: [{ lineId: p1.json.data.lines[0].id, quantity: 1 }] });
    const filtered = await api("GET", "/api/v1/transactions?status=partially_refunded");
    assert(filtered.status === 200 && filtered.json?.data?.items?.some((t) => t.id === p1.json.data.id), "transactions can be filtered by partially_refunded");
    const journal = await executeQuery(
      `SELECT data FROM electronic_journal_events WHERE transaction_id = $1 AND event_type = 'REFUND'`,
      [r1.json.data.id]
    );
    const jd = JSON.parse(journal.rows[0]?.data || "{}");
    assert(jd.partial === true && jd.lines?.[0]?.quantity === 1 && jd.reason === "Brændt", "journal records the partial refund lines and reason", JSON.stringify(jd));

    // ---------- Z/X include partial refunds ----------
    const x = await api("GET", "/api/v1/reports/x?deviceId=web");
    const verify = await api("GET", "/api/v1/compliance/journal/verify");
    assert(x.status === 200 && x.json?.data?.refundCount >= 6 && verify.json?.data?.valid === true, "X-report counts partial refunds and the journal chain stays valid", JSON.stringify([x.json?.data?.refundCount, verify.json?.data?.valid]));

    // ---------- Fiscal trigger ----------
    let blocked = false;
    try {
      await executeQuery(`UPDATE pos_transactions SET status = 'completed' WHERE id = $1`, [saleId]);
    } catch (e) {
      blocked = /append-only/.test(e.message);
    }
    assert(blocked, "database blocks moving a refunded receipt back to completed");
    let blocked2 = false;
    try {
      await executeQuery(`UPDATE pos_transactions SET status = 'refunded', gross_amount_ore = 1 WHERE id = $1`, [p1.json.data.id]);
    } catch (e) {
      blocked2 = /append-only/.test(e.message);
    }
    assert(blocked2, "database blocks changing amounts together with the status");
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== REFUND SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
