/**
 * Phase 5 suite: inventory, notifications, customers & loyalty, subscription billing.
 */
import { env } from "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import {provisionTestStaff} from "./helpers/platform.js";
import { auth } from "../src/config/auth.js";
import { resetNotificationChecks } from "../src/services/notification.service.js";
import { isAllowedForTeamRole } from "../src/services/team.service.js";

const PORT = 5077;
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
const near = (a, b, tol = 0.005) => Math.abs(Number(a) - Number(b)) < tol;

function client(cookie) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("content-type") || "";
    const json = type.includes("application/json") ? await res.json().catch(() => null) : null;
    const text = json ? null : await res.text().catch(() => "");
    return { status: res.status, json, text };
  };
}

async function createMerchant(email, cvr, { role = "merchant" } = {}) {
  const password = "Saas#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Saas Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Lager ApS', "addressStreet" = 'Algade', "addressNumber" = '9',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, role = $2,
       "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $3;`,
    [cvr, role, email.toLowerCase()]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return res.headers.get("set-cookie");
}

const freeLine = (name, price) => ({ productName: name, quantity: 1, unitPrice: price, vatRate: 25, isTaxInclusive: true });
const cash = (amount) => [{ paymentMethodCode: "CASH", amount }];

async function run() {
  console.log("=== STARTING PHASE 5 (SAAS) SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();

  try {
    const api = client(await createMerchant(`saas_${stamp}@example.test`, String(stamp + 11).slice(-8)));
    const other = client(await createMerchant(`saas2_${stamp}@example.test`, String(stamp + 12).slice(-8)));

    // =============================== INVENTORY ===============================
    const tax = await api("POST", "/api/v1/taxes", { name: `Moms ${stamp}`, rate: "25", isDefault: false, isActive: true });
    const cat = await api("POST", "/api/v1/categories", { name: `Drikke ${stamp}`, sequence: 1, isActive: true });
    const prod = await api("POST", "/api/v1/products", {
      barcode: `57${String(stamp).slice(-10)}`, name: "Øl", salePrice: "20,00", purchasePrice: "8,00",
      categoryId: cat.json?.data?.id, taxId: tax.json?.data?.id, isTaxInclusive: true, isActive: true,
    });
    const PID = prod.json?.data?.id;
    assert(prod.status === 201 && PID, "setup: product", JSON.stringify(prod.json).slice(0, 200));

    const inv0 = await api("GET", "/api/v1/inventory?filter=all");
    const item0 = inv0.json?.data?.items?.find((i) => i.productId === PID);
    assert(inv0.status === 200 && item0?.status === "untracked" && item0.trackStock === false, "a new product does not track stock", JSON.stringify(item0));

    const notTracked = await api("POST", `/api/v1/inventory/${PID}/movements`, { kind: "receive", quantity: 5 });
    assert(notTracked.status === 409, "stock cannot be received before tracking is turned on");

    const on = await api("PATCH", `/api/v1/inventory/${PID}`, { trackStock: true, lowStockThreshold: "3", initialQuantity: 10 });
    assert(on.status === 200 && on.json?.data?.stockQuantity === 10 && on.json.data.lowStockThreshold === 3 && on.json.data.status === "ok", "tracking on with an opening count of 10 and low threshold 3", JSON.stringify(on.json));

    const steps = [
      [{ kind: "receive", quantity: "5" }, 15, "received 5 → 15"],
      [{ kind: "waste", quantity: 2, reason: "Knust flaske" }, 13, "wasted 2 → 13"],
      [{ kind: "count", quantity: 12 }, 12, "counted 12 → 12"],
      [{ kind: "adjust", quantity: -1, reason: "Fejlscanning" }, 11, "correction -1 → 11"],
    ];
    for (const [body, expected, name] of steps) {
      const r = await api("POST", `/api/v1/inventory/${PID}/movements`, body);
      assert(r.status === 201 && r.json?.data?.item?.stockQuantity === expected && r.json.data.movement?.balanceAfter === expected, name, JSON.stringify([r.status, r.json?.message, r.json?.data?.item?.stockQuantity]));
    }
    const zero = await api("POST", `/api/v1/inventory/${PID}/movements`, { kind: "adjust", quantity: 0 });
    assert(zero.status === 400, "a zero correction is rejected");
    const negCount = await api("POST", `/api/v1/inventory/${PID}/movements`, { kind: "count", quantity: -3 });
    assert(negCount.status === 400, "a negative count is rejected");
    const foreign = await other("POST", `/api/v1/inventory/${PID}/movements`, { kind: "receive", quantity: 1 });
    assert(foreign.status === 404, "another merchant cannot change this product's stock");

    const sale1 = await api("POST", "/api/v1/transactions", { lines: [{ productId: PID, quantity: 9 }], payments: cash(180) });
    assert(sale1.status === 201, "live sale of 9", JSON.stringify(sale1.json?.message));
    let lvl = (await api("GET", `/api/v1/inventory?search=${encodeURIComponent("Øl")}`)).json?.data?.items?.find((i) => i.productId === PID);
    assert(lvl?.stockQuantity === 2 && lvl.status === "low", "the sale took 9 off the shelf: 2 left, flagged low", JSON.stringify(lvl));

    const trainingSale = await api("POST", "/api/v1/transactions", { isTraining: true, lines: [{ productId: PID, quantity: 1 }], payments: cash(20) });
    lvl = (await api("GET", "/api/v1/inventory?filter=low")).json?.data?.items?.find((i) => i.productId === PID);
    assert(trainingSale.status === 201 && lvl?.stockQuantity === 2, "a training sale does not move stock", JSON.stringify(lvl));

    const sale2 = await api("POST", "/api/v1/transactions", { lines: [{ productId: PID, quantity: 2 }], payments: cash(40) });
    const out = await api("GET", "/api/v1/inventory?filter=out");
    lvl = out.json?.data?.items?.find((i) => i.productId === PID);
    assert(sale2.status === 201 && lvl?.stockQuantity === 0 && lvl.status === "out" && out.json?.data?.summary?.outCount >= 1, "selling the last 2 empties the shelf", JSON.stringify(out.json?.data?.summary));

    const ref1 = await api("POST", `/api/v1/transactions/${sale2.json.data.id}/refund`, { lines: [{ lineId: sale2.json.data.lines[0].id, quantity: 1 }], reason: "Retur" });
    lvl = (await api("GET", "/api/v1/inventory")).json?.data?.items?.find((i) => i.productId === PID);
    assert(ref1.status === 201 && lvl?.stockQuantity === 1, "a returned unit goes back in stock", JSON.stringify([ref1.status, ref1.json?.message, lvl?.stockQuantity]));
    const ref2 = await api("POST", `/api/v1/transactions/${sale2.json.data.id}/refund`, { restock: false, reason: "Defekt" });
    lvl = (await api("GET", "/api/v1/inventory")).json?.data?.items?.find((i) => i.productId === PID);
    assert(ref2.status === 201 && lvl?.stockQuantity === 1, "restock: false refunds without putting damaged goods back", JSON.stringify([ref2.status, ref2.json?.message, lvl?.stockQuantity]));

    const moves = await api("GET", `/api/v1/inventory/movements?productId=${PID}`);
    const kinds = (moves.json?.data?.items || []).map((m) => m.kind).reverse();
    assert(
      JSON.stringify(kinds) === JSON.stringify(["count", "receive", "waste", "count", "adjust", "sale", "sale", "refund"]),
      "movement history records every change in order",
      JSON.stringify(kinds)
    );
    const saleMove = moves.json?.data?.items?.find((m) => m.kind === "sale" && m.transactionId === sale1.json.data.id);
    assert(saleMove?.quantity === -9 && saleMove.productName === "Øl", "a sale movement links to its receipt", JSON.stringify(saleMove));
    const value = (await api("GET", "/api/v1/inventory")).json?.data?.summary?.stockValue;
    assert(near(value, 8), "stock value = 1 unit × purchase price 8,00", String(value));

    let blocked = false;
    try {
      await executeQuery(`UPDATE stock_movements SET quantity_milli = 0 WHERE product_id = $1`, [PID]);
    } catch {
      blocked = true;
    }
    assert(blocked, "stock movement history cannot be edited (append-only)");

    // ============================= NOTIFICATIONS =============================
    let notes = await api("GET", "/api/v1/notifications");
    const types = (notes.json?.data?.items || []).map((n) => n.type);
    assert(types.includes("low_stock") && types.includes("out_of_stock"), "low-stock and out-of-stock alerts were raised", JSON.stringify(types));
    const lowNote = notes.json?.data?.items?.find((n) => n.type === "low_stock");
    assert(lowNote?.data?.productId === PID && lowNote.data.quantity === 2 && lowNote.link === "/dashboard/inventory", "the alert carries product, level and a link", JSON.stringify(lowNote));
    assert(types.filter((t) => t === "low_stock").length === 1, "one alert per drop below the threshold");

    const shift = await api("POST", "/api/v1/shifts/open", { openingFloat: 100 });
    const closed = await api("POST", `/api/v1/shifts/${shift.json?.data?.id}/close`, { closingCashCounted: 90 });
    notes = await api("GET", "/api/v1/notifications");
    const diff = notes.json?.data?.items?.find((n) => n.type === "shift_difference");
    assert(closed.status === 200 && diff?.data?.difference === -10 && diff.severity === "warning", "a cash difference at shift close raises an alert", JSON.stringify([closed.status, diff]));

    await api("POST", "/api/v1/registers/heartbeat", { terminalId: `OFF-${stamp}`, name: "Kasse Bag", status: "online", lastSyncedVersion: 0, pendingQueueCount: 0 });
    await executeQuery(`UPDATE pos_registers SET last_heartbeat_at = NOW() - INTERVAL '30 minutes' WHERE terminal_id = $1`, [`OFF-${stamp}`]);
    resetNotificationChecks();
    notes = await api("GET", "/api/v1/notifications");
    resetNotificationChecks();
    notes = await api("GET", "/api/v1/notifications");
    const offline = notes.json?.data?.items?.filter((n) => n.type === "register_offline") || [];
    assert(offline.length === 1 && offline[0].data.terminalId === `OFF-${stamp}`, "a silent register is reported offline exactly once", JSON.stringify(offline));

    const before = notes.json.data.unreadCount;
    const read = await api("POST", `/api/v1/notifications/${lowNote.id}/read`);
    const afterOne = (await api("GET", "/api/v1/notifications")).json?.data?.unreadCount;
    assert(read.status === 200 && read.json?.data?.readAt && afterOne === before - 1, "marking one alert read lowers the unread count", `${before} -> ${afterOne}`);
    const otherRead = await other("POST", `/api/v1/notifications/${lowNote.id}/read`);
    assert(otherRead.status === 404, "another merchant cannot touch these alerts");
    const all = await api("POST", "/api/v1/notifications/read-all");
    const unreadOnly = await api("GET", "/api/v1/notifications?unreadOnly=true");
    assert(all.status === 200 && unreadOnly.json?.data?.unreadCount === 0 && unreadOnly.json.data.items.length === 0, "mark all read", JSON.stringify(unreadOnly.json?.data));
    const otherNotes = await other("GET", "/api/v1/notifications");
    assert(!(otherNotes.json?.data?.items || []).some((n) => n.data?.productId === PID), "alerts are private to the merchant");

    // ========================== CUSTOMERS & LOYALTY ==========================
    const loy0 = await api("GET", "/api/v1/loyalty/settings");
    assert(loy0.status === 200 && loy0.json?.data?.enabled === false && loy0.json.data.pointsPerDkk === 1, "loyalty is off by default");

    const anna = await api("POST", "/api/v1/customers", { name: "Anna Jensen", email: "Anna@Example.dk", phone: "+45 12 34 56 78", marketingConsent: true });
    const AID = anna.json?.data?.id;
    assert(anna.status === 201 && anna.json.data.customerNumber === 1 && anna.json.data.email === "anna@example.dk" && anna.json.data.phone === "+4512345678" && anna.json.data.marketingConsentAt, "create customer (no. 1, email lowercased, phone normalised, consent time recorded)", JSON.stringify(anna.json));
    const dup = await api("POST", "/api/v1/customers", { name: "Anna 2", email: "ANNA@example.dk" });
    assert(dup.status === 409 && /email/.test(dup.json?.message || ""), "duplicate email is refused", JSON.stringify(dup.json));
    const badEmail = await api("POST", "/api/v1/customers", { name: "X", email: "nope" });
    assert(badEmail.status === 400, "invalid email is refused");
    const bo = await api("POST", "/api/v1/customers", { name: "Bo Hansen" });
    assert(bo.status === 201 && bo.json?.data?.customerNumber === 2, "second customer gets no. 2");
    const byPhone = await api("GET", `/api/v1/customers?search=${encodeURIComponent("12 34")}`);
    assert(byPhone.json?.data?.items?.length === 1 && byPhone.json.data.items[0].id === AID, "find a customer by phone number", JSON.stringify(byPhone.json?.data?.items?.map((c) => c.name)));

    const loy = await api("PUT", "/api/v1/loyalty/settings", { enabled: true, pointsPerDkk: 1, rewardThresholdPoints: 100, rewardDescription: "Gratis kaffe" });
    assert(loy.status === 200 && loy.json?.data?.enabled === true && loy.json.data.rewardDescription === "Gratis kaffe", "turn loyalty on: 1 point per DKK");

    const cs1 = await api("POST", "/api/v1/transactions", { customerId: AID, lines: [freeLine("Kaffe", 100)], payments: cash(100) });
    assert(cs1.status === 201 && cs1.json?.data?.customerId === AID && cs1.json.data.loyalty?.pointsEarned === 100, "a 100 DKK sale earns 100 points", JSON.stringify([cs1.status, cs1.json?.message, cs1.json?.data?.loyalty]));
    const cst = await api("POST", "/api/v1/transactions", { isTraining: true, customerId: AID, lines: [freeLine("Kaffe", 100)], payments: cash(100) });
    assert(cst.status === 201 && !cst.json?.data?.loyalty, "a training sale earns nothing");
    let a = (await api("GET", `/api/v1/customers/${AID}`)).json?.data;
    assert(a?.pointsBalance === 100 && a.visitCount === 1 && near(a.totalSpent, 100) && a.receipts.length === 1 && a.ledger[0]?.kind === "earn", "customer: 100 points, 1 visit, 100 DKK spent, training excluded", JSON.stringify({ b: a?.pointsBalance, v: a?.visitCount, s: a?.totalSpent, r: a?.receipts?.length }));

    const cs2 = await api("POST", "/api/v1/transactions", { customerId: AID, lines: [freeLine("Kage", 60), freeLine("Te", 40)], payments: cash(100) });
    const teLine = cs2.json?.data?.lines?.find((l) => l.productName === "Te");
    const pr = await api("POST", `/api/v1/transactions/${cs2.json?.data?.id}/refund`, { lines: [{ lineId: teLine?.id, quantity: 1 }] });
    a = (await api("GET", `/api/v1/customers/${AID}`)).json?.data;
    assert(pr.status === 201 && pr.json?.data?.loyalty?.pointsReversed === 40 && a.pointsBalance === 160 && pr.json.data.customerId === AID, "refunding 40 of 100 DKK takes back 40 points (balance 160)", JSON.stringify([pr.status, pr.json?.message, pr.json?.data?.loyalty, a?.pointsBalance]));
    const rest = await api("POST", `/api/v1/transactions/${cs2.json?.data?.id}/refund`, {});
    a = (await api("GET", `/api/v1/customers/${AID}`)).json?.data;
    assert(rest.status === 201 && rest.json?.data?.loyalty?.pointsReversed === 60 && a.pointsBalance === 100 && near(a.totalSpent, 100), "refunding the rest takes back the remaining 60 (balance 100, spend 100)", JSON.stringify([rest.status, rest.json?.data?.loyalty, a?.pointsBalance, a?.totalSpent]));

    const tooMany = await api("POST", `/api/v1/customers/${AID}/points`, { kind: "redeem", points: 500 });
    assert(tooMany.status === 400 && /exactly 100/.test(tooMany.json?.message || ""), "a reward costs exactly the threshold (100), not 500", JSON.stringify([tooMany.status, tooMany.json?.message]));
    const noReason = await api("POST", `/api/v1/customers/${AID}/points`, { kind: "adjust", points: 20 });
    assert(noReason.status === 400, "a correction needs a reason");
    const adj = await api("POST", `/api/v1/customers/${AID}/points`, { kind: "adjust", points: 20, reason: "Kompensation" });
    const red = await api("POST", `/api/v1/customers/${AID}/points`, { kind: "redeem", points: 100, reason: "Gratis kaffe" });
    assert(adj.status === 201 && red.status === 201 && red.json?.data?.customer?.pointsBalance === 20 && red.json.data.entry.points === -100, "adjust +20, redeem 100 → 20 left", JSON.stringify(red.json?.data));
    const below = await api("POST", `/api/v1/customers/${AID}/points`, { kind: "redeem" });
    assert(below.status === 409 && /reward needs 100/.test(below.json?.message || ""), "no reward below the threshold (20 of 100 points)", JSON.stringify([below.status, below.json?.message]));

    const otherGet = await other("GET", `/api/v1/customers/${AID}`);
    const otherSale = await other("POST", "/api/v1/transactions", { customerId: AID, lines: [freeLine("Kaffe", 10)], payments: cash(10) });
    assert(otherGet.status === 404 && otherSale.status === 404, "another merchant cannot see or use this customer");

    const upd = await api("PATCH", `/api/v1/customers/${AID}`, { marketingConsent: false, notes: "Stamkunde" });
    assert(upd.status === 200 && upd.json?.data?.marketingConsent === false && upd.json.data.marketingConsentAt === null && upd.json.data.notes === "Stamkunde", "withdrawing marketing consent clears the consent time");

    const erase = await api("DELETE", `/api/v1/customers/${AID}`);
    assert(erase.status === 200 && erase.json?.data?.anonymized === true && erase.json.data.name === "Anonymised customer" && erase.json.data.email === null && erase.json.data.phone === null && erase.json.data.pointsBalance === 0, "GDPR erasure removes personal data and writes off points", JSON.stringify(erase.json?.data));
    const erasedSale = await api("POST", "/api/v1/transactions", { customerId: AID, lines: [freeLine("Kaffe", 10)], payments: cash(10) });
    assert(erasedSale.status === 409, "an erased customer cannot be added to new sales");
    const keptLink = await api("GET", `/api/v1/transactions/${cs1.json.data.id}`);
    assert(keptLink.json?.data?.customerId === AID, "old receipts keep their (now anonymous) customer link");
    const hidden = await api("GET", "/api/v1/customers");
    assert(!(hidden.json?.data?.items || []).some((c) => c.id === AID), "erased customers are hidden from the list");
    const journal = await executeQuery(`SELECT data FROM electronic_journal_events WHERE transaction_id = $1`, [cs1.json.data.id]);
    assert(!/Anna|anna@example/.test(JSON.stringify(journal.rows)), "no customer personal data is written to the immutable journal");
    blocked = false;
    try {
      await executeQuery(`UPDATE loyalty_ledger SET points = 0 WHERE customer_id = $1`, [AID]);
    } catch {
      blocked = true;
    }
    assert(blocked, "the points ledger cannot be edited (append-only)");

    const verify = await api("GET", "/api/v1/compliance/journal/verify");
    assert(verify.json?.data?.valid === true, "journal chain is still valid after stock and loyalty activity", JSON.stringify(verify.json?.data));

    // ================================ BILLING ================================
    const b = client(await createMerchant(`saasbill_${stamp}@example.test`, String(stamp + 13).slice(-8)));
    let bill = await b("GET", "/api/v1/billing");
    assert(
      bill.status === 200 && bill.json?.data?.subscription?.status === "trialing" && bill.json.data.subscription.plan === "pro" && bill.json.data.limits.registers === null && bill.json.data.plans.length === 3 && bill.json.data.invoices.length === 0,
      "a new merchant starts on a free trial with every feature",
      JSON.stringify(bill.json?.data?.subscription)
    );
    const trialDays = (new Date(bill.json.data.subscription.trialEndsAt) - Date.now()) / 86400000;
    assert(trialDays > 29 && trialDays <= 30, "the trial lasts 30 days", String(trialDays));
    assert(!isAllowedForTeamRole("manager", "POST", "/billing/plan") && isAllowedForTeamRole("accountant", "GET", "/billing"), "only the owner may change the plan; the accountant may read billing");

    await b("GET", "/api/v1/branches");
    const starter = await b("POST", "/api/v1/billing/plan", { plan: "starter" });
    bill = await b("GET", "/api/v1/billing");
    const inv1 = bill.json?.data?.invoices?.[0];
    assert(starter.status === 200 && bill.json?.data?.subscription?.status === "active" && bill.json.data.subscription.plan === "starter", "choose the Starter plan", JSON.stringify([starter.status, starter.json?.message]));
    assert(inv1?.status === "open" && near(inv1.net, 149) && near(inv1.vat, 37.25) && near(inv1.gross, 186.25) && /^SP-\d{6}$/.test(inv1.invoiceNumber), "a Starter invoice is issued: 149,00 + 25 % VAT = 186,25 (bank transfer, open)", JSON.stringify(inv1));
    const same = await b("POST", "/api/v1/billing/plan", { plan: "starter" });
    assert(same.status === 409, "choosing the current plan again is refused");

    const hb1 = await b("POST", "/api/v1/registers/heartbeat", { terminalId: `B1-${stamp}`, name: "Kasse 1", status: "online", lastSyncedVersion: 0, pendingQueueCount: 0 });
    const hb2 = await b("POST", "/api/v1/registers/heartbeat", { terminalId: `B2-${stamp}`, name: "Kasse 2", status: "online", lastSyncedVersion: 0, pendingQueueCount: 0 });
    assert(hb1.status < 300 && hb2.status === 403 && /Starter plan includes 1 registers/.test(hb2.json?.message || ""), "Starter allows one register", JSON.stringify([hb1.status, hb2.status, hb2.json?.message]));
    const known = await b("POST", "/api/v1/registers/heartbeat", { terminalId: `B1-${stamp}`, name: "Kasse 1", status: "online", lastSyncedVersion: 0, pendingQueueCount: 0 });
    assert(known.status < 300, "an existing register keeps reporting in");
    const branchRes = [];
    for (let i = 0; i < 2; i++) branchRes.push(await b("POST", "/api/v1/branches", { name: `Filial ${i}` }));
    assert(branchRes.some((r) => r.status === 403), "Starter allows one branch", JSON.stringify(branchRes.map((r) => r.status)));

    const up = await b("POST", "/api/v1/billing/plan", { plan: "business" });
    bill = await b("GET", "/api/v1/billing");
    const prorated = bill.json?.data?.invoices?.[0];
    assert(up.status === 200 && bill.json.data.subscription.plan === "business" && bill.json.data.invoices.length === 2 && prorated.net > 195 && prorated.net <= 200 && /Upgrade from Starter to Business/.test(prorated.description), "upgrading mid-period bills only the price difference for the days left", JSON.stringify([up.status, up.json?.message, prorated]));
    const hb2b = await b("POST", "/api/v1/registers/heartbeat", { terminalId: `B2-${stamp}`, name: "Kasse 2", status: "online", lastSyncedVersion: 0, pendingQueueCount: 0 });
    assert(hb2b.status < 300, "Business allows a second register");
    const down = await b("POST", "/api/v1/billing/plan", { plan: "starter" });
    assert(down.status === 409 && /too small/.test(down.json?.message || ""), "cannot downgrade below current usage", down.json?.message);

    const html = await b("GET", `/api/v1/billing/invoices/${inv1.id}`);
    assert(html.status === 200 && /Faktura SP-\d{6}/.test(html.text || "") && /Moms 25 %/.test(html.text) && /186,25/.test(html.text) && /Lager ApS/.test(html.text), "printable Danish invoice with VAT and buyer", (html.text || "").slice(0, 120));
    const otherInv = await other("GET", `/api/v1/billing/invoices/${inv1.id}`);
    assert(otherInv.status === 404, "another merchant cannot open the invoice");

    // Overdue → past due: growth blocked, selling still works.
    await executeQuery(`UPDATE billing_invoices SET due_at = NOW() - INTERVAL '1 day' WHERE id = $1`, [inv1.id]);
    bill = await b("GET", "/api/v1/billing");
    assert(bill.json?.data?.subscription?.status === "past_due" && bill.json.data.active === false && bill.json.data.invoices.find((i) => i.id === inv1.id)?.overdue === true, "an overdue invoice makes the subscription past due", JSON.stringify(bill.json?.data?.subscription));
    const hb3 = await b("POST", "/api/v1/registers/heartbeat", { terminalId: `B3-${stamp}`, name: "Kasse 3", status: "online", lastSyncedVersion: 0, pendingQueueCount: 0 });
    assert(hb3.status === 402 && /overdue/.test(hb3.json?.message || ""), "past due: no new registers", JSON.stringify([hb3.status, hb3.json?.message]));
    const stillSells = await b("POST", "/api/v1/transactions", { lines: [freeLine("Kaffe", 30)], payments: cash(30) });
    assert(stillSells.status === 201, "past due: the till keeps selling");
    const overdueNote = (await b("GET", "/api/v1/notifications")).json?.data?.items?.find((n) => n.type === "invoice_overdue");
    assert(overdueNote?.severity === "critical", "the merchant is alerted about the overdue invoice");
    const planWhileDue = await b("POST", "/api/v1/billing/plan", { plan: "pro" });
    assert(planWhileDue.status === 409, "cannot change plan while an invoice is overdue");

    const admin = client(await createMerchant(`saasadmin_${stamp}@example.test`, String(stamp + 14).slice(-8), { role: "admin" }));
    await provisionTestStaff(`saasadmin_${stamp}@example.test`,"finance");
    const notAdmin = await b("GET", "/api/v1/billing/admin/invoices");
    const adminList = await admin("GET", "/api/v1/billing/admin/invoices?status=open");
    const openForB = (adminList.json?.data || []).filter((i) => i.merchantEmail === `saasbill_${stamp}@example.test`);
    assert(notAdmin.status === 403 && adminList.status === 200 && openForB.length === 2, "admins see open invoices to reconcile; merchants cannot", JSON.stringify([notAdmin.status, adminList.status, openForB.length]));
    for (const i of openForB) await admin("POST", `/api/v1/billing/admin/invoices/${i.id}/mark-paid`);
    const again = await admin("POST", `/api/v1/billing/admin/invoices/${inv1.id}/mark-paid`);
    bill = await b("GET", "/api/v1/billing");
    assert(again.status === 409 && bill.json?.data?.subscription?.status === "active" && bill.json.data.invoices.every((i) => i.status === "paid"), "paying the invoices makes the subscription active again", JSON.stringify(bill.json?.data?.subscription));

    // Cancel at period end, resume, then let it lapse.
    const cancel = await b("POST", "/api/v1/billing/cancel");
    const resume = await b("POST", "/api/v1/billing/resume");
    const resumeAgain = await b("POST", "/api/v1/billing/resume");
    assert(cancel.json?.data?.cancelAtPeriodEnd === true && resume.json?.data?.cancelAtPeriodEnd === false && resumeAgain.status === 409, "cancel at period end, then keep the subscription");
    await b("POST", "/api/v1/billing/cancel");
    await executeQuery(`UPDATE subscriptions SET current_period_end = NOW() - INTERVAL '1 minute' WHERE merchant_id = (SELECT id FROM "user" WHERE LOWER(email) = $1)`, [`saasbill_${stamp}@example.test`]);
    bill = await b("GET", "/api/v1/billing");
    const invCount = bill.json?.data?.invoices?.length;
    assert(bill.json?.data?.subscription?.status === "canceled" && invCount === 2, "a canceled subscription ends with the period and is not renewed", JSON.stringify([bill.json?.data?.subscription, invCount]));
    const restart = await b("POST", "/api/v1/billing/plan", { plan: "business" });
    bill = await b("GET", "/api/v1/billing");
    assert(restart.status === 200 && bill.json?.data?.subscription?.status === "active" && bill.json.data.invoices.length === 3, "a canceled merchant can start a plan again");

    // Renewal: a period that has ended is invoiced for the next month.
    await executeQuery(
      `UPDATE subscriptions SET current_period_start = NOW() - INTERVAL '1 month 1 day', current_period_end = NOW() - INTERVAL '1 day' WHERE merchant_id = (SELECT id FROM "user" WHERE LOWER(email) = $1)`,
      [`saasbill_${stamp}@example.test`]
    );
    bill = await b("GET", "/api/v1/billing");
    assert(bill.json?.data?.invoices?.length === 4 && near(bill.json.data.invoices[0].net, 349) && new Date(bill.json.data.subscription.currentPeriodEnd) > new Date(), "an ended period renews with a new monthly invoice", JSON.stringify([bill.json?.data?.invoices?.length, bill.json?.data?.subscription]));

    // Trial expiry, then a simulated card payment.
    const c = client(await createMerchant(`saastrial_${stamp}@example.test`, String(stamp + 15).slice(-8)));
    await c("GET", "/api/v1/billing");
    await executeQuery(`UPDATE subscriptions SET trial_ends_at = NOW() - INTERVAL '1 minute' WHERE merchant_id = (SELECT id FROM "user" WHERE LOWER(email) = $1)`, [`saastrial_${stamp}@example.test`]);
    bill = await c("GET", "/api/v1/billing");
    const expiredBranch = await c("POST", "/api/v1/branches", { name: "Ny filial" });
    const expiredSale = await c("POST", "/api/v1/transactions", { lines: [freeLine("Kaffe", 30)], payments: cash(30) });
    const trialNote = (await c("GET", "/api/v1/notifications")).json?.data?.items?.find((n) => n.type === "trial_expired");
    assert(bill.json?.data?.subscription?.status === "expired" && expiredBranch.status === 402 && expiredSale.status === 201 && trialNote, "an ended trial blocks growth but never sales", JSON.stringify([bill.json?.data?.subscription?.status, expiredBranch.status, expiredSale.status]));
    env.BILLING_PROVIDER = "simulated";
    const paid = await c("POST", "/api/v1/billing/plan", { plan: "starter" });
    bill = await c("GET", "/api/v1/billing");
    env.BILLING_PROVIDER = "manual";
    assert(paid.status === 200 && bill.json?.data?.invoices?.[0]?.status === "paid" && bill.json.data.provider.name === "simulated", "with the simulated provider the invoice is paid at once", JSON.stringify(bill.json?.data?.invoices?.[0]));
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== PHASE 5 (SAAS) SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
