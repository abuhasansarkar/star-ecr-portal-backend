/**
 * Phase 3 suite, part 6: card payments through the provider-neutral layer and the simulated terminal
 * (approve, decline, timeout, cancel, sale linking, card refunds, device binding, production guard).
 */
import { env } from "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5075;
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

function client({ cookie, token } = {}) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };
}

async function createMerchant(email, cvr, { verified = true } = {}) {
  const password = "Payments#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Card Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Kort ApS', "addressStreet" = 'Algade', "addressNumber" = '3',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true,
       "cvrVerifiedAt" = ${verified ? "NOW()" : "NULL"}, "cvrVerificationMethod" = ${verified ? "'test'" : "NULL"}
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

const line = (name, price) => ({ productName: name, quantity: 1, unitPrice: price, vatRate: 25, isTaxInclusive: true });

async function run() {
  console.log("=== STARTING CARD PAYMENT SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  env.SIMULATED_TERMINAL_DELAY_MS = 0;

  try {
    const api = client({ cookie: await createMerchant(`card_${stamp}@example.test`, String(stamp + 7).slice(-8)) });
    const other = client({ cookie: await createMerchant(`card2_${stamp}@example.test`, String(stamp + 8).slice(-8)) });

    // ---------- Config ----------
    const cfg = await api("GET", "/api/v1/payments/config");
    assert(cfg.status === 200 && cfg.json?.data?.provider === "simulated" && cfg.json.data.simulated === true && cfg.json.data.liveAllowed === true && cfg.json.data.cardMethodCode === "CARD", "config reports the simulated terminal", JSON.stringify(cfg.json?.data));
    const anon = await client()("GET", "/api/v1/payments/config");
    assert(anon.status === 401, "card payments require sign-in");

    const methods = await api("GET", "/api/v1/payment-methods");
    const methodList = methods.json?.data?.items || methods.json?.data || [];
    const CARD_ID = methodList.find((m) => m.code === "CARD")?.id;
    const CASH_ID = methodList.find((m) => m.code === "CASH")?.id;
    assert(CARD_ID && CASH_ID, "setup: CARD and CASH methods exist", JSON.stringify(methods.json).slice(0, 200));

    // ---------- Approve and pay a sale ----------
    const i1 = await api("POST", "/api/v1/payments/intents", { amount: "100,00" });
    assert(i1.status === 201 && i1.json?.data?.status === "pending" && i1.json.data.providerReference?.startsWith("SIM-") && near(i1.json.data.amount, 100), "starting a card payment waits for the card", JSON.stringify(i1.json));
    const p1 = await api("GET", `/api/v1/payments/intents/${i1.json.data.id}`);
    assert(p1.json?.data?.status === "approved" && p1.json.data.cardBrand && /\*{4} \d{4}$/.test(p1.json.data.maskedPan || "") && /^\d{6}$/.test(p1.json.data.authCode || ""), "terminal approves with card brand, masked number and auth code", JSON.stringify(p1.json?.data));
    const otherRead = await other("GET", `/api/v1/payments/intents/${i1.json.data.id}`);
    assert(otherRead.status === 404, "another merchant cannot see the card payment");

    const sale1 = await api("POST", "/api/v1/transactions", { lines: [line("Kaffe", 100)], payments: [{ amount: 100, paymentIntentId: i1.json.data.id }] });
    assert(sale1.status === 201 && sale1.json?.data?.payments?.[0]?.paymentMethodId === CARD_ID && sale1.json.data.payments[0].externalReference === i1.json.data.providerReference, "sale paid with the approved card payment (method defaults to CARD, reference stored)", JSON.stringify([sale1.status, sale1.json?.message, sale1.json?.data?.payments]));
    assert(near(sale1.json?.data?.rounding, 0), "no cash rounding on a card sale");
    const linked = await api("GET", `/api/v1/payments/intents/${i1.json.data.id}`);
    assert(linked.json?.data?.transactionId === sale1.json?.data?.id, "the card payment is linked to the sale");
    const reuse = await api("POST", "/api/v1/transactions", { lines: [line("Kaffe", 100)], payments: [{ amount: 100, paymentIntentId: i1.json.data.id }] });
    assert(reuse.status === 409 && /already used/.test(reuse.json?.message || ""), "one card approval can pay for only one sale");
    const cancelUsed = await api("POST", `/api/v1/payments/intents/${i1.json.data.id}/cancel`);
    assert(cancelUsed.status === 409, "a card payment in a recorded sale cannot be canceled");
    const sj = await executeQuery(`SELECT data FROM electronic_journal_events WHERE transaction_id = $1 AND event_type = 'SALE'`, [sale1.json.data.id]);
    const sjd = JSON.parse(sj.rows[0]?.data || "{}");
    assert(sjd.cardPayments?.[0]?.reference === i1.json.data.providerReference && sjd.cardPayments[0].authCode === p1.json.data.authCode, "journal records the card reference and auth code");

    // ---------- Wrong amount / overpay / training mismatch ----------
    const i2 = await api("POST", "/api/v1/payments/intents", { amount: 50 });
    await api("GET", `/api/v1/payments/intents/${i2.json.data.id}`);
    const mismatch = await api("POST", "/api/v1/transactions", { lines: [line("Te", 60)], payments: [{ amount: 60, paymentIntentId: i2.json.data.id }] });
    assert(mismatch.status === 400 && /approved for 50/.test(mismatch.json?.message || ""), "sale amount must equal the approved card amount", mismatch.json?.message);
    const cashMethod = await api("POST", "/api/v1/transactions", { lines: [line("Te", 50)], payments: [{ amount: 50, paymentIntentId: i2.json.data.id, paymentMethodCode: "CASH" }] });
    assert(cashMethod.status === 400 && /digital/.test(cashMethod.json?.message || ""), "a card payment cannot be booked as cash");
    const training = await api("POST", "/api/v1/transactions", { isTraining: true, lines: [line("Te", 50)], payments: [{ amount: 50, paymentIntentId: i2.json.data.id }] });
    assert(training.status === 400 && /live card payment/.test(training.json?.message || ""), "a live card payment cannot pay for a training sale");
    const overpay = await api("POST", "/api/v1/transactions", { lines: [line("Te", 40)], payments: [{ amount: 50, paymentIntentId: i2.json.data.id }] });
    assert(overpay.status === 400 && /larger than the amount due/.test(overpay.json?.message || ""), "card cannot be charged more than the amount due (no cash change from a card)");
    const twice = await api("POST", "/api/v1/transactions", { lines: [line("Te", 100)], payments: [{ amount: 50, paymentIntentId: i2.json.data.id }, { amount: 50, paymentIntentId: i2.json.data.id }] });
    assert(twice.status === 400 && /twice/.test(twice.json?.message || ""), "the same approval cannot be used twice in one sale");

    // ---------- Split card + cash, then full refund ----------
    const i3 = await api("POST", "/api/v1/payments/intents", { amount: 60 });
    await api("GET", `/api/v1/payments/intents/${i3.json.data.id}`);
    const split = await api("POST", "/api/v1/transactions", { lines: [line("Kage", 100)], payments: [{ amount: 60, paymentIntentId: i3.json.data.id }, { amount: 40, paymentMethodCode: "CASH" }] });
    assert(split.status === 201 && split.json?.data?.payments?.length === 2, "split payment: 60 on card, 40 cash", JSON.stringify([split.status, split.json?.message]));
    const splitRefund = await api("POST", `/api/v1/transactions/${split.json.data.id}/refund`, { reason: "Fortrudt" });
    const cardBack = splitRefund.json?.data?.payments?.find((p) => p.paymentMethodId === CARD_ID);
    const cashBack = splitRefund.json?.data?.payments?.find((p) => p.paymentMethodId === CASH_ID);
    assert(splitRefund.status === 201 && near(cardBack?.amount, -60) && cardBack?.externalReference?.startsWith("SIMR-") && near(cashBack?.amount, -40), "full refund sends 60 back to the card and 40 in cash", JSON.stringify([splitRefund.status, splitRefund.json?.message, splitRefund.json?.data?.payments]));
    const i3after = await api("GET", `/api/v1/payments/intents/${i3.json.data.id}`);
    assert(near(i3after.json?.data?.refundedAmount, 60), "original card payment shows 60 refunded");
    const rj = await executeQuery(`SELECT data FROM electronic_journal_events WHERE transaction_id = $1 AND event_type = 'REFUND'`, [splitRefund.json.data.id]);
    assert(JSON.parse(rj.rows[0]?.data || "{}").cardRefunds?.[0]?.reference === cardBack?.externalReference, "journal records the card refund reference");

    // ---------- Partial refunds back to the card ----------
    const i4 = await api("POST", "/api/v1/payments/intents", { amount: 200 });
    await api("GET", `/api/v1/payments/intents/${i4.json.data.id}`);
    const sale4 = await api("POST", "/api/v1/transactions", { lines: [line("Bog", 100), line("Kort", 100)], payments: [{ amount: 200, paymentIntentId: i4.json.data.id }] });
    const [l1, l2] = sale4.json?.data?.lines || [];
    const pr1 = await api("POST", `/api/v1/transactions/${sale4.json.data.id}/refund`, { lines: [{ lineId: l1.id, quantity: 1 }] });
    assert(pr1.status === 201 && pr1.json?.data?.payments?.[0]?.externalReference?.startsWith("SIMR-") && near(pr1.json.data.payments[0].amount, -100), "partial refund goes back to the card", JSON.stringify([pr1.status, pr1.json?.message]));
    const pr2 = await api("POST", `/api/v1/transactions/${sale4.json.data.id}/refund`, { lines: [{ lineId: l2.id, quantity: 1 }], refundPaymentMethodCode: "CASH" });
    assert(pr2.status === 201 && pr2.json?.data?.payments?.[0]?.externalReference === null, "refund paid out in cash does not touch the card");
    const i4after = await api("GET", `/api/v1/payments/intents/${i4.json.data.id}`);
    assert(near(i4after.json?.data?.refundedAmount, 100), "card shows only the card part refunded");
    const refundRows = await executeQuery(`SELECT count(*)::int AS n FROM payment_intents WHERE original_intent_id = $1 AND kind = 'refund'`, [i4.json.data.id]);
    assert(refundRows.rows[0].n === 1, "one refund record per card refund");

    // ---------- Card refund declined -> nothing is recorded ----------
    const i5 = await api("POST", "/api/v1/payments/intents", { amount: "20,54" });
    await api("GET", `/api/v1/payments/intents/${i5.json.data.id}`);
    const sale5 = await api("POST", "/api/v1/transactions", { lines: [line("Ting", 20.54)], payments: [{ amount: 20.54, paymentIntentId: i5.json.data.id }] });
    const declinedRefund = await api("POST", `/api/v1/transactions/${sale5.json.data.id}/refund`, {});
    assert(declinedRefund.status === 402 && /declined/.test(declinedRefund.json?.message || ""), "a declined card refund returns 402", JSON.stringify([declinedRefund.status, declinedRefund.json?.message]));
    const sale5after = await api("GET", `/api/v1/transactions/${sale5.json.data.id}`);
    assert(sale5after.json?.data?.status === "completed" && (sale5after.json.data.refunds?.length ?? 0) === 0, "no refund receipt is created when the card refund fails");
    const cashInstead = await api("POST", `/api/v1/transactions/${sale5.json.data.id}/refund`, { refundPaymentMethodCode: "CASH" });
    assert(cashInstead.status === 201 && near(cashInstead.json?.data?.amountDue, -20.5), "the merchant can pay that refund in cash instead (rounded)");

    // ---------- Declines, waiting, cancel, expiry ----------
    const d1 = await api("POST", "/api/v1/payments/intents", { amount: "10,51" });
    const d1s = await api("GET", `/api/v1/payments/intents/${d1.json.data.id}`);
    assert(d1s.json?.data?.status === "declined" && /insufficient/i.test(d1s.json.data.failureReason || ""), "xx,51 is declined for insufficient funds");
    const useDeclined = await api("POST", "/api/v1/transactions", { lines: [line("X", 10.51)], payments: [{ amount: 10.51, paymentIntentId: d1.json.data.id }] });
    assert(useDeclined.status === 409 && /not approved/.test(useDeclined.json?.message || ""), "a declined card payment cannot pay for a sale");
    const d2 = await api("POST", "/api/v1/payments/intents", { amount: "10,52" });
    assert((await api("GET", `/api/v1/payments/intents/${d2.json.data.id}`)).json?.data?.failureReason?.includes("expired"), "xx,52 is declined as an expired card");

    env.SIMULATED_TERMINAL_DELAY_MS = 60000;
    const w = await api("POST", "/api/v1/payments/intents", { amount: 30 });
    const ws = await api("GET", `/api/v1/payments/intents/${w.json.data.id}`);
    assert(ws.json?.data?.status === "pending", "still waiting while the customer has not tapped the card");
    const early = await api("POST", "/api/v1/transactions", { lines: [line("X", 30)], payments: [{ amount: 30, paymentIntentId: w.json.data.id }] });
    assert(early.status === 409 && /not approved yet/.test(early.json?.message || ""), "a waiting card payment cannot complete a sale");
    const cancel = await api("POST", `/api/v1/payments/intents/${w.json.data.id}/cancel`);
    assert(cancel.status === 200 && cancel.json?.data?.status === "canceled", "the cashier can cancel a waiting payment");
    env.SIMULATED_TERMINAL_DELAY_MS = 0;
    const afterCancel = await api("GET", `/api/v1/payments/intents/${w.json.data.id}`);
    assert(afterCancel.json?.data?.status === "canceled", "a canceled payment stays canceled");

    const never = await api("POST", "/api/v1/payments/intents", { amount: "15,53" });
    assert((await api("GET", `/api/v1/payments/intents/${never.json.data.id}`)).json?.data?.status === "pending", "xx,53 simulates a customer who never presents a card");
    await executeQuery(`UPDATE payment_intents SET expires_at = NOW() - interval '1 second' WHERE id = $1`, [never.json.data.id]);
    const expired = await api("GET", `/api/v1/payments/intents/${never.json.data.id}`);
    assert(expired.json?.data?.status === "expired", "an unanswered payment expires");

    const approvedUnused = await api("POST", "/api/v1/payments/intents", { amount: 25 });
    await api("GET", `/api/v1/payments/intents/${approvedUnused.json.data.id}`);
    const release = await api("POST", `/api/v1/payments/intents/${approvedUnused.json.data.id}/cancel`);
    assert(release.json?.data?.status === "canceled", "an approval that never became a sale can be released");

    // ---------- Validation ----------
    const zero = await api("POST", "/api/v1/payments/intents", { amount: 0 });
    assert(zero.status === 400, "a zero card amount is rejected");
    const list = await api("GET", "/api/v1/payments/intents?limit=5");
    assert(list.status === 200 && list.json?.data?.length === 5, "portal lists recent card payments");

    // ---------- Training payments ----------
    const ti = await api("POST", "/api/v1/payments/intents", { amount: 12, isTraining: true });
    await api("GET", `/api/v1/payments/intents/${ti.json.data.id}`);
    const tsale = await api("POST", "/api/v1/transactions", { isTraining: true, lines: [line("Øv", 12)], payments: [{ amount: 12, paymentIntentId: ti.json.data.id }] });
    assert(tsale.status === 201 && tsale.json?.data?.isTraining === true, "training card payment pays for a training sale");

    // ---------- CVR not verified ----------
    const unverified = client({ cookie: await createMerchant(`card3_${stamp}@example.test`, String(stamp + 9).slice(-8), { verified: false }) });
    const uLive = await unverified("POST", "/api/v1/payments/intents", { amount: 10 });
    const uTraining = await unverified("POST", "/api/v1/payments/intents", { amount: 10, isTraining: true });
    assert(uLive.status === 403 && uTraining.status === 201, "unverified companies can only take training card payments", JSON.stringify([uLive.status, uTraining.status]));

    // ---------- Production guard for the simulator ----------
    env.NODE_ENV = "production";
    const prodLive = await api("POST", "/api/v1/payments/intents", { amount: 10 });
    const prodTraining = await api("POST", "/api/v1/payments/intents", { amount: 10, isTraining: true });
    const prodCfg = await api("GET", "/api/v1/payments/config");
    env.NODE_ENV = "test";
    assert(prodLive.status === 409 && /simulation mode/.test(prodLive.json?.message || ""), "in production the simulator refuses live card payments", JSON.stringify(prodLive.json?.message));
    assert(prodTraining.status === 201 && prodCfg.json?.data?.liveAllowed === false, "but still allows training payments, and config says live is off");

    // ---------- POS device ----------
    const pc = await api("POST", "/api/v1/devices/pairing-codes", { name: "Kortkasse" });
    const paired = await client()("POST", "/api/v1/devices/pair", { code: pc.json?.data?.code, terminalId: `CARD-${stamp}` });
    const device = client({ token: paired.json?.data?.token });
    const registerId = paired.json?.data?.register?.id;
    const di = await device("POST", "/api/v1/payments/intents", { amount: 33, deviceId: "00000000-0000-4000-8000-000000000000" });
    assert(di.status === 201 && di.json?.data?.registerId === registerId, "a device's card payment is pinned to its own register", JSON.stringify([di.status, di.json?.message, di.json?.data?.registerId]));
    assert((await device("GET", `/api/v1/payments/intents/${di.json.data.id}`)).json?.data?.status === "approved", "device polls its card payment");
    // A till sale needs a signed-in cashier (review R1).
    const cashierRoleId = (await api("GET", "/api/v1/staff/roles")).json?.data?.find((r) => r.name === "cashier")?.id;
    await api("POST", "/api/v1/staff", { username: `kort${stamp}`, password: "2468", roleId: cashierRoleId });
    const cashierLogin = await device("POST", "/api/v1/staff/sessions/login", { username: `kort${stamp}`, password: "2468" });
    const dsale = await device("POST", "/api/v1/transactions", { staffSessionId: cashierLogin.json?.data?.session?.id, lines: [line("Is", 33)], payments: [{ amount: 33, paymentIntentId: di.json.data.id }] });
    assert(dsale.status === 201 && dsale.json?.data?.deviceId === registerId, "device records the card sale", JSON.stringify([dsale.status, dsale.json?.message]));
    const portalIntent = await api("POST", "/api/v1/payments/intents", { amount: 5 });
    const foreignPoll = await device("GET", `/api/v1/payments/intents/${portalIntent.json.data.id}`);
    assert(foreignPoll.status === 200, "a register may read an intent not tied to any register");
    const otherReg = await executeQuery(
      `INSERT INTO pos_registers (merchant_id, terminal_id, name) SELECT merchant_id, $2, 'Anden' FROM pos_registers WHERE id = $1 RETURNING id`,
      [registerId, `OTHER-${stamp}`]
    );
    const otherIntent = await api("POST", "/api/v1/payments/intents", { amount: 6, deviceId: otherReg.rows[0].id });
    const blocked = await device("GET", `/api/v1/payments/intents/${otherIntent.json.data.id}`);
    assert(blocked.status === 403, "a register cannot read another register's card payment");
    const devList = await device("GET", "/api/v1/payments/intents");
    assert(devList.status === 403, "devices cannot list all card payments");

    // ---------- Journal still intact ----------
    const verify = await api("GET", "/api/v1/compliance/journal/verify");
    assert(verify.json?.data?.valid === true, "journal chain is still valid", JSON.stringify(verify.json?.data));
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== CARD PAYMENT SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
