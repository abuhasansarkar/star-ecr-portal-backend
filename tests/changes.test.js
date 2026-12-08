/**
 * Review round 2 (items 1-28): linked products, catalog limits, merchant settings (low margin,
 * notification recipients), inventory buy price, payment-method split, POS role keys and staff
 * schedules, create-only taxes, team roles, and the audit log.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5080;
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
const j = (r) => JSON.stringify([r.status, r.json?.message, r.json?.errors]);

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

async function signIn(email, password) {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return res.headers.get("set-cookie");
}

async function createMerchant(email, cvr) {
  const password = "Changes#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Changes Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Ændring ApS', "addressStreet" = 'Torvet', "addressNumber" = '3',
       "postCode" = '8000', city = 'Aarhus C', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2;`,
    [cvr, email.toLowerCase()]
  );
  const [row] = (await executeQuery(`SELECT id FROM "user" WHERE LOWER(email) = $1`, [email.toLowerCase()])).rows;
  return { cookie: await signIn(email, password), id: row.id, password };
}

async function auditCount(merchantId, entityType) {
  const r = await executeQuery(`SELECT COUNT(*)::int AS n FROM config_audit_logs WHERE merchant_id = $1 AND entity_type = $2`, [merchantId, entityType]);
  return r.rows[0].n;
}

async function run() {
  console.log("=== STARTING REVIEW ROUND 2 SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();

  try {
    const owner = await createMerchant(`chg_${stamp}@example.test`, String(stamp + 7).slice(-8));
    const api = client(owner.cookie);
    const tax25 = await api("POST", "/api/v1/taxes", { name: `Moms ${stamp}`, rate: "25", isDefault: false, isActive: true });
    const cat = await api("POST", "/api/v1/categories", { name: `Drikke ${stamp}`, sequence: 1, isActive: true });
    const mk = (name, n, price, purchase = "1", extra = {}) =>
      api("POST", "/api/v1/products", {
        barcode: `${n}${String(stamp).slice(-10)}`,
        name,
        salePrice: price,
        purchasePrice: purchase,
        categoryId: cat.json?.data?.id,
        taxId: tax25.json?.data?.id,
        isTaxInclusive: true,
        isActive: true,
        ...extra,
      });

    // ================= Item 4: field limits =================
    const seqTooBig = await mk("For lang sekvens", 10, "10", "1", { sequence: 10000 });
    assert(seqTooBig.status === 400 && /4 digits/.test(JSON.stringify(seqTooBig.json)), "sequence above 9999 is rejected", j(seqTooBig));
    const unitTooLong = await mk("Lang enhed", 11, "10", "1", { unit: "kilograms" });
    assert(unitTooLong.status === 400 && /8 characters/.test(JSON.stringify(unitTooLong.json)), "unit longer than 8 characters is rejected", j(unitTooLong));
    const priceTooBig = await mk("Dyr", 12, "1000000", "1");
    assert(priceTooBig.status === 400 && /8 digits/.test(JSON.stringify(priceTooBig.json)), "a 9-digit price is rejected", j(priceTooBig));
    const maxOk = await mk("Dyreste", 13, "999999,99", "1", { sequence: 9999, unit: "kolli123" });
    assert(maxOk.status === 201 && near(maxOk.json?.data?.salePrice, 999999.99), "999.999,99 DKK, sequence 9999 and an 8-character unit are accepted", j(maxOk));
    const bulkOver = await api("POST", "/api/v1/products/bulk-update", { productIds: [maxOk.json.data.id], operation: { type: "sale_price_percent", percent: 10 } });
    assert(bulkOver.status === 400 && /8 digits/.test(bulkOver.json?.message || ""), "a bulk +10% that would pass 8 digits is refused", j(bulkOver));

    // ================= Item 5: low margin set by the owner =================
    const settings0 = await api("GET", "/api/v1/settings/merchant");
    assert(settings0.status === 200 && settings0.json?.data?.lowMarginPct === 60 && settings0.json?.data?.notificationEmails?.[0] === `chg_${stamp}@example.test`, "settings default to 60% and the owner's email", j(settings0));
    // 100 incl. 25% VAT = 80 net; purchase 40 -> 50% margin
    const cola = await mk("Cola 0,5 l", 20, "100", "40");
    assert(cola.json?.data?.isLowMargin === true, "50% margin is low at the default 60%");
    const setPct = await api("PATCH", "/api/v1/settings/merchant", { lowMarginPct: 45 });
    assert(setPct.status === 200 && setPct.json?.data?.lowMarginPct === 45, "owner sets the low-margin level to 45%", j(setPct));
    const colaAgain = await api("GET", `/api/v1/products/${cola.json.data.id}`);
    assert(colaAgain.json?.data?.isLowMargin === false, "the product is no longer low margin at 45%");
    const lowList = await api("GET", "/api/v1/products?lowMarginOnly=true&limit=200");
    assert(lowList.status === 200 && !lowList.json.data.items.some((p) => p.id === cola.json.data.id) && lowList.json.data.summary.lowMarginPct === 45, "the low-margin filter uses the merchant's level", j(lowList));
    const badPct = await api("PATCH", "/api/v1/settings/merchant", { lowMarginPct: 120 });
    assert(badPct.status === 400, "a level above 100% is rejected");
    assert((await auditCount(owner.id, "merchant_settings")) >= 1, "settings changes are in the audit log");

    // ================= Item 3: linked products =================
    const pant = await mk("Pant A", 21, "1,00", "1,00");
    const pantB = await mk("Pant B", 22, "1,50", "1,50");
    const link = await api("PUT", `/api/v1/products/${cola.json.data.id}/links`, { linkedProductIds: [pant.json.data.id] });
    assert(link.status === 200 && link.json?.data?.links?.length === 1 && link.json.data.links[0].name === "Pant A", "Cola is linked to the bottle deposit", j(link));
    assert(link.json.data.version > cola.json.data.version, "linking bumps the product version so tills sync it");
    const self = await api("PUT", `/api/v1/products/${cola.json.data.id}/links`, { linkedProductIds: [cola.json.data.id] });
    assert(self.status === 400, "a product cannot be linked to itself");
    const chain = await api("PUT", `/api/v1/products/${pant.json.data.id}/links`, { linkedProductIds: [pantB.json.data.id] });
    assert(chain.status === 409, "an auto-added product cannot have links of its own (no chains)", j(chain));
    const reverse = await api("PUT", `/api/v1/products/${pantB.json.data.id}/links`, { linkedProductIds: [cola.json.data.id] });
    assert(reverse.status === 409, "a product with links cannot be auto-added by another", j(reverse));
    const sync = await api("GET", "/api/v1/products/sync?sinceVersion=0&limit=500");
    const colaSync = sync.json?.data?.items?.find((p) => p.id === cola.json.data.id);
    assert(colaSync?.links?.[0]?.id === pant.json.data.id, "the till sync feed includes the links");
    assert((await auditCount(owner.id, "product_links")) >= 1, "link changes are in the audit log");

    const sale = await api("POST", "/api/v1/transactions", {
      lines: [{ productId: cola.json.data.id, quantity: 2 }],
      payments: [{ paymentMethodCode: "CARD", amount: 202 }],
    });
    const saleLines = sale.json?.data?.lines || [];
    const colaLine = saleLines.find((l) => l.productId === cola.json.data.id);
    const pantLine = saleLines.find((l) => l.productId === pant.json.data.id);
    assert(sale.status === 201 && near(sale.json.data.grossAmount, 202), "2 Cola add 2 bottle deposits automatically: 202,00", j(sale));
    assert(pantLine?.quantity === 2 && pantLine?.parentLineId === colaLine?.id && pantLine?.sequenceNo === 2, "the deposit is its own line, same quantity, linked to the Cola line", JSON.stringify(pantLine));

    const tillSent = await api("POST", "/api/v1/transactions", {
      lines: [{ productId: cola.json.data.id, quantity: 1 }, { productId: pant.json.data.id, quantity: 1, linkedFromLineNo: 1 }],
      payments: [{ paymentMethodCode: "CASH", amount: 101 }],
    });
    assert(tillSent.status === 201 && tillSent.json.data.lines.length === 2 && near(tillSent.json.data.grossAmount, 101), "a till that adds the deposit itself does not get it twice", j(tillSent));
    const badLinkRef = await api("POST", "/api/v1/transactions", {
      lines: [{ productId: cola.json.data.id, quantity: 1, linkedFromLineNo: 1 }],
      payments: [{ paymentMethodCode: "CASH", amount: 100 }],
    });
    assert(badLinkRef.status === 400, "linkedFromLineNo must point to another line");

    const refund = await api("POST", `/api/v1/transactions/${sale.json.data.id}/refund`, { lines: [{ lineId: colaLine.id, quantity: 1 }], reason: "Returneret" });
    const refundPant = refund.json?.data?.lines?.find((l) => l.productId === pant.json.data.id);
    assert(refund.status === 201 && near(refund.json.data.grossAmount, -101) && refundPant?.quantity === -1, "refunding 1 Cola also refunds 1 deposit: -101,00", j(refund));

    await api("PUT", `/api/v1/products/${cola.json.data.id}/links`, { linkedProductIds: [] });
    const plain = await api("POST", "/api/v1/transactions", {
      lines: [{ productId: cola.json.data.id, quantity: 1 }],
      payments: [{ paymentMethodCode: "CASH", amount: 100 }],
    });
    assert(plain.status === 201 && plain.json.data.lines.length === 1, "after removing the link no deposit is added");

    // ================= Item 6: last updated =================
    await api("PATCH", `/api/v1/products/${cola.json.data.id}`, { salePrice: "110" });
    const detail = await api("GET", `/api/v1/products/${cola.json.data.id}`);
    assert(detail.json?.data?.lastChange?.byName === "Changes Tester" && detail.json?.data?.lastChange?.action === "update", "product detail shows who changed it last", JSON.stringify(detail.json?.data?.lastChange));

    // ================= Item 8: goods received with buy price =================
    const beer = await mk("Øl 33 cl", 30, "30", "8");
    await api("PATCH", `/api/v1/inventory/${beer.json.data.id}`, { trackStock: true });
    const recvIncl = await api("POST", `/api/v1/inventory/${beer.json.data.id}/movements`, { kind: "receive", quantity: 24, unitCost: "12,50", costTaxInclusive: true });
    assert(recvIncl.status === 201 && recvIncl.json?.data?.movement?.unitCost === 10 && recvIncl.json?.data?.purchasePriceUpdated === true, "receiving 24 at 12,50 incl. VAT records 10,00 excl. VAT", JSON.stringify(recvIncl.json?.data));
    const beerAfter = await api("GET", `/api/v1/products/${beer.json.data.id}`);
    assert(near(beerAfter.json?.data?.purchasePrice, 10) && beerAfter.json.data.version > beer.json.data.version, "…and that is the product's purchase price now (new version for the tills)");
    const recvKeep = await api("POST", `/api/v1/inventory/${beer.json.data.id}/movements`, { kind: "receive", quantity: 6, unitCost: "9", updatePurchasePrice: false });
    const beerKeep = await api("GET", `/api/v1/products/${beer.json.data.id}`);
    assert(recvKeep.status === 201 && recvKeep.json.data.movement.unitCost === 9 && recvKeep.json.data.purchasePriceUpdated === false && near(beerKeep.json.data.purchasePrice, 10), "a buy price can be recorded without changing the product price");
    const costOnWaste = await api("POST", `/api/v1/inventory/${beer.json.data.id}/movements`, { kind: "waste", quantity: 1, unitCost: "9" });
    assert(costOnWaste.status === 400, "a buy price is only accepted for goods received");
    const moves = await api("GET", `/api/v1/inventory/movements?productId=${beer.json.data.id}`);
    assert(moves.json?.data?.items?.some((m) => m.unitCost === 10 && m.quantity === 24), "the movement history shows the unit cost");
    assert((await auditCount(owner.id, "stock_movement")) >= 2, "stock movements are in the audit log");

    // ================= Item 10: inventory select all =================
    const bulk = await api("PATCH", "/api/v1/inventory/bulk", { productIds: [cola.json.data.id, pant.json.data.id, beer.json.data.id], trackStock: true, lowStockThreshold: 5 });
    assert(bulk.status === 200 && bulk.json?.data?.selected === 3 && bulk.json.data.updated === 3, "bulk: track stock with low level 5 for 3 products", j(bulk));
    const inv = await api("GET", "/api/v1/inventory?filter=tracked&limit=200");
    assert([cola, pant].every((p) => inv.json?.data?.items?.find((i) => i.productId === p.json.data.id)?.lowStockThreshold === 5), "the selected products now track stock");
    const bulkEmpty = await api("PATCH", "/api/v1/inventory/bulk", { productIds: [cola.json.data.id] });
    assert(bulkEmpty.status === 400, "bulk needs something to change");

    // ================= Item 9: notification recipients =================
    const notif = await api("PATCH", "/api/v1/settings/merchant", { notificationEmails: ["Leder@Example.test", "leder@example.test", "bogholder@example.test"], emailGroups: { stock: false } });
    assert(notif.status === 200 && notif.json.data.notificationEmails.length === 2 && notif.json.data.notificationEmails[0] === "leder@example.test" && notif.json.data.emailGroups.stock === false && notif.json.data.emailGroups.cash === true, "recipients are saved (deduplicated) and low-stock emails can be switched off", j(notif));
    const { getNotificationDelivery, notificationGroupOf } = await import("../src/services/settings.service.js");
    const delivery = await getNotificationDelivery(owner.id, `chg_${stamp}@example.test`);
    assert(delivery.recipients.join() === "leder@example.test,bogholder@example.test" && delivery.emailGroups.stock === false, "the alert email job uses these recipients and switches");
    assert(notificationGroupOf("out_of_stock") === "stock" && notificationGroupOf("invoice_overdue") === "billing", "alert types belong to the right groups");
    const tooManyMails = await api("PATCH", "/api/v1/settings/merchant", { notificationEmails: ["a@x.dk", "b@x.dk", "c@x.dk", "d@x.dk", "e@x.dk", "f@x.dk"] });
    assert(tooManyMails.status === 400, "at most 5 recipients");
    const backToOwner = await api("PATCH", "/api/v1/settings/merchant", { notificationEmails: [] });
    assert(backToOwner.json?.data?.usesOwnerEmail === true && backToOwner.json.data.notificationEmails[0] === `chg_${stamp}@example.test`, "an empty list goes back to the owner's email");
    const testMail = await api("POST", "/api/v1/settings/merchant/test-email");
    assert(testMail.status === 200 && testMail.json?.data?.delivered === false, "test email answers clearly when no mail server is configured", j(testMail));

    // ================= Items 11 and 16: sale and refund per payment method =================
    const today = new Date().toISOString().slice(0, 10);
    const byMethod = await api("GET", `/api/v1/reports/sales?groupBy=payment&from=${today}&to=${today}`);
    const card = byMethod.json?.data?.rows?.find((r) => r.code === "CARD");
    const cash = byMethod.json?.data?.rows?.find((r) => r.code === "CASH");
    // CARD: sale 202 (2 Cola + 2 pant), refund -101; CASH: 101 + 100
    assert(card && near(card.saleAmount, 202) && near(card.refundAmount, -101) && near(card.grossAmount, 101) && card.saleCount === 1 && card.refundCount === 1, "card: 202,00 sold, 101,00 refunded, 101,00 net", JSON.stringify(card));
    assert(cash && near(cash.saleAmount, 201) && near(cash.refundAmount, 0) && cash.saleCount === 2, "cash: 201,00 sold, nothing refunded", JSON.stringify(cash));
    const x = await api("GET", "/api/v1/reports/x");
    const xCard = x.json?.data?.paymentBreakdown?.find((p) => p.code === "CARD");
    assert(xCard && near(xCard.saleAmount, 202) && near(xCard.refundAmount, -101) && xCard.refundCount === 1, "the X-report splits each payment method into sales and refunds", JSON.stringify(xCard));
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== REVIEW ROUND 2 SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
