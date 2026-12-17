/**
 * Review round 2 (items 1-28): linked products, catalog limits, merchant settings (low margin,
 * notification recipients), inventory buy price, payment-method split, POS role keys and staff
 * schedules, create-only taxes, team roles, and the audit log.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { copenhagenClock } from "../src/utils/staffSchedule.js";
import { isAllowedForTeamRole } from "../src/services/team.service.js";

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
    const priceTooBig = await mk("Dyr", 12, "10000", "1");
    assert(priceTooBig.status === 400 && /9999\.99/.test(JSON.stringify(priceTooBig.json)), "a price above 9999.99 is rejected", j(priceTooBig));
    const maxOk = await mk("Dyreste", 13, "9999,99", "1", { sequence: 9999, unit: "kolli123" });
    assert(maxOk.status === 201 && near(maxOk.json?.data?.salePrice, 9999.99), "9999.99 DKK, sequence 9999 and an 8-character unit are accepted", j(maxOk));
    const bulkOver = await api("POST", "/api/v1/products/bulk-update", { productIds: [maxOk.json.data.id], operation: { type: "sale_price_percent", percent: 10 } });
    assert(bulkOver.status === 400 && /9999\.99/.test(bulkOver.json?.message || ""), "a bulk +10% that would pass 9999.99 is refused", j(bulkOver));

    // ================= Item 5: low margin set by the owner =================
    const settings0 = await api("GET", "/api/v1/settings/merchant");
    assert(settings0.status === 200 && settings0.json?.data?.lowMarginPct === 60 && settings0.json?.data?.notificationEmails?.[0] === `chg_${stamp}@example.test`, "settings default to 60% and the owner's email", j(settings0));
    // 100 incl. 25% VAT = 80 net; purchase 40 -> 50% margin
    const cola = await mk("Cola 0,5 l", 20, "100", "40");
    assert(cola.json?.data?.isLowMargin === true, "50% margin is low at the default 60%");
    const setPct = await api("PATCH", "/api/v1/settings/merchant", { lowMarginPct: 45 });
    assert(setPct.status === 200 && setPct.json?.data?.lowMarginPct === 45, "owner sets the low-margin level to 45%", j(setPct));
    assert(setPct.json?.data?.usesOwnerEmail === true && setPct.json.data.notificationEmails[0] === `chg_${stamp}@example.test`, "saving the margin level keeps alert emails going to the owner", j(setPct));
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
    const noMail = await api("PATCH", "/api/v1/settings/merchant", { notificationEmails: [] });
    assert(noMail.json?.data?.usesOwnerEmail === false && noMail.json.data.notificationEmails.length === 0, "an empty list turns alert emails off", j(noMail));
    const noMailTest = await api("POST", "/api/v1/settings/merchant/test-email");
    assert(noMailTest.status === 200 && noMailTest.json?.data?.delivered === false && noMailTest.json.data.recipients.length === 0, "the test email says there are no recipients", j(noMailTest));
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

    // ================= Item 18: more POS role rights =================
    const roles = await api("GET", "/api/v1/staff/roles");
    const permsOf = (name) => JSON.parse(roles.json?.data?.find((r) => r.name === name)?.permissionsBlob || "{}");
    const mgrPerms = permsOf("manager");
    const cashierPerms = permsOf("cashier");
    assert(
      ["cashInOut", "customerBalance", "catalogEdit", "systemSettings", "fullControl"].every((k) => mgrPerms[k] === true),
      "the default manager role has every new right",
      JSON.stringify(mgrPerms)
    );
    assert(cashierPerms.sale === true && cashierPerms.customerBalance === false && cashierPerms.fullControl === false, "the default cashier role does not get the new rights", JSON.stringify(cashierPerms));
    const bossRole = await api("POST", "/api/v1/staff/roles", { name: `ejer ${stamp}`, permissionsBlob: JSON.stringify({ fullControl: true }) });
    const cashierRoleId = roles.json?.data?.find((r) => r.name === "cashier")?.id;
    const cashierStaff = await api("POST", "/api/v1/staff", { username: `kasse${stamp}`, password: "2486", roleId: cashierRoleId });
    const bossStaff = await api("POST", "/api/v1/staff", { username: `chef${stamp}`, password: "7314", roleId: bossRole.json?.data?.id });
    assert(cashierStaff.status === 201 && bossStaff.status === 201, "staff accounts are created", j(bossStaff));
    const kunde = await api("POST", "/api/v1/customers", { name: "Point Kunde" });
    const kundeId = kunde.json?.data?.id;
    const noRight = await api("POST", `/api/v1/customers/${kundeId}/points`, { kind: "adjust", points: 10, reason: "Test", staffUserId: cashierStaff.json?.data?.id });
    assert(noRight.status === 403 && /customerBalance/.test(noRight.json?.message || ""), "a cashier without the customer-balance right cannot change points", j(noRight));
    const fullCtl = await api("POST", `/api/v1/customers/${kundeId}/points`, { kind: "adjust", points: 10, reason: "Test", staffUserId: bossStaff.json?.data?.id });
    assert(fullCtl.status === 201 && fullCtl.json?.data?.customer?.pointsBalance === 10, "full control grants every right (here: customer points)", j(fullCtl));

    // A paired till may change points, but only for a signed-in staff member with the right.
    const pc = await api("POST", "/api/v1/devices/pairing-codes", { name: "Kasse C" });
    const paired = await fetch(`${BASE}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ code: pc.json?.data?.code, terminalId: `C-${stamp}` }),
    }).then((r) => r.json());
    const till = async (method, path, body) => {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { Accept: "application/json", Authorization: `Bearer ${paired.data?.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    const tillNoStaff = await till("POST", `/api/v1/customers/${kundeId}/points`, { kind: "adjust", points: 5, reason: "Kasse", staffUserId: bossStaff.json?.data?.id });
    assert(tillNoStaff.status === 403 && tillNoStaff.json?.errors?.[0]?.code === "STAFF_SESSION_REQUIRED", "a till must have a signed-in cashier; naming a staffUserId is not enough", j(tillNoStaff));
    const bossOnTill = await till("POST", "/api/v1/staff/sessions/login", { username: `chef${stamp}`, password: "7314" });
    const cashierOnTill = await till("POST", "/api/v1/staff/sessions/login", { username: `kasse${stamp}`, password: "2486" });
    const bossSession = bossOnTill.json?.data?.session?.id;
    const cashierSession = cashierOnTill.json?.data?.session?.id;
    assert(bossSession && cashierSession, "staff sign in on the till", j(bossOnTill));
    const tillBoss = await till("POST", `/api/v1/customers/${kundeId}/points`, { kind: "adjust", points: 5, reason: "Kasse", staffSessionId: bossSession, staffUserId: cashierStaff.json?.data?.id });
    assert(tillBoss.status === 201 && tillBoss.json?.data?.customer?.pointsBalance === 15, "a till changes points for the signed-in staff member with the right", j(tillBoss));
    const spoof = await till("POST", `/api/v1/customers/${kundeId}/points`, { kind: "adjust", points: 5, reason: "Kasse", staffSessionId: cashierSession, staffUserId: bossStaff.json?.data?.id });
    assert(spoof.status === 403 && /customerBalance/.test(spoof.json?.message || ""), "R1: the till's staffUserId is ignored; the cashier's own role decides", j(spoof));

    // ================= Review R1/R2: till sales need a live cashier session =================
    const tillSaleBody = (extra) => ({ lines: [{ productName: "Kaffe", quantity: 1, unitPrice: 25, vatRate: 25, isTaxInclusive: true }], payments: [{ paymentMethodCode: "CASH", amount: 25 }], ...extra });
    const saleNoSession = await till("POST", "/api/v1/transactions", tillSaleBody({ staffUserId: bossStaff.json?.data?.id }));
    assert(saleNoSession.status === 403 && saleNoSession.json?.errors?.[0]?.code === "STAFF_SESSION_REQUIRED", "R1: a till sale without a cashier session is refused", j(saleNoSession));
    // Cash needs an open shift on the till's register (F-02).
    const tillShift = await till("POST", "/api/v1/shifts/open", { openingFloat: 0, staffSessionId: cashierSession });
    assert(tillShift.status === 201, "the till opens its shift with the signed-in cashier", j(tillShift));
    const saleOk = await till("POST", "/api/v1/transactions", tillSaleBody({ staffSessionId: cashierSession, staffUserId: bossStaff.json?.data?.id }));
    assert(saleOk.status === 201 && saleOk.json?.data?.staffUserId === cashierStaff.json?.data?.id, "R1: a till sale is recorded on the signed-in cashier, whatever staffUserId says", j(saleOk));
    const refundNoSession = await till("POST", `/api/v1/transactions/${saleOk.json?.data?.id}/refund`, {});
    assert(refundNoSession.status === 403 && refundNoSession.json?.errors?.[0]?.code === "STAFF_SESSION_REQUIRED", "R1: a till refund without a cashier session is refused", j(refundNoSession));
    const portalSession = await api("POST", "/api/v1/staff/sessions/login", { username: `chef${stamp}`, password: "7314" });
    const otherRegister = await till("POST", "/api/v1/transactions", tillSaleBody({ staffSessionId: portalSession.json?.data?.session?.id }));
    assert(otherRegister.status === 403 && otherRegister.json?.errors?.[0]?.code === "STAFF_SESSION_OTHER_REGISTER", "R1: a session from another register (or the portal) cannot be used on this till", j(otherRegister));
    await executeQuery(`UPDATE pos_staff_sessions SET login_time = NOW() - INTERVAL '13 hours' WHERE id = $1`, [bossSession]);
    const oldSession = await till("POST", "/api/v1/transactions", tillSaleBody({ staffSessionId: bossSession }));
    assert(oldSession.status === 401 && oldSession.json?.errors?.[0]?.code === "STAFF_SESSION_EXPIRED", "R2: a cashier session older than 12 hours is refused", j(oldSession));
    const [{ logout_time: autoClosed }] = (await executeQuery(`SELECT logout_time FROM pos_staff_sessions WHERE id = $1`, [bossSession])).rows;
    assert(autoClosed, "R2: the expired session is closed (and logged as a logout)");
    const activeList = await api("GET", "/api/v1/staff/sessions?activeOnly=true");
    assert(!(activeList.json?.data ?? []).some((r) => r.id === bossSession), "R2: an expired session is not listed as signed in", j(activeList));
    const ended = await till("POST", "/api/v1/transactions", tillSaleBody({ staffSessionId: bossSession }));
    assert(ended.status === 409 && ended.json?.errors?.[0]?.code === "STAFF_SESSION_ENDED", "a logged-out session is refused", j(ended));
    const offNow = await api("PATCH", `/api/v1/staff/${cashierStaff.json?.data?.id}`, { loginDays: 1 << ((copenhagenClock().day + 3) % 7) });
    const outsideHours = await till("POST", "/api/v1/transactions", tillSaleBody({ staffSessionId: cashierSession }));
    assert(offNow.status === 200 && outsideHours.status === 403 && outsideHours.json?.errors?.[0]?.code === "STAFF_OUTSIDE_HOURS", "R2: allowed days and hours are checked again on every sale, not only at login", j(outsideHours));
    await api("PATCH", `/api/v1/staff/${cashierStaff.json?.data?.id}`, { loginDays: 127 });

    // ================= Item 19: staff expiry and allowed hours =================
    const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString("en-CA", { timeZone: "Europe/Copenhagen" });
    const expiredStaff = await api("POST", "/api/v1/staff", { username: `gl${stamp}`, password: "5827", roleId: cashierRoleId, expiresAt: yesterday });
    assert(expiredStaff.status === 201 && expiredStaff.json?.data?.expiresAt, "a staff account can be given an end date", j(expiredStaff));
    const expLogin = await api("POST", "/api/v1/staff/sessions/login", { username: `gl${stamp}`, password: "5827" });
    assert(expLogin.status === 403 && /expired on \d{2}\.\d{2}\.\d{4}/.test(expLogin.json?.message || ""), "an expired account cannot log in, with the date in the message", j(expLogin));
    const expWrongPin = await api("POST", "/api/v1/staff/sessions/login", { username: `gl${stamp}`, password: "0000" });
    assert(expWrongPin.status === 401, "a wrong PIN still gets the generic message (nothing revealed)");
    const expPoints = await api("POST", `/api/v1/customers/${kundeId}/points`, { kind: "adjust", points: 1, reason: "x", staffUserId: expiredStaff.json?.data?.id });
    assert(expPoints.status === 403 && /expired/.test(expPoints.json?.message || ""), "an expired account cannot act either", j(expPoints));

    const { day: todayIdx } = copenhagenClock();
    const notToday = 1 << ((todayIdx + 3) % 7);
    const offDay = await api("PATCH", `/api/v1/staff/${cashierStaff.json?.data?.id}`, { loginDays: notToday });
    assert(offDay.status === 200 && offDay.json?.data?.loginDays === notToday, "allowed login days are saved");
    const offLogin = await api("POST", "/api/v1/staff/sessions/login", { username: `kasse${stamp}`, password: "2486" });
    assert(offLogin.status === 403 && /may not log in at this time \(/.test(offLogin.json?.message || ""), "login outside the allowed days is refused with the schedule", j(offLogin));
    const allDay = await api("PATCH", `/api/v1/staff/${cashierStaff.json?.data?.id}`, { loginDays: 127, loginFrom: "00:00", loginTo: "23:59" });
    assert(allDay.status === 200 && allDay.json?.data?.loginDays === null && allDay.json?.data?.loginFrom === "00:00", "every day is stored as no day limit; hours are saved", j(allDay));
    const okLogin = await api("POST", "/api/v1/staff/sessions/login", { username: `kasse${stamp}`, password: "2486" });
    assert(okLogin.status === 200 || okLogin.status === 201, "login inside the allowed hours works", j(okLogin));
    const halfWindow = await api("PATCH", `/api/v1/staff/${cashierStaff.json?.data?.id}`, { loginFrom: "08:00" });
    assert(halfWindow.status === 400, "a from-time without a to-time is rejected");
    const badTime = await api("POST", "/api/v1/staff", { username: `bt${stamp}`, password: "3816", loginFrom: "25:00", loginTo: "26:00" });
    assert(badTime.status === 400, "an impossible time is rejected");

    // ================= Item 19a: test cashier login explains every outcome =================
    const login = (username, password, deviceId) => api("POST", "/api/v1/staff/sessions/login", { username, password, ...(deviceId ? { deviceId } : {}) });
    const codeOf = (r) => r.json?.errors?.[0]?.code;
    const limitProbe = await fetch(`${BASE}/api/v1/staff/sessions/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: owner.cookie },
      body: JSON.stringify({ username: `probe${stamp}`, password: "0000" }),
    });
    assert(limitProbe.headers.get("ratelimit-limit") === "60", "a shop's tills may make 60 cashier logins per 15 minutes from one address", String(limitProbe.headers.get("ratelimit-limit")));
    const unknownUser = await login(`nobody${stamp}`, "1234");
    const wrongPin = await login(`kasse${stamp}`, "9999");
    assert(unknownUser.status === 401 && wrongPin.status === 401 && codeOf(unknownUser) === "STAFF_BAD_CREDENTIALS" && codeOf(wrongPin) === "STAFF_BAD_CREDENTIALS",
      "an unknown user and a wrong PIN get the same answer", JSON.stringify([codeOf(unknownUser), codeOf(wrongPin)]));
    const offStaff = await api("POST", "/api/v1/staff", { username: `sluk${stamp}`, password: "2468", roleId: cashierRoleId, active: false });
    const offRight = await login(`sluk${stamp}`, "2468");
    const offWrong = await login(`sluk${stamp}`, "1357");
    assert(offStaff.status === 201 && offRight.status === 403 && codeOf(offRight) === "STAFF_INACTIVE" && /switched off/.test(offRight.json?.message || "") && offWrong.status === 401,
      "a switched-off account is named as such, but only with the right PIN", JSON.stringify([offRight.status, codeOf(offRight), offWrong.status]));
    assert(codeOf(expLogin) === "STAFF_EXPIRED" && expLogin.json.errors[0].expiresAt, "an expired account gives its reason code and date", JSON.stringify(expLogin.json?.errors));
    assert(codeOf(offLogin) === "STAFF_OUTSIDE_HOURS" && offLogin.json.errors[0].loginDays === notToday, "outside hours gives its reason code and the allowed days", JSON.stringify(offLogin.json?.errors));
    const lockStaff = await api("POST", "/api/v1/staff", { username: `laas${stamp}`, password: "8642", roleId: cashierRoleId });
    // Five wrong PINs lock the account (counted in contract.test.js); set that state directly to stay under the per-IP login limit.
    await executeQuery(`UPDATE pos_staff_accounts SET failed_login_count = 5, locked_until = NOW() + INTERVAL '15 minutes' WHERE id = $1`, [lockStaff.json?.data?.id]);
    const locked = await login(`laas${stamp}`, "8642");
    assert(lockStaff.status === 201 && locked.status === 429 && codeOf(locked) === "STAFF_LOCKED" && new Date(locked.json.errors[0].lockedUntil).getTime() > Date.now(),
      "after 5 wrong PINs the account is locked, with the time it opens again", JSON.stringify([locked.status, locked.json?.errors]));
    const noReg = await login(`kasse${stamp}`, "2486", "00000000-0000-4000-8000-000000000000");
    assert(noReg.status === 404 && codeOf(noReg) === "REGISTER_NOT_FOUND", "an unknown register is named", j(noReg));
    await executeQuery(`UPDATE pos_registers SET last_heartbeat_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [paired.data?.register?.id]);
    const onTill = await login(`kasse${stamp}`, "2486", paired.data?.register?.id);
    const d = onTill.json?.data;
    assert(
      onTill.status === 200 && d?.role?.name === "cashier" && JSON.stringify(d.role.rights) === JSON.stringify(["sale", "shiftClose"]) &&
        d.register?.name === "Kasse C" && d.register.lastHeartbeatAt && d.warnings.includes("REGISTER_OFFLINE") && !d.warnings.includes("NO_ROLE"),
      "a successful test shows the role's rights, the register and its last contact, and warns when it is offline",
      JSON.stringify(d && { role: d.role, register: d.register, warnings: d.warnings })
    );
    const noRoleStaff = await api("POST", "/api/v1/staff", { username: `uden${stamp}`, password: "1122", roleId: null });
    const noRole = await login(`uden${stamp}`, "1122");
    assert(noRoleStaff.status === 201 && noRole.status === 200 && noRole.json.data.role === null && noRole.json.data.warnings.includes("NO_ROLE"), "a cashier without a role is warned about", j(noRole));

    // ================= Item 20: taxes and accounts are create-only =================
    const renameTax = await api("PATCH", `/api/v1/taxes/${tax25.json.data.id}`, { rate: "12" });
    assert(renameTax.status === 400 && /cannot be changed/.test(JSON.stringify(renameTax.json)), "a VAT rate's rate cannot be edited", j(renameTax));
    const delTax = await api("DELETE", `/api/v1/taxes/${tax25.json.data.id}`);
    assert(delTax.status === 405 && /Deactivate/.test(delTax.json?.message || ""), "a VAT rate cannot be deleted (405, deactivate instead)", j(delTax));
    const otherTax = await api("POST", "/api/v1/taxes", { name: `Moms B ${stamp}`, rate: "25", isDefault: true, isActive: true });
    const makeDefault = await api("PATCH", `/api/v1/taxes/${tax25.json.data.id}`, { isDefault: true });
    const taxList2 = await api("GET", "/api/v1/taxes");
    assert(
      makeDefault.status === 200 && makeDefault.json?.data?.isDefault === true && taxList2.json.data.filter((t) => t.isDefault).map((t) => t.id).join() === tax25.json.data.id,
      "setting a new default clears the old one",
      j(makeDefault)
    );
    const offDefault = await api("PATCH", `/api/v1/taxes/${tax25.json.data.id}`, { isActive: false });
    assert(offDefault.status === 409, "the default VAT rate cannot be deactivated", j(offDefault));
    const unDefault = await api("PATCH", `/api/v1/taxes/${tax25.json.data.id}`, { isDefault: false });
    assert(unDefault.status === 409, "there is always a default VAT rate", j(unDefault));
    await api("PATCH", `/api/v1/taxes/${otherTax.json.data.id}`, { isDefault: true });
    const deact = await api("PATCH", `/api/v1/taxes/${tax25.json.data.id}`, { isActive: false });
    assert(deact.status === 200 && deact.json?.data?.isActive === false, "a non-default VAT rate can be deactivated", j(deact));
    const pickInactive = await mk("Ny vare", 77, "10");
    assert(pickInactive.status === 409 && /inactive/.test(pickInactive.json?.message || ""), "an inactive VAT rate cannot be picked for a new product", j(pickInactive));
    const keepInactive = await api("PATCH", `/api/v1/products/${cola.json.data.id}`, { name: "Cola 0,5 l", taxId: tax25.json.data.id });
    assert(keepInactive.status === 200, "products that already use it keep working", j(keepInactive));
    await api("PATCH", `/api/v1/taxes/${tax25.json.data.id}`, { isActive: true });
    const acct = await api("POST", "/api/v1/revenue-accounts", { code: `R${String(stamp).slice(-5)}`, name: "Salg", isDefault: false, isActive: true });
    const acctEdit = await api("PATCH", `/api/v1/revenue-accounts/${acct.json?.data?.id}`, { name: "Andet" });
    const acctDel = await api("DELETE", `/api/v1/revenue-accounts/${acct.json?.data?.id}`);
    const acctOff = await api("PATCH", `/api/v1/revenue-accounts/${acct.json?.data?.id}`, { isActive: false });
    assert(acctEdit.status === 400 && acctDel.status === 405 && acctOff.status === 200 && acctOff.json?.data?.isActive === false, "revenue accounts: no edit, no delete, can be deactivated", j(acctEdit) + j(acctDel) + j(acctOff));
    assert((await auditCount(owner.id, "tax")) >= 4, "VAT rate changes are in the audit log");

    // ================= Item 22: team role matrix =================
    const can = (role, method, path) => isAllowedForTeamRole(role, method, path);
    const matrix = [
      // [role, method, path, expected]
      ["administrator", "PATCH", "/taxes/x", true],
      ["administrator", "POST", "/billing/subscription", false],
      ["administrator", "POST", "/team/invitations", true],
      ["administrator", "GET", "/team", true],
      ["manager", "GET", "/team", false],
      ["supervisor", "GET", "/team", false],
      ["accountant", "GET", "/team", false],
      ["administrator", "PATCH", "/auth/me", false],
      ["manager", "POST", "/products", true],
      ["manager", "PUT", "/products/x/links", true], // R3: linked products
      ["manager", "PATCH", "/inventory/bulk", true],
      ["supervisor", "POST", "/inventory/x/movements", true],
      ["supervisor", "PATCH", "/inventory/x", false], // R4: stock settings are for managers and up
      ["supervisor", "PATCH", "/inventory/bulk", false],
      ["manager", "POST", "/shifts/open", true],
      ["manager", "POST", "/payments/intents", true],
      ["manager", "PATCH", "/taxes/x", true],
      ["manager", "POST", "/billing/subscription", false],
      ["supervisor", "POST", "/transactions", true],
      ["supervisor", "POST", "/shifts/open", true],
      ["supervisor", "POST", "/shifts/x/close", true],
      ["supervisor", "POST", "/payments/intents", true],
      ["supervisor", "POST", "/customers/x/points", true],
      ["supervisor", "POST", "/reports/z", true],
      ["supervisor", "POST", "/notifications/read-all", true],
      ["supervisor", "POST", "/products", false],
      ["supervisor", "PATCH", "/taxes/x", false],
      ["supervisor", "POST", "/staff", false],
      ["supervisor", "PATCH", "/settings/merchant", false],
      ["supervisor", "POST", "/devices/pairing-codes", false],
      ["accountant", "GET", "/transactions", true],
      ["accountant", "POST", "/compliance/saft-exports", true],
      ["accountant", "POST", "/transactions", false],
    ];
    const wrong = matrix.filter(([r, m, p, want]) => can(r, m, p) !== want);
    assert(wrong.length === 0, "team roles: administrator, manager, supervisor and accountant rights match the plan", JSON.stringify(wrong));

    // ================= Item 28: activity log =================
    const log = await api("GET", "/api/v1/compliance/audit-logs?limit=200");
    const rows = log.json?.data ?? [];
    assert(log.status === 200 && rows.length > 0 && rows.every((r) => r.merchantId === owner.id), "the activity log lists only this merchant's changes", j(log));
    assert(rows.some((r) => r.actorUserId === owner.id && r.actorName === "Changes Tester"), "each entry carries the name of who made it", JSON.stringify(rows[0]));
    const byActor = await api("GET", `/api/v1/compliance/audit-logs?actorUserId=${encodeURIComponent(owner.id)}&limit=200`);
    assert(byActor.status === 200 && byActor.json.data.length > 0 && byActor.json.data.every((r) => r.actorUserId === owner.id), "filtering by a (non-UUID) login id works", j(byActor));
    const upper = await api("GET", `/api/v1/compliance/audit-logs?search=${encodeURIComponent(`MOMS ${stamp}`)}`);
    assert(upper.status === 200 && upper.json.data.some((r) => r.entityType === "tax"), "search ignores upper/lower case", j(upper));
    const byName = await api("GET", "/api/v1/compliance/audit-logs?search=changes%20tester&limit=5");
    assert(byName.status === 200 && byName.json.data.length > 0, "search also matches the person's name", j(byName));
    const wildcard = await api("GET", "/api/v1/compliance/audit-logs?search=%25_%25");
    assert(wildcard.status === 200 && wildcard.json.data.length === 0, "% and _ in the search are taken literally", j(wildcard));
    const byArea = await api("GET", "/api/v1/compliance/audit-logs?entityType=tax&limit=200");
    assert(byArea.status === 200 && byArea.json.data.length > 0 && byArea.json.data.every((r) => r.entityType === "tax"), "filtering by area works", j(byArea));
    const logDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Copenhagen" }).format(new Date());
    const todayRows = await api("GET", `/api/v1/compliance/audit-logs?from=${logDay}&to=${logDay}&limit=200`);
    assert(todayRows.status === 200 && todayRows.json.data.length === rows.length, "a from/to date range is read as whole Danish days", `${todayRows.json?.data?.length} vs ${rows.length}`);
    const past = await api("GET", "/api/v1/compliance/audit-logs?from=2020-01-01&to=2020-01-31");
    assert(past.status === 200 && past.json.data.length === 0, "a range in the past is empty", j(past));
    const backwards = await api("GET", "/api/v1/compliance/audit-logs?from=2026-12-08&to=2026-12-01");
    assert(backwards.status === 400, "an end date before the start date is refused", j(backwards));
    const badDate = await api("GET", "/api/v1/compliance/audit-logs?from=2026-12-08T10:00");
    assert(badDate.status === 400, "a time without a time zone is refused", j(badDate));
    const facets = await api("GET", "/api/v1/compliance/audit-logs/facets");
    assert(
      facets.status === 200 && facets.json.data.entityTypes.includes("tax") && facets.json.data.actors.some((a) => a.id === owner.id && a.name === "Changes Tester"),
      "the filter lists give the areas and the people in the log",
      j(facets)
    );
    const csvRes = await fetch(`${BASE}/api/v1/compliance/audit-logs?format=csv&entityType=tax`, { headers: { Origin: ORIGIN, Cookie: owner.cookie } });
    const csv = await csvRes.text();
    const csvLines = csv.replace(/^﻿/, "").trim().split(/\r?\n/);
    assert(
      csvRes.status === 200 && /text\/csv/.test(csvRes.headers.get("content-type") || "") && /aktivitetslog-/.test(csvRes.headers.get("content-disposition") || "") &&
        csvLines[0].startsWith("Tidspunkt;Bruger") && csvLines.length === byArea.json.data.length + 1,
      "the CSV export has one line per matching entry, with the person's name",
      `${csvRes.status} ${csvLines[0]} ${csvLines.length}`
    );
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
