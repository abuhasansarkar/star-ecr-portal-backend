/**
 * e-conomic integration, against a stand-in for its REST API (shapes copied from the public demo agreement).
 * The main promise under test: a Z-report is booked once and balanced, whatever goes wrong on the way.
 */
import http from "node:http";
import crypto from "node:crypto";
import { env } from "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { collectConfigIssues } from "../src/config/productionCheck.js";
import { retryDueDeliveries } from "../src/services/accounting/deliveries.js";
import { buildLines, buildPayload } from "../src/services/accounting/voucher.js";
import { isAllowedForTeamRole } from "../src/services/team.service.js";
import { open, seal } from "../src/utils/secretBox.js";

const PORT = 5092;
const FAKE_PORT = 5093;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = "http://localhost:3000";
const API = "/api/v1/accounting/e-conomic";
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

// ---------------------------------------------------------------- fake e-conomic
const year = String(new Date().getFullYear());
const fake = { mode: "ok", cvr: "", vouchers: [], booked: [], byKey: new Map(), posts: 0, agreements: { "grant-token-A": 111, "grant-token-B": 222 }, closed: false };

const fakeServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://fake");
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const agreement = fake.agreements[req.headers["x-agreementgranttoken"]];
  if (req.headers["x-appsecrettoken"] !== "app-secret" || !agreement) return send(401, { title: "Token does not correspond to a valid grant.", status: 401, errorCode: "GrantNotFound" });
  const collection = (items) => send(200, { collection: items, pagination: { results: items.length } });
  const text = /^text\$like:(.+)$/.exec(url.searchParams.get("filter") || "")?.[1];

  if (url.pathname === "/self") return send(200, { agreementNumber: agreement, user: { email: "private@example.test" }, company: { name: `Firma ${agreement}`, companyIdentificationNumber: fake.cvr } });
  if (url.pathname === "/journals")
    return collection([
      { journalNumber: 1, name: "Daglig", settings: {} },
      { journalNumber: 2, name: "Indbetalinger", settings: { entryTypeRestrictedTo: "customerPayment" } },
    ]);
  if (url.pathname === "/accounts")
    return collection([
      { accountNumber: 1000, name: "SALG", accountType: "heading" },
      { accountNumber: 1010, name: "Salg med moms", accountType: "profitAndLoss", blockDirectEntries: false },
      { accountNumber: 1020, name: "Salg uden moms", accountType: "profitAndLoss", blockDirectEntries: false },
      { accountNumber: 3990, name: "Øreafrunding", accountType: "profitAndLoss", blockDirectEntries: false },
      { accountNumber: 5810, name: "Kasse", accountType: "status", blockDirectEntries: false },
      { accountNumber: 5820, name: "Kort", accountType: "status", blockDirectEntries: false },
      { accountNumber: 5600, name: "Debitorer", accountType: "status", blockDirectEntries: true },
    ]);
  if (url.pathname === "/vat-accounts")
    return collection([
      { vatCode: "U25", name: "Salg", ratePercentage: 25, vatType: { vatTypeNumber: 1 } },
      { vatCode: "I25", name: "Køb", ratePercentage: 25, vatType: { vatTypeNumber: 2 } },
    ]);
  if (url.pathname === "/accounting-years")
    return collection([{ year, fromDate: `${year}-01-01`, toDate: `${year}-12-31`, ...(fake.closed ? { closed: true } : {}), entries: `https://restapi.e-conomic.com/accounting-years/${year}/entries` }]);
  if (url.pathname === "/journals/1/entries") {
    if (fake.mode === "down") return send(503, {});
    return collection(fake.vouchers.flatMap((v) => v.lines.filter((l) => l.text.includes(text)).map((l) => ({ ...l, voucher: { voucherNumber: v.number } }))));
  }
  if (url.pathname === `/accounting-years/${year}/entries`)
    return collection(fake.booked.flatMap((v) => v.lines.filter((l) => l.text.includes(text)).map((l) => ({ ...l, voucherNumber: v.number }))));
  if (req.method === "POST" && url.pathname === "/journals/1/vouchers") {
    fake.posts++;
    if (fake.mode === "down") return send(503, {});
    if (fake.mode === "reject") return send(400, { message: "Validation error.", httpStatusCode: 400, errors: { entries: { items: [{ account: { errors: [{ errorMessage: "Account '1010' is barred." }] } }] } } });
    const key = req.headers["idempotency-key"];
    let voucher = fake.byKey.get(key);
    if (!voucher) {
      const body = JSON.parse(raw);
      voucher = { number: 500 + fake.vouchers.length + fake.booked.length, body, lines: body.entries.financeVouchers };
      fake.vouchers.push(voucher);
      if (key) fake.byKey.set(key, voucher);
    }
    if (fake.mode === "slow") await new Promise((r) => setTimeout(r, 400));
    // The voucher was created, but the answer never arrives.
    if (fake.mode === "lost") return req.socket.destroy();
    return send(201, [{ voucherNumber: voucher.number }]);
  }
  return send(404, { message: "Not found", httpStatusCode: 404 });
});

