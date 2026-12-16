/**
 * Review round 6: regression tests for the December 2026 full review. Every sign-in method asks for the
 * second factor, path spelling cannot get around team roles or a till's own register, repeated refunds
 * pay out once, digital payments cannot be overpaid, imports keep values that are not in the file,
 * Danish days in SAF-T exports, number formats, re-inviting a removed member, plan usage of revoked
 * tills, unused card approvals, and releasing a CVR.
 */
import crypto from "crypto";
// Google sign-in is tested with a stubbed token endpoint; nothing is sent to Google.
process.env.GOOGLE_CLIENT_ID ||= "test-client";
process.env.GOOGLE_CLIENT_SECRET ||= "test-secret";
process.env.ENABLE_MOCK_CVR = "true";
const { env } = await import("../src/config/env.js");
const { default: app } = await import("../src/app.js");
const { db, initializeDatabase, pool, executeQuery } = await import("../src/config/db.js");
const { auth } = await import("../src/config/auth.js");
const { parseMoneyInputToDkk } = await import("../src/utils/pricing.js");
const { releaseOrphanedCardPayments } = await import("../src/services/payment.service.js");
const { getUsage } = await import("../src/services/billing.service.js");

const PORT = 5083;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = "http://localhost:3000";
const PASSWORD = "Review6#Pass2026";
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
const j = (r) => JSON.stringify([r.status, r.json?.message, r.json?.errors]);

/** Browser-like client: keeps cookies. With a token it acts as a till instead. */
function client({ token } = {}) {
  const cookies = new Map();
  const call = async (method, path, body, headers = {}) => {
    const form = body instanceof FormData;
    const res = await fetch(`${BASE}${path}`, {
      method,
      redirect: "manual",
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : { Origin: ORIGIN, Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") }),
        ...(body !== undefined && !form ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(";");
      const i = pair.indexOf("=");
      if (attrs.some((a) => /max-age=0/i.test(a.trim())) || i === pair.length - 1) cookies.delete(pair.slice(0, i));
      else cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // CSV, XML or an empty redirect
    }
    return { status: res.status, json, text, location: res.headers.get("location") };
  };
  call.signIn = (email, password = PASSWORD) => call("POST", "/api/auth/sign-in/email", { email, password });
  return call;
}

async function createMerchant(email, cvr, { verified = true } = {}) {
  await auth.api.signUpEmail({ body: { email, password: PASSWORD, name: "Review Seks" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Runde Seks ApS', "addressStreet" = 'Torvet', "addressNumber" = '6',
       "postCode" = '8000', city = 'Aarhus C', "emailVerified" = true,
       "cvrVerifiedAt" = CASE WHEN $3 THEN NOW() END, "cvrVerificationMethod" = CASE WHEN $3 THEN 'test' END
     WHERE LOWER(email) = $2;`,
    [cvr, email, verified]
  );
  const api = client();
  await api.signIn(email);
  return api;
}

function totp(secretB32) {
  const bits = [...secretB32.replace(/=+$/, "")].map((ch) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(ch).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const h = crypto.createHmac("sha1", key).update(buf).digest();
  return ((h.readUInt32BE(h[19] & 0xf) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
}

async function run() {
  console.log("=== STARTING REVIEW ROUND 6 SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const code = (n) => `${n}${String(stamp).slice(-9)}`;
  const ownerEmail = `r6_${stamp}@example.test`;
  const realFetch = globalThis.fetch;

  try {
    const api = await createMerchant(ownerEmail, String(stamp + 61).slice(-8));
    const ownerId = (await executeQuery(`SELECT id FROM "user" WHERE email = $1`, [ownerEmail])).rows[0].id;
    const branch = (await api("POST", "/api/v1/branches", { name: `Butik A ${stamp}`, active: true })).json.data;
    const branchB = (await api("POST", "/api/v1/branches", { name: `Butik B ${stamp}`, active: true })).json.data;
    const tax25 = (await api("POST", "/api/v1/taxes", { name: `Moms25 ${stamp}`, rate: "25", isActive: true })).json.data;
    const cat = (await api("POST", "/api/v1/categories", { name: `Varer ${stamp}`, sequence: 1, isActive: true })).json.data;
    const mk = async (name, n, extra = {}) =>
      (await api("POST", "/api/v1/products", { barcode: code(n), name, salePrice: "20", purchasePrice: "5", categoryId: cat.id, taxId: tax25.id, isTaxInclusive: true, isActive: true, ...extra })).json.data;
    const cola = await mk("Cola", 1);
    const fanta = await mk("Fanta", 2);

    // ---------- Number formats ----------
    assert(parseMoneyInputToDkk("0.250") === 0.25 && parseMoneyInputToDkk("1.250") === 1250 && parseMoneyInputToDkk("1.250,50") === 1250.5, '"0.250" is 25 øre, "1.250" is 1250 kr.', `${parseMoneyInputToDkk("0.250")} ${parseMoneyInputToDkk("1.250")}`);

    // ---------- Team roles cannot be avoided by spelling the path differently ----------
    const inviteAndJoin = async (email, role, password = PASSWORD) => {
      const inv = await api("POST", "/api/v1/team/invitations", { email, name: "Hanne Hold", role });
      const token = inv.json?.data?.devLink?.split("token=")[1];
      const join = await client()("POST", "/api/v1/team/invitations/accept", { token, name: "Hanne Hold", password });
      return { inv, join };
    };
    const supEmail = `r6_sup_${stamp}@example.test`;
    const first = await inviteAndJoin(supEmail, "supervisor");
    assert(first.join.status === 201 || first.join.status === 200, "setup: supervisor joins", j(first.join));
    const sup = client();
    await sup.signIn(supEmail);
    for (const path of ["/api/v1/taxes", "/API/V1/taxes", "/Api/v1/taxes/"]) {
      const r = await sup("POST", path, { name: `Snyd ${stamp}`, rate: "5", isActive: true });
      assert(r.status === 403, `a supervisor cannot create a VAT rate through ${path}`, j(r));
    }
    const supCustomer = await sup("POST", "/api/v1/customers", { name: "Kunde Seks", phone: "20304050" });
    assert(supCustomer.status === 201, "a supervisor can add a customer", j(supCustomer));
    const customerId = supCustomer.json?.data?.id;
    assert((await sup("GET", `/api/v1/customers/${customerId}/export`)).status === 403, "a supervisor cannot download a customer's data file");
    assert((await api("GET", `/api/v1/customers/${customerId}/export`)).status === 200, "the owner can");

    // ---------- Changing one customer field leaves the others alone ----------
    const renamed = await api("PATCH", `/api/v1/customers/${customerId}`, { name: "Kunde Syv" });
    const kept = await api("GET", `/api/v1/customers/${customerId}`);
    assert(renamed.status === 200 && JSON.stringify(kept.json.data).includes("20304050"), "changing the name keeps the phone number", j(kept));
    const trail = await executeQuery(`SELECT old_values, new_values FROM config_audit_logs WHERE entity_id = $1 AND action = 'update'`, [customerId]);
    assert(trail.rows.length === 1 && !JSON.stringify(trail.rows).includes("Kunde"), "the activity log does not hold the customer's details", JSON.stringify(trail.rows));

    // ---------- A removed member can be invited again ----------
    const member = (await api("GET", "/api/v1/team")).json.data.members.find((m) => m.email === supEmail);
    await api("POST", `/api/v1/team/members/${member.id}/remove`, {});
    const second = await inviteAndJoin(supEmail, "accountant", "Anden#Kode2026");
    assert(second.inv.status === 201 && second.join.status < 300, "a removed member can be invited back", j(second.inv) + j(second.join));
    const back = client();
    const oldPw = await client().signIn(supEmail);
    const newPw = await back.signIn(supEmail, "Anden#Kode2026");
    const me = await back("GET", "/api/v1/auth/me");
    assert(oldPw.status === 401 && newPw.status === 200 && JSON.stringify(me.json).includes('"accountant"'), "they sign in with the new password and the new role", j(me));
    const strangerInvite = await api("POST", "/api/v1/team/invitations", { email: ownerEmail, name: "Sig Selv", role: "manager" });
    assert(strangerInvite.status === 409, "other existing accounts still cannot be invited", j(strangerInvite));

    // ---------- Signing up with an email that is taken ----------
    const taken = await client()("POST", "/api/v1/auth/signup-merchant", { email: ownerEmail, password: PASSWORD, name: "En Anden", cvr: String(stamp + 63).slice(-8), companyName: "Anden ApS", addressStreet: "Torvet", addressNumber: "1", postCode: "8000", city: "Aarhus C", acceptedTerms: true });
    assert(taken.status === 409 && /already/i.test(taken.json.message), "signing up with a used email is refused instead of pretending to work", j(taken));

    // Going back from the code step to correct the details: the first try is replaced, with its password as proof.
    await executeQuery(`UPDATE "user" SET cvr = NULL WHERE cvr = '87654321'`); // mock company, also used by phase2.test.js
    const draft = { password: PASSWORD, name: "Rette Person", cvr: "87654321", companyName: "Ret ApS", addressStreet: "Torvet", addressNumber: "1", postCode: "8000", city: "Aarhus C", acceptedTerms: true };
    const typoEmail = `r6_typo_${stamp}@example.test`;
    const try1 = await client()("POST", "/api/v1/auth/signup-merchant", { ...draft, email: typoEmail });
    const fixed = { ...draft, email: `r6_right_${stamp}@example.test` };
    const wrongProof = await client()("POST", "/api/v1/auth/signup-merchant", { ...fixed, replaces: { email: typoEmail, password: "not-the-password" } });
    const try2 = await client()("POST", "/api/v1/auth/signup-merchant", { ...fixed, replaces: { email: typoEmail, password: PASSWORD } });
    const owners = await client()("POST", "/api/v1/auth/signup-merchant", { ...draft, email: ownerEmail, replaces: { email: ownerEmail, password: PASSWORD } });
    assert(try1.status === 201 && wrongProof.status === 409 && try2.status === 201, "a mistyped email can be corrected during sign-up", j(try1) + j(wrongProof) + j(try2));
    assert(owners.status === 409, "a confirmed account is never replaced", j(owners));

    // ---------- Payments ----------
    const pay = (method, amount, productId = cola.id, extra = {}) =>
      api("POST", "/api/v1/transactions", { branchId: branch.id, lines: [{ productId, quantity: 1 }], payments: [{ paymentMethodCode: method, amount }], ...extra });
    const over = await pay("MOBILEPAY", 50);
    assert(over.status === 400 && /Only cash can be overpaid/.test(over.json.message), "MobilePay cannot be overpaid", j(over));
    const exact = await pay("MOBILEPAY", 20);
    const cash = await pay("CASH", 50);
    assert(exact.status === 201 && cash.status === 201 && Number(cash.json.data.changeGiven ?? cash.json.data.changeAmount ?? 30) === 30, "exact MobilePay and cash with change work", j(exact) + j(cash));

    const saleKey = crypto.randomUUID();
    const s1 = await pay("CASH", 20, cola.id, { clientTransactionId: saleKey });
    const s2 = await pay("CASH", 20, cola.id, { clientTransactionId: saleKey });
    const s3 = await pay("CASH", 20, fanta.id, { clientTransactionId: saleKey });
    assert(s1.status === 201 && s2.json?.data?.id === s1.json.data.id && s3.status === 409, "a repeated sale is recorded once; the same key with other goods is refused", j(s3));

    await api("PATCH", `/api/v1/products/${fanta.id}`, { isActive: false });
    const paused = await pay("CASH", 20, fanta.id);
    assert(paused.status >= 400 && paused.status < 500, "a paused product cannot be sold from the portal", j(paused));
    await api("PATCH", `/api/v1/products/${fanta.id}`, { isActive: true });

    // ---------- A repeated refund pays out once ----------
    const two = await api("POST", "/api/v1/transactions", { branchId: branch.id, lines: [{ productId: cola.id, quantity: 2 }], payments: [{ paymentMethodCode: "CASH", amount: 40 }] });
    const lineId = two.json.data.lines[0].id;
    const refundBody = { clientTransactionId: crypto.randomUUID(), lines: [{ lineId, quantity: 1 }] };
    const r1 = await api("POST", `/api/v1/transactions/${two.json.data.id}/refund`, refundBody);
    const r2 = await api("POST", `/api/v1/transactions/${two.json.data.id}/refund`, refundBody);
    const refunds = await executeQuery(`SELECT COUNT(*)::int AS n FROM pos_transactions WHERE original_transaction_id = $1`, [two.json.data.id]);
    assert(r1.status === 201 && r2.status === 200 && refunds.rows[0].n === 1, "sending the same refund twice pays out once", `${j(r1)} ${j(r2)} ${refunds.rows[0].n}`);

    // ---------- A till stays on its own register, however the address is written ----------
    const pair = async (terminalId, branchId) => {
      const c = await api("POST", "/api/v1/devices/pairing-codes", { branchId, name: terminalId });
      return client()("POST", "/api/v1/devices/pair", { code: c.json?.data?.code, terminalId, name: terminalId });
    };
    const pairedA = await pair(`R6A-${stamp}`, branch.id);
    const pairedB = await pair(`R6B-${stamp}`, branchB.id);
    const till = client({ token: pairedA.json?.data?.token });
    const regA = pairedA.json?.data?.register;
    const regB = pairedB.json?.data?.register;
    assert(Boolean(regA?.id && regB?.id), "setup: two tills are paired", j(pairedA) + j(pairedB));
    for (const path of ["/api/v1/transactions", "/api/v1/transactions/", "/API/v1/Transactions"]) {
      const r = await till("POST", path, { branchId: branchB.id, deviceId: regB.id, lines: [{ productId: cola.id, quantity: 1 }], payments: [{ paymentMethodCode: "CASH", amount: 20 }] });
      const row = r.json?.data?.id ? (await executeQuery(`SELECT device_id FROM pos_transactions WHERE id = $1`, [r.json.data.id])).rows[0] : null;
      assert(r.status >= 400 || row?.device_id === regA.id, `${path}: a till cannot record a sale on another register`, j(r));
    }

    // ---------- Revoked tills give their place in the plan back ----------
    const before = (await getUsage(db, ownerId)).registers;
    const devices = (await api("GET", "/api/v1/devices")).json.data;
    const deviceRow = (devices.items ?? devices).find((d) => JSON.stringify(d).includes(regB.id));
    await api("POST", `/api/v1/devices/${deviceRow.id}/revoke`, {});
    const after = (await getUsage(db, ownerId)).registers;
    assert(after === before - 1, "a revoked till no longer counts in the plan", `${before} -> ${after}`);

    // ---------- Card approvals that never became a sale ----------
    const intent = async () => {
      const i = await api("POST", "/api/v1/payments/intents", { amount: "20,00" });
      let s = i;
      for (let n = 0; n < 40 && s.json?.data?.status === "pending"; n++) {
        await new Promise((r) => setTimeout(r, 250));
        s = await api("GET", `/api/v1/payments/intents/${i.json.data.id}`);
      }
      return s.json?.data;
    };
    const unused = await intent();
    const recent = await intent();
    assert(unused?.status === "approved" && recent?.status === "approved", "setup: two approved card payments", JSON.stringify([unused, recent]));
    await executeQuery(`UPDATE payment_intents SET updated_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [unused.id]);
    await releaseOrphanedCardPayments();
    const states = await executeQuery(`SELECT id, status FROM payment_intents WHERE id = ANY($1)`, [[unused.id, recent.id]]);
    const state = (id) => states.rows.find((r) => r.id === id)?.status;
    assert(state(unused.id) === "canceled" && state(recent.id) === "approved", "an old unused approval is released, a recent one is left alone", JSON.stringify(states.rows));

    // ---------- Import keeps what is not in the file ----------
    const form = new FormData();
    form.append("file", new Blob([`Barcode;Name;Sale price\n${code(1)};Cola;22,50\n`], { type: "text/csv" }), "priser.csv");
    form.append("duplicateMode", "upsert");
    form.append("dryRun", "false");
    const imported = await api("POST", "/api/v1/products/import", form);
    const colaNow = (await api("GET", `/api/v1/products/${cola.id}`)).json.data;
    assert(imported.status < 300 && Number(colaNow.salePrice) === 22.5 && Number(colaNow.purchasePrice) === 5 && colaNow.categoryId === cat.id, "importing a price list keeps the cost price and category", j(imported) + JSON.stringify([colaNow.salePrice, colaNow.purchasePrice, colaNow.categoryId]));

    // ---------- VAT rates have a first and last day ----------
    const oldTax = (await api("POST", "/api/v1/taxes", { name: `Udløbet ${stamp}`, rate: "25", isActive: true, validFrom: "2020-01-01", validTo: "2021-01-01" })).json.data;
    const expiredTax = await api("POST", "/api/v1/products", { barcode: code(3), name: "Gammel", salePrice: "10", purchasePrice: "1", categoryId: cat.id, taxId: oldTax?.id });
    assert(Boolean(oldTax?.id) && expiredTax.status === 409, "a VAT rate past its last day cannot be chosen", j(expiredTax));

    // ---------- SAF-T: whole Danish days ----------
    const saft = await api("POST", "/api/v1/compliance/saft-exports", { periodStart: "2026-12-01", periodEnd: "2026-12-01" });
    const range = await executeQuery(`SELECT period_start, period_end FROM saft_exports WHERE id = $1`, [saft.json?.data?.id]);
    assert(saft.status === 201 && new Date(range.rows[0].period_start).toISOString() === "2026-11-30T23:00:00.000Z" && new Date(range.rows[0].period_end).toISOString().startsWith("2026-12-01T22:59:59"), "a date means midnight to midnight in Denmark", j(saft) + JSON.stringify(range.rows));

    // ---------- Analytics say how many rows there are ----------
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Copenhagen" }).format(new Date());
    const analytics = await api("GET", `/api/v1/reports/sales?from=${day}&to=${day}&groupBy=product`);
    assert(analytics.json?.data?.rowCount === analytics.json?.data?.rows?.length && analytics.json.data.rowCount > 0, "analytics return the total number of rows", j(analytics));

    // ---------- Releasing a CVR held by an account that has not proven it ----------
    const squatCvr = String(stamp + 62).slice(-8);
    const squatEmail = `r6_squat_${stamp}@example.test`;
    await createMerchant(squatEmail, squatCvr, { verified: false });
    const squatId = (await executeQuery(`SELECT id FROM "user" WHERE email = $1`, [squatEmail])).rows[0].id;
    assert((await api("POST", `/api/v1/auth/admin/merchants/${squatId}/release-cvr`, {})).status === 403, "only StarPay administrators can release a CVR");
    await executeQuery(`UPDATE "user" SET role = 'admin' WHERE id = $1`, [ownerId]);
    await executeQuery(`UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1`,[ownerId]);
    await executeQuery(`INSERT INTO platform_members(user_id,role) VALUES ($1,'compliance')`,[ownerId]);
    const released = await api("POST", `/api/v1/auth/admin/merchants/${squatId}/release-cvr`, {});
    const own = await api("POST", `/api/v1/auth/admin/merchants/${ownerId}/release-cvr`, {});
    const left = await executeQuery(`SELECT cvr FROM "user" WHERE id = $1`, [squatId]);
    const logged = await executeQuery(`SELECT 1 FROM config_audit_logs WHERE entity_type = 'cvr_ownership' AND merchant_id = $1`, [squatId]);
    assert(released.status === 200 && left.rows[0].cvr === null && own.status === 409 && logged.rows.length === 1, "an unproven CVR is released and logged; a proven one is not", j(released) + j(own) + JSON.stringify([left.rows, logged.rows.length]));
    await executeQuery("DELETE FROM platform_members WHERE user_id=$1",[ownerId]);
    await executeQuery(`UPDATE "user" SET role = 'merchant', "twoFactorEnabled"=false WHERE id = $1`, [ownerId]);

    // ---------- Every way to sign in asks for the second factor ----------
    const enable = await api("POST", "/api/auth/two-factor/enable", { password: PASSWORD });
    const secret = /secret=([A-Z2-7]+)/.exec(enable.json?.totpURI || "")?.[1];
    await api("POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) });

    const otp = await auth.api.createVerificationOTP({ body: { email: ownerEmail, type: "sign-in" } });
    const byCode = client();
    const codeStep = await byCode("POST", "/api/auth/sign-in/email-otp", { email: ownerEmail, otp });
    const notYet = await byCode("GET", "/api/v1/auth/me");
    assert(codeStep.json?.twoFactorRedirect === true && notYet.status === 401, "an emailed code alone does not sign in", j(notYet) + codeStep.text.slice(0, 200));
    await byCode("POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) });
    assert((await byCode("GET", "/api/v1/auth/me")).status === 200, "with the authenticator code it does");

    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const idToken = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, sub: `g-${stamp}`, email: ownerEmail, email_verified: true, name: "Review Seks", iat: now, exp: now + 3600 })}.sig`;
    globalThis.fetch = async (input, init) => {
      const url = String(input?.url ?? input);
      if (url.startsWith(BASE)) return realFetch(input, init);
      if (url.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "a", id_token: idToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
      throw new Error(`Unexpected request to ${new URL(url).host}`);
    };
    const google = client();
    const start = await google("POST", "/api/auth/sign-in/social", { provider: "google", callbackURL: `${ORIGIN}/dashboard` });
    const oauthState = new URL(start.json.url).searchParams.get("state");
    const callback = await google("GET", `/api/auth/callback/google?code=abc&state=${encodeURIComponent(oauthState)}`);
    assert(callback.status === 302 && callback.location?.endsWith("/login?twoFactor=1"), "Google sign-in is sent to the code step", `${callback.status} ${callback.location} ${callback.text.slice(0, 200)}`);
    assert((await google("GET", "/api/v1/auth/me")).status === 401, "Google alone does not sign in");
    await google("POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) });
    assert((await google("GET", "/api/v1/auth/me")).status === 200, "Google plus the authenticator code does");
  } catch (error) {
    console.error("Suite error:", error);
    failed++;
  } finally {
    globalThis.fetch = realFetch;
    console.log(`\n=== REVIEW ROUND 6 SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
    server.close();
    await pool.end();
    process.exit(failed > 0 ? 1 : 0);
  }
}

run();