// ---------------------------------------------------------------- portal client
function client(cookie) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      redirect: "manual",
      headers: { Accept: "application/json", Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (res.headers.get("content-type") || "").includes("json") ? await res.json().catch(() => null) : null;
    return { status: res.status, json, location: res.headers.get("location") };
  };
}

async function createMerchant(email, cvr) {
  const password = "Accounting#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Regnskab Tester" } });
  const { rows } = await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Regnskab ApS', "addressStreet" = 'Algade', "addressNumber" = '9', "postCode" = '4000',
       city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test' WHERE LOWER(email) = $2 RETURNING id`,
    [cvr, email]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ email, password }) });
  return { id: rows[0].id, api: client(res.headers.get("set-cookie")) };
}

const line = (name, unitPrice, vatRate = 25) => ({ productName: name, quantity: 1, unitPrice, vatRate, isTaxInclusive: true });
const cents = (n) => Math.round(n * 100);
const deliveryOf = async (zId) => (await executeQuery(`SELECT * FROM accounting_deliveries WHERE z_report_id = $1`, [zId])).rows[0];
const vouchersFor = (reference) => [...fake.vouchers, ...fake.booked].filter((v) => v.lines[0].text.includes(reference));

async function run() {
  console.log("=== STARTING ACCOUNTING (E-CONOMIC) SUITE ===\n");

  // =============================== PURE PARTS ===============================
  env.ACCOUNTING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  const sealed = seal("secret-token", "merchant-1");
  const throws = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  assert(open(sealed, "merchant-1") === "secret-token" && !sealed.includes("secret-token"), "a token is encrypted and can be read back");
  assert(throws(() => open(sealed, "merchant-2")), "a token copied to another merchant cannot be read");
  assert(throws(() => open(sealed.slice(0, -3) + "AAA", "merchant-1")), "a changed token is refused");

  const z = { vatBreakdown: JSON.stringify([{ rateBps: 2500, grossOre: 10000 }]), paymentBreakdown: JSON.stringify([{ code: "CASH", description: "Kontant", amountOre: 9000 }]), roundingOre: 0 };
  assert(buildLines(z, null).problems.some((p) => p.code === "unbalanced"), "lines that do not add up are refused");
  const long = buildPayload({ lines: [{ accountNumber: 1, text: "x".repeat(300), amountOre: 1 }], date: "2026-01-01", year: "2026", journalNumber: 1, label: "L", reference: "SP-123" });
  const longText = long.entries.financeVouchers[0].text;
  assert(longText.length === 250 && longText.endsWith("(SP-123)"), "a long text is cut to 250 characters without losing the reference", String(longText.length));

  const issues = (over) => collectConfigIssues({ ...env, ...over }, { mailerConfigured: true }).filter((i) => i.key.startsWith("ECONOMIC"));
  assert(issues({ ECONOMIC_APP_SECRET_TOKEN: "", ECONOMIC_INSTALLATION_URL: "" }).length === 0, "e-conomic is optional in production");
  assert(issues({ ECONOMIC_APP_SECRET_TOKEN: "x", ECONOMIC_INSTALLATION_URL: "https://e.test", ACCOUNTING_ENCRYPTION_KEY: "short" })[0]?.level === "error", "a half-finished e-conomic configuration is reported");

  const can = isAllowedForTeamRole;
  assert(
    can("administrator", "POST", "/accounting/e-conomic/connect") &&
      !["manager", "supervisor", "accountant"].some((r) => can(r, "POST", "/accounting/e-conomic/connect") || can(r, "POST", "/accounting/e-conomic/disconnect")),
    "only the owner and administrators connect and disconnect"
  );
  assert(
    can("accountant", "PUT", "/accounting/e-conomic/mapping") && can("accountant", "POST", "/accounting/e-conomic/z-reports/abc/send") && !can("supervisor", "POST", "/accounting/e-conomic/z-reports/abc/send") && !can("manager", "PUT", "/accounting/e-conomic/mapping"),
    "the accountant chooses accounts and sends; supervisor and manager do not"
  );

  await initializeDatabase();
  const server = app.listen(PORT);
  await new Promise((r) => fakeServer.listen(FAKE_PORT, r));
  const stamp = Date.now();

  try {
    const cvr = String(stamp + 71).slice(-8);
    const { id: merchantId, api } = await createMerchant(`acct_${stamp}@example.test`, cvr);
    const other = await createMerchant(`acct2_${stamp}@example.test`, String(stamp + 72).slice(-8));

    // =============================== CONNECT ===============================
    env.ECONOMIC_APP_SECRET_TOKEN = "";
    const off = await api("GET", API);
    const offConnect = await api("POST", `${API}/connect`);
    assert(off.status === 200 && off.json.data.configured === false && offConnect.status === 409, "without server settings the feature says it is not set up");

    Object.assign(env, { ECONOMIC_APP_SECRET_TOKEN: "app-secret", ECONOMIC_INSTALLATION_URL: "https://secure.e-conomic.example/install", ECONOMIC_API_BASE_URL: `http://localhost:${FAKE_PORT}` });
    fake.cvr = cvr;

    const unasked = await api("GET", `${API}/callback?token=grant-token-B`);
    assert(unasked.status === 303 && unasked.location.endsWith("economic=failed") && (await api("GET", API)).json.data.connection === null, "a token nobody asked for is ignored (no one can attach their own books)");
    const anonymous = await client()("GET", `${API}/callback?token=grant-token-A`);
    assert(anonymous.status === 303 && anonymous.location.endsWith("economic=signin"), "a signed-out visitor is sent back to sign in");

    const start = await api("POST", `${API}/connect`);
    assert(start.json?.data?.url === "https://secure.e-conomic.example/install", "connect returns e-conomic's page");
    const stolen = await other.api("GET", `${API}/callback?token=grant-token-A`);
    assert(stolen.location.endsWith("economic=failed"), "another merchant cannot finish this connection");
    const bad = await api("GET", `${API}/callback?token=wrong-token-123`);
    assert(bad.location.endsWith("economic=failed") && (await api("GET", API)).json.data.connection === null, "a token e-conomic does not know is not stored");

    await api("POST", `${API}/connect`);
    const done = await api("GET", `${API}/callback?token=grant-token-A`);
    const overview = await api("GET", API);
    assert(done.location === `${env.CLIENT_URL}/dashboard/accounting?economic=connected` && !done.location.includes("token"), "connecting leads back to the portal without the token in the address");
    assert(overview.json.data.connection?.companyName === "Firma 111" && overview.json.data.connection.cvrMatches === true, "the portal shows which company is connected", JSON.stringify(overview.json.data));
    const again = await api("GET", `${API}/callback?token=grant-token-B`);
    assert(again.location.endsWith("economic=failed"), "a connection request works only once");
    const [stored] = (await executeQuery(`SELECT * FROM accounting_connections WHERE merchant_id = $1`, [merchantId])).rows;
    assert(!JSON.stringify(stored).includes("grant-token-A") && !JSON.stringify(stored).includes("private@") && !JSON.stringify(overview.json).includes("oken"), "the token is stored encrypted and never returned");

    // =============================== MAPPING ===============================
    const options = (await api("GET", `${API}/options`)).json.data;
    assert(options.journals.map((j) => j.journalNumber).join() === "1", "only journals that take finance vouchers are offered");
    assert(!options.accounts.some((a) => [1000, 5600].includes(a.accountNumber)) && options.accounts.length === 5, "headings and blocked accounts are not offered");
    assert(options.vatCodes.map((v) => v.vatCode).join() === "U25", "only sales VAT codes are offered");

    await api("GET", "/api/v1/payment-methods"); // creates the default methods, CASH among them
    const card = `K${String(stamp).slice(-5)}`;
    await api("POST", "/api/v1/payment-methods", { code: card, description: "Kort", isDigital: true });
    const mapping = {
      journalNumber: 1,
      vat: { 2500: { accountNumber: 1010, vatCode: "U25" }, 0: { accountNumber: 1020, vatCode: null } },
      payments: { CASH: 5810, [card]: 5820 },
      roundingAccount: 3990,
    };
    const wrong = await api("PUT", `${API}/mapping`, { ...mapping, journalNumber: 2, vat: { 2500: { accountNumber: 1000, vatCode: "I25" } } });
    assert(wrong.status === 400 && wrong.json.errors.length === 3, "wrong journal, heading account and purchase VAT code are all refused", JSON.stringify(wrong.json));
    const noCode = await api("PUT", `${API}/mapping`, { ...mapping, vat: { 2500: { accountNumber: 1010, vatCode: null } } });
    assert(noCode.status === 400, "25% sales need a VAT code, or the VAT would be booked as income");

    // =============================== SALES AND Z-REPORT ===============================
    const sale = async (lines, payments) => {
      const r = await api("POST", "/api/v1/transactions", { lines, payments });
      if (r.status !== 201) throw new Error(`sale failed: ${JSON.stringify(r.json)}`);
      return r.json.data;
    };
    const closeDay = async () => (await api("POST", "/api/v1/reports/z", {})).json.data;
    const quickZ = async (price = 125) => {
      await sale([line("Kaffe", price)], [{ paymentMethodCode: "CASH", amount: price }]);
      return closeDay();
    };
    const send = (zId) => api("POST", `${API}/z-reports/${zId}/send`);
    const items = async () => (await api("GET", `${API}/z-reports?limit=100`)).json.data.items;

    await sale([line("Frokost", 99.8)], [{ paymentMethodCode: "CASH", amount: 200 }]); // rounded up to 100, change 100
    await sale([line("Vare", 250)], [{ paymentMethodCode: card, amount: 250 }]);
    await sale([line("Avis", 40, 0), line("Is", 60)], [{ paymentMethodCode: card, amount: 70 }, { paymentMethodCode: "CASH", amount: 30 }]);
    const toRefund = await sale([line("Fejl", 50)], [{ paymentMethodCode: "CASH", amount: 50 }]);
    const refund = await api("POST", `/api/v1/transactions/${toRefund.id}/refund`, { reason: "Fortrudt" });
    const training = await api("POST", "/api/v1/transactions", { lines: [line("Øvelse", 999)], payments: [{ paymentMethodCode: "CASH", amount: 999 }], isTraining: true });
    assert(refund.status === 201 && training.status === 201, "setup: sales, a refund and a training sale", JSON.stringify([refund.json?.message, training.json?.message]));
    const z1 = await closeDay();

    let [item] = await items();
    assert(item.id === z1.id && item.problems.length > 0 && item.delivery === null, "before accounts are chosen the list says what is missing", JSON.stringify(item.problems));
    const early = await send(z1.id);
    assert(early.status === 409 && fake.posts === 0, "nothing is sent before accounts are chosen");

    const saved = await api("PUT", `${API}/mapping`, mapping);
    assert(saved.status === 200 && saved.json.data.mapping.vat["2500"].vatCode === "U25", "accounts are saved", JSON.stringify(saved.json));
    [item] = await items();
    assert(item.problems.length === 0 && item.lines.reduce((s, l) => s + cents(l.amount), 0) === 0, "the preview is complete and balanced", JSON.stringify(item));

    const sent = await send(z1.id);
    const voucher = fake.vouchers[0];
    const amounts = Object.fromEntries((voucher?.lines || []).map((l) => [l.account.accountNumber, l.amount]));
    assert(sent.status === 200 && sent.json.data.voucherNumber === 500, "Send creates the voucher and shows its number", JSON.stringify(sent.json));
    assert(
      amounts[5810] === 130 && amounts[5820] === 320 && amounts[1010] === -409.8 && amounts[1020] === -40 && amounts[3990] === -0.2,
      "cash (less change and refund), card, sales incl. VAT, VAT-free sales and rounding land on the right accounts; training is left out",
      JSON.stringify(amounts)
    );
    assert(voucher.lines.reduce((s, l) => s + cents(l.amount), 0) === 0, "the voucher adds up to zero");
    assert(voucher.lines.find((l) => l.account.accountNumber === 1010).vatAccount.vatCode === "U25" && voucher.lines.filter((l) => l.vatAccount).length === 1, "only the 25% sales line carries the VAT code");
    assert(voucher.body.accountingYear.year === year && voucher.lines.every((l) => l.currency.code === "DKK" && l.date.startsWith(year)), "the voucher has the accounting year, currency and date");

    const twice = await send(z1.id);
    assert(twice.status === 409 && fake.vouchers.length === 1, "a sent Z-report cannot be sent again");
    const foreign = await other.api("POST", `${API}/z-reports/${z1.id}/send`);
    assert(foreign.status === 404, "another merchant's Z-report cannot be sent");

    // The accounting date is the day of the sale, not of the Z-report made the next morning.
    const zLate = await quickZ();
    const admin = await pool.connect();
    try {
      // Z-reports are append-only; a superuser session may skip that guard, which only this test needs.
      await admin.query("SET session_replication_role = replica");
      const moved = await admin.query(`UPDATE z_reports SET period_end = period_end + INTERVAL '2 days' WHERE id = $1`, [zLate.id]);
      if (moved.rowCount !== 1) throw new Error("setup: the Z-report was not moved");
    } finally {
      await admin.query("SET session_replication_role = DEFAULT");
      admin.release();
    }
    const lateItem = (await items()).find((i) => i.id === zLate.id);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: env.DEFAULT_TIMEZONE }).format(new Date());
    assert(lateItem.date === today, "the accounting date is the day of the last sale", JSON.stringify([lateItem.date, today]));

    // =============================== WHEN THINGS GO WRONG ===============================
    // Two clicks at once.
    fake.mode = "slow";
    const zDouble = await quickZ();
    const clicks = await Promise.all([send(zDouble.id), send(zDouble.id), send(zDouble.id)]);
    const dDouble = await deliveryOf(zDouble.id);
    assert(clicks.filter((c) => c.status === 200).length === 1 && vouchersFor(dDouble.reference).length === 1, "three clicks at once give one voucher", JSON.stringify(clicks.map((c) => c.status)));

    // Created in e-conomic, but the answer got lost.
    fake.mode = "lost";
    const zLost = await quickZ();
    const lost = await send(zLost.id);
    let row = await deliveryOf(zLost.id);
    assert(lost.status === 424 && row.status === "retry" && vouchersFor(row.reference).length === 1, "a lost answer is marked for another try", JSON.stringify([lost.status, row.status]));
    fake.mode = "ok";
    const notYet = await retryDueDeliveries();
    assert(notYet.checked === 0, "the job waits before trying again");
    // Meanwhile the accountant books the draft, and e-conomic has forgotten the key.
    fake.booked.push(...fake.vouchers.splice(fake.vouchers.indexOf(vouchersFor(row.reference)[0]), 1));
    fake.byKey.clear();
    await executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW(), key_created_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [row.id]);
    const postsBefore = fake.posts;
    const retried = await retryDueDeliveries();
    row = await deliveryOf(zLost.id);
    assert(retried.sent === 1 && row.status === "sent" && row.voucher_number === fake.booked[0].number && fake.posts === postsBefore, "the booked voucher is found and not created twice", JSON.stringify([retried, row.status, row.voucher_number]));

    // e-conomic is down, then comes back.
    fake.mode = "down";
    const zDown = await quickZ();
    const down = await send(zDown.id);
    const keyBefore = (await deliveryOf(zDown.id)).idempotency_key;
    fake.mode = "ok";
    await executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW() WHERE z_report_id = $1`, [zDown.id]);
    await retryDueDeliveries();
    row = await deliveryOf(zDown.id);
    assert(down.status === 424 && row.status === "sent" && row.idempotency_key === keyBefore && vouchersFor(row.reference).length === 1, "after an outage the job sends it with the same key", JSON.stringify([down.status, row.status]));

    const jobLog = await executeQuery(`SELECT actor_user_id, new_values FROM config_audit_logs WHERE entity_type = 'accounting_delivery' AND entity_id = $1`, [zDown.id]);
    assert(jobLog.rows.length === 1 && jobLog.rows[0].actor_user_id === merchantId, "a report finished by the job is in the activity log under the person who sent it", JSON.stringify(jobLog.rows));

    // Nothing answers at all: one wait, not one per report.
    const zA = await quickZ();
    const zB = await quickZ();
    const realUrl = env.ECONOMIC_API_BASE_URL;
    env.ECONOMIC_API_BASE_URL = "http://127.0.0.1:9";
    const row0 = await deliveryOf(zDown.id);
    for (const z of [zA, zB]) {
      await executeQuery(
        `INSERT INTO accounting_deliveries(merchant_id,z_report_id,agreement_number,status,reference,journal_number,payload,idempotency_key,next_attempt_at)
         VALUES($1,$2,111,'retry',$3,1,$4,gen_random_uuid(),NOW())`,
        [merchantId, z.id, `SP-${z.id.slice(0, 8)}`, JSON.stringify(row0.payload)]
      );
    }
    const unreachable = await retryDueDeliveries();
    env.ECONOMIC_API_BASE_URL = realUrl;
    assert(unreachable.checked === 1 && unreachable.failed === 1, "when e-conomic cannot be reached the job stops after the first report", JSON.stringify(unreachable));
    await executeQuery(`DELETE FROM accounting_deliveries WHERE z_report_id IN ($1,$2)`, [zA.id, zB.id]);

    // A crash in the middle of sending.
    const zCrash = await quickZ();
    await send(zCrash.id);
    await executeQuery(`UPDATE accounting_deliveries SET status = 'sending', claimed_at = NOW() - INTERVAL '1 hour', voucher_number = NULL WHERE z_report_id = $1`, [zCrash.id]);
    await retryDueDeliveries();
    row = await deliveryOf(zCrash.id);
    assert(row.status === "sent" && vouchersFor(row.reference).length === 1, "a send interrupted by a crash is finished without a duplicate");

    // Refused, corrected, sent again.
    fake.mode = "reject";
    const zReject = await quickZ();
    const rejected = await send(zReject.id);
    row = await deliveryOf(zReject.id);
    assert(rejected.status === 422 && rejected.json.message.includes("Account '1010' is barred.") && row.status === "failed", "a refusal shows e-conomic's reason", JSON.stringify(rejected.json));
    await executeQuery(`UPDATE accounting_deliveries SET claimed_at = NOW() - INTERVAL '1 hour' WHERE z_report_id = $1`, [zReject.id]);
    assert((await retryDueDeliveries()).checked === 0, "a refused report is left for the merchant to correct");
    fake.mode = "ok";
    await api("PUT", `${API}/mapping`, { ...mapping, vat: { ...mapping.vat, 2500: { accountNumber: 1020, vatCode: "U25" } } });
    const corrected = await send(zReject.id);
    row = await deliveryOf(zReject.id);
    assert(corrected.status === 200 && vouchersFor(row.reference)[0].lines.some((l) => l.account.accountNumber === 1020), "after a correction the new accounts are used", JSON.stringify(corrected.json));
    await api("PUT", `${API}/mapping`, mapping);

    // The job gives up in the end and tells the owner.
    fake.mode = "down";
    const zGiveUp = await quickZ();
    await send(zGiveUp.id);
    await executeQuery(`UPDATE accounting_deliveries SET attempts = 7, next_attempt_at = NOW() WHERE z_report_id = $1`, [zGiveUp.id]);
    await retryDueDeliveries();
    fake.mode = "ok";
    const notes = (await api("GET", "/api/v1/notifications")).json.data.items;
    assert((await deliveryOf(zGiveUp.id)).status === "failed" && notes.some((n) => n.type === "accounting_failed" && n.data.zNumber === zGiveUp.zNumber), "after the last attempt the owner gets an alert");

    // A closed year.
    fake.closed = true;
    const zClosed = await quickZ();
    const closed = await send(zClosed.id);
    assert(closed.status === 409 && closed.json.message.includes("accounting year") && !(await deliveryOf(zClosed.id)), "nothing is sent into a closed accounting year");
    fake.closed = false;

    // Access withdrawn in e-conomic, then working again.
    fake.agreements = { "grant-token-B": 222 };
    const revoked = await send(zClosed.id);
    const revokedView = (await api("GET", API)).json.data;
    const revokedNote = (await api("GET", "/api/v1/notifications")).json.data.items.filter((n) => n.type === "accounting_disconnected");
    await send(zClosed.id);
    const stillOne = (await api("GET", "/api/v1/notifications")).json.data.items.filter((n) => n.type === "accounting_disconnected");
    assert(revoked.status === 409 && revokedView.connection.status === "revoked" && revokedNote.length === 1 && stillOne.length === 1, "withdrawn access is shown and reported once", JSON.stringify([revoked.status, revokedView.connection.status, revokedNote.length, stillOne.length]));
    await retryDueDeliveries();
    assert((await api("GET", API)).json.data.connection.status === "revoked", "the job leaves a connection alone that still does not work");
    fake.agreements = { "grant-token-A": 111, "grant-token-B": 222 };
    await retryDueDeliveries();
    assert((await api("GET", API)).json.data.connection.status === "active", "when it works again the job makes the connection active by itself");
    const recovered = await send(zClosed.id);
    assert(recovered.status === 200, "and Z-reports can be sent again");

    // =============================== DISCONNECT / RECONNECT ===============================
    const offNow = await api("POST", `${API}/disconnect`);
    const [gone] = (await executeQuery(`SELECT * FROM accounting_connections WHERE merchant_id = $1`, [merchantId])).rows;
    assert(offNow.json.data.connection.status === "disconnected" && gone.grant_token_encrypted === null && (await send(z1.id)).status === 409, "disconnecting deletes the token");
    await api("POST", `${API}/connect`);
    await api("GET", `${API}/callback?token=grant-token-A`);
    const same = (await api("GET", API)).json.data;
    assert(same.mapping?.journalNumber === 1 && (await send(z1.id)).status === 409, "reconnecting the same books keeps the accounts and what was sent");
    fake.cvr = "11111111";
    await api("POST", `${API}/connect`);
    await api("GET", `${API}/callback?token=grant-token-B`);
    const different = (await api("GET", API)).json.data;
    assert(different.connection.agreementNumber === 222 && different.mapping === null && different.connection.cvrMatches === false, "other books start without accounts, and a different CVR is pointed out");

    const { rows: audits } = await executeQuery(`SELECT entity_type, action, old_values, new_values FROM config_audit_logs WHERE merchant_id = $1 AND entity_type LIKE 'accounting%'`, [merchantId]);
    const kinds = new Set(audits.map((a) => `${a.entity_type}:${a.action}`));
    assert(
      ["accounting_connection:connect", "accounting_connection:disconnect", "accounting_mapping:create", "accounting_mapping:update", "accounting_delivery:send"].every((k) => kinds.has(k)) && !JSON.stringify(audits).includes("grant-token"),
      "connecting, accounts and sending are in the activity log, without the token",
      JSON.stringify([...kinds])
    );
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    fakeServer.close();
    fakeServer.closeAllConnections();
    await pool.end();
  }

  console.log(`\n=== ACCOUNTING SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
