/**
 * Dinero integration, against a stand-in for Visma Connect (OAuth) and the Dinero API (shapes from Dinero's OpenAPI).
 * The main promise under test: a Z-report is booked at most once, and when StarPay cannot tell whether Dinero got it,
 * it stops and lets a person decide instead of guessing.
 */
import http from "node:http";
import crypto from "node:crypto";
import { env } from "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { collectConfigIssues } from "../src/config/productionCheck.js";
import { retryDueDeliveries } from "../src/services/accounting/deliveries.js";
import { buildDineroPayload } from "../src/services/accounting/dineroVoucher.js";
import { isAllowedForTeamRole } from "../src/services/team.service.js";

const PORT = 5094;
const FAKE_PORT = 5095;
const BASE = `http://localhost:${PORT}`;
const FAKE = `http://localhost:${FAKE_PORT}`;
const ORIGIN = "http://localhost:3000";
const API = "/api/v1/accounting/dinero";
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

const cents = (n) => Math.round(n * 100);

// ---------------------------------------------------------------- fake Visma Connect + Dinero
const organization = (id, name, cvr, hasPro) => ({
  Id: id,
  Name: name,
  VatNumber: cvr ? `DK${cvr}` : null,
  Email: "private@example.test",
  IsVatFree: false,
  IsTaxFreeUnion: false,
  Subscription: { HasPro: hasPro, HasPayingPro: hasPro, HasStarterPlus: false, HasTotal: false, HasYfs: false },
});
const fake = {
  mode: "ok",
  posts: 0,
  tokenCalls: 0,
  vouchers: [],
  logins: new Map(), // code -> organization ids
  refresh: new Map(), // refresh token -> organization ids
  access: new Map(), // access token -> organization ids
  orgs: {},
  seq: 0,
};
/** A person signing in at Visma: returns the code Visma would put in the redirect. */
const vismaLogin = (orgIds) => {
  const code = `C0DE${++fake.seq}${crypto.randomBytes(16).toString("hex")}`;
  fake.logins.set(code, orgIds);
  return code;
};

const fakeServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://fake");
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  let raw = "";
  for await (const chunk of req) raw += chunk;

  if (req.method === "POST" && url.pathname === "/connect/token") {
    fake.tokenCalls++;
    const form = new URLSearchParams(raw);
    if (!String(req.headers["content-type"]).startsWith("application/x-www-form-urlencoded")) return send(400, { error: "invalid_request" });
    if (form.get("client_id") !== "isv_StarPayTest" || form.get("client_secret") !== "client-secret") return send(400, { error: "invalid_client" });
    const issue = (orgIds, refreshToken) => {
      const accessToken = `acc-${++fake.seq}`;
      fake.access.set(accessToken, orgIds);
      return send(200, { access_token: accessToken, expires_in: 3600, token_type: "Bearer", refresh_token: refreshToken, scope: "dineropublicapi:read dineropublicapi:write offline_access" });
    };
    if (form.get("grant_type") === "authorization_code") {
      const orgIds = fake.logins.get(form.get("code"));
      fake.logins.delete(form.get("code"));
      if (!orgIds || form.get("redirect_uri") !== env.DINERO_REDIRECT_URI) return send(400, { error: "invalid_grant" });
      const refreshToken = `ref-${++fake.seq}`;
      fake.refresh.set(refreshToken, orgIds);
      return issue(orgIds, refreshToken);
    }
    if (form.get("grant_type") === "refresh_token") {
      const orgIds = fake.refresh.get(form.get("refresh_token"));
      if (!orgIds) return send(400, { error: "invalid_grant" });
      return issue(orgIds, form.get("refresh_token"));
    }
    return send(400, { error: "unsupported_grant_type" });
  }

  const orgIds = fake.access.get(/^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1]);
  if (!orgIds) return send(401, { Message: "Unauthorized" });
  if (url.pathname === "/v1.1/organizations") return send(200, orgIds.map((id) => fake.orgs[id]));
  const match = /^\/v1\/(\d+)\/(.+)$/.exec(url.pathname);
  if (!match || !orgIds.includes(Number(match[1]))) return send(403, { Code: 41, Message: "No access to this organization." });
  const [, orgId, rest] = match;
  if (!fake.orgs[orgId].Subscription.HasPro) return send(403, { Code: 90, Message: "Forbidden" });

  if (req.method === "GET" && rest === "accounts/entry")
    return send(200, [
      { AccountNumber: 1000, Name: "Salg af varer m/moms", IsHidden: false, IsDefaultSalesAccount: true },
      { AccountNumber: 1010, Name: "Salg uden moms", IsHidden: false, IsDefaultSalesAccount: false },
      { AccountNumber: 3990, Name: "Øreafrunding", IsHidden: false, IsDefaultSalesAccount: false },
      { AccountNumber: 2750, Name: "Gammel konto", IsHidden: true, IsDefaultSalesAccount: false },
    ]);
  if (req.method === "GET" && rest === "accounts/deposit")
    return send(200, [
      { AccountNumber: 55000, Name: "Kasse", IsHidden: false, IsDefault: true },
      { AccountNumber: 55010, Name: "Bank", IsHidden: false, IsDefault: false },
    ]);
  if (req.method === "GET" && rest === "vatTypes")
    return send(200, [
      { VatCode: "U25", Name: "Salgsmoms 25%", VatRate: 0.25 },
      { VatCode: "I25", Name: "Købsmoms 25%", VatRate: 0.25 },
      { VatCode: "UEUV", Name: "EU-salg af varer", VatRate: 0 },
    ]);
  if (req.method === "POST" && rest === "vouchers/manuel") {
    fake.posts++;
    if (fake.mode === "down") return send(503, { Message: "Service unavailable" });
    if (fake.mode === "busy") return send(429, "API calls quota exceeded! (100 per minute)");
    if (fake.mode === "reject") return send(400, { Code: 42, Message: "Validation failed.", ValidationErrors: { "Lines[0].BalancingAccountNumber": "Konto 1000 er spærret." } });
    const body = JSON.parse(raw);
    const voucher = { orgId: Number(orgId), guid: crypto.randomUUID(), number: 700 + fake.vouchers.length, body };
    fake.vouchers.push(voucher);
    // Created, but the answer never arrives.
    if (fake.mode === "lost") return req.socket.destroy();
    if (fake.mode === "empty") {
      res.writeHead(201);
      return res.end();
    }
    return send(201, { Guid: voucher.guid, VoucherNumber: voucher.number, Status: "Draft", Timestamp: "0000000000A1B2C3", TotalInclVat: 0, TotalExclVat: 0, Lines: [] });
  }
  return send(404, { Message: "Not found" });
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
  await auth.api.signUpEmail({ body: { email, password, name: "Dinero Tester" } });
  const { rows } = await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Bogføring ApS', "addressStreet" = 'Algade', "addressNumber" = '9', "postCode" = '4000',
       city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test' WHERE LOWER(email) = $2 RETURNING id`,
    [cvr, email]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ email, password }) });
  return { id: rows[0].id, api: client(res.headers.get("set-cookie")) };
}

const line = (name, unitPrice, vatRate = 25) => ({ productName: name, quantity: 1, unitPrice, vatRate, isTaxInclusive: true });
const deliveryOf = async (zId) => (await executeQuery(`SELECT * FROM accounting_deliveries WHERE z_report_id = $1 AND provider = 'dinero'`, [zId])).rows[0];
const vouchersFor = (reference) => fake.vouchers.filter((v) => v.body.ExternalReference === reference);
/** Debit positive, credit negative, per account, in øre. */
function perAccount(lines) {
  const totals = {};
  for (const l of lines) {
    totals[l.AccountNumber] = (totals[l.AccountNumber] || 0) + cents(l.Amount);
    totals[l.BalancingAccountNumber] = (totals[l.BalancingAccountNumber] || 0) - cents(l.Amount);
  }
  return totals;
}

async function run() {
  console.log("=== STARTING ACCOUNTING (DINERO) SUITE ===\n");
  env.ACCOUNTING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  Object.assign(env, { ECONOMIC_APP_SECRET_TOKEN: "", ECONOMIC_INSTALLATION_URL: "", DINERO_CLIENT_ID: "", DINERO_CLIENT_SECRET: "" });

  // =============================== PURE PARTS ===============================
  const zLines = [
    { kind: "payment", text: "Kontant", accountNumber: 55000, vatCode: null, amountOre: 13000 },
    { kind: "payment", text: "Kort", accountNumber: 55010, vatCode: null, amountOre: 32000 },
    { kind: "sales", text: "Salg 25% moms", accountNumber: 1000, vatCode: "U25", amountOre: -40980 },
    { kind: "sales", text: "Salg 0% moms", accountNumber: 1010, vatCode: null, amountOre: -4000 },
    { kind: "rounding", text: "Øreafrunding", accountNumber: 3990, vatCode: null, amountOre: -20 },
  ];
  const payload = buildDineroPayload({ lines: zLines, date: "2026-12-22", label: "StarPay Z-1", reference: "SP-0123456789abcdef" });
  const totals = perAccount(payload.Lines);
  assert(
    totals[55000] === 13000 && totals[55010] === 32000 && totals[1000] === -40980 && totals[1010] === -4000 && totals[3990] === -20,
    "paired lines give every account exactly its total from the Z-report",
    JSON.stringify(totals)
  );
  assert(payload.Lines.length === 4 && payload.Lines.every((l) => l.Amount > 0 && l.AccountNumber && l.BalancingAccountNumber), "every line balances by itself, and no more lines than needed");
  assert(
    payload.Lines.every((l) => l.AccountVatCode === "none") && payload.Lines.filter((l) => l.BalancingAccountVatCode === "U25").length === 2 && payload.Lines.filter((l) => l.BalancingAccountVatCode === "none").length === 2,
    "only the 25% sales carry a VAT code; payments and 0% sales say 'none' so no account default applies"
  );
  assert(payload.ExternalReference === "SP-0123456789abcdef" && payload.VoucherDate === "2026-12-22" && payload.Lines.every((l) => l.Description.endsWith("(SP-0123456789abcdef)")), "the reference is on the voucher and on every line, for a person to search for");
  const long = buildDineroPayload({ lines: [{ text: "x".repeat(300), accountNumber: 1, amountOre: 100 }, { text: "y", accountNumber: 2, amountOre: -100 }], date: "2026-01-01", label: "L", reference: "SP-1" });
  assert(long.Lines[0].Description.length <= 200 && long.Lines[0].Description.endsWith("(SP-1)"), "a long text is cut without losing the reference");

  const issues = (over) => collectConfigIssues({ ...env, ...over }, { mailerConfigured: true }).filter((i) => i.key.startsWith("DINERO"));
  assert(issues({ DINERO_CLIENT_ID: "", DINERO_CLIENT_SECRET: "" }).length === 0, "Dinero is optional in production");
  assert(issues({ DINERO_CLIENT_ID: "isv_X", DINERO_CLIENT_SECRET: "", ACCOUNTING_ENCRYPTION_KEY: "short" }).some((i) => i.level === "error"), "a half-finished Dinero configuration is reported");
  assert(
    issues({ DINERO_CLIENT_ID: "isv_X", DINERO_CLIENT_SECRET: "s", DINERO_REDIRECT_URI: "http://api.example.dk/api/v1/accounting/dinero/callback" }).some((i) => i.key === "DINERO_REDIRECT_URI"),
    "a redirect address without https is reported"
  );

  const can = isAllowedForTeamRole;
  assert(
    can("administrator", "POST", "/accounting/dinero/connect") &&
      can("administrator", "POST", "/accounting/dinero/organization") &&
      !["manager", "supervisor", "accountant"].some((r) => ["connect", "disconnect", "organization"].some((p) => can(r, "POST", `/accounting/dinero/${p}`))),
    "only the owner and administrators connect, choose the company and disconnect"
  );
  assert(
    can("accountant", "PUT", "/accounting/dinero/mapping") &&
      can("accountant", "POST", "/accounting/dinero/z-reports/abc/send") &&
      can("accountant", "POST", "/accounting/dinero/z-reports/abc/confirm") &&
      !can("supervisor", "POST", "/accounting/dinero/z-reports/abc/send") &&
      !can("manager", "PUT", "/accounting/dinero/mapping"),
    "the accountant chooses accounts, sends and confirms; supervisor and manager do not"
  );

  await initializeDatabase();
  const server = app.listen(PORT);
  await new Promise((r) => fakeServer.listen(FAKE_PORT, r));
  const stamp = Date.now();

  try {
    const cvr = String(stamp + 81).slice(-8);
    const { id: merchantId, api } = await createMerchant(`dinero_${stamp}@example.test`, cvr);
    const other = await createMerchant(`dinero2_${stamp}@example.test`, String(stamp + 82).slice(-8));
    fake.orgs = {
      1001: organization(1001, "Bogføring ApS", cvr, true),
      1002: organization(1002, "Søsterselskab ApS", "11111111", true),
      2001: organization(2001, "Uden Pro ApS", null, false),
    };

    // =============================== CONNECT ===============================
    const off = await api("GET", API);
    const offConnect = await api("POST", `${API}/connect`);
    assert(off.status === 200 && off.json.data.configured === false && offConnect.status === 409, "without server settings the feature says it is not set up");

    Object.assign(env, {
      DINERO_CLIENT_ID: "isv_StarPayTest",
      DINERO_CLIENT_SECRET: "client-secret",
      DINERO_REDIRECT_URI: `${BASE}${API}/callback`,
      DINERO_API_BASE_URL: FAKE,
      DINERO_AUTH_BASE_URL: FAKE,
    });

    const unasked = await api("GET", `${API}/callback?code=${vismaLogin([1001])}&state=${"s".repeat(43)}`);
    assert(unasked.status === 303 && unasked.location.endsWith("dinero=failed") && (await api("GET", API)).json.data.connection === null, "an answer nobody asked for is ignored");
    const anonymous = await client()("GET", `${API}/callback?code=${vismaLogin([1001])}&state=${"s".repeat(43)}`);
    assert(anonymous.location.endsWith("dinero=signin"), "a signed-out visitor is sent back to sign in");

    const start = await api("POST", `${API}/connect`);
    const authorize = new URL(start.json.data.url);
    const state = authorize.searchParams.get("state");
    assert(
      authorize.origin + authorize.pathname === `${FAKE}/connect/authorize` &&
        authorize.searchParams.get("client_id") === "isv_StarPayTest" &&
        authorize.searchParams.get("response_type") === "code" &&
        authorize.searchParams.get("response_mode") === "query" &&
        authorize.searchParams.get("scope") === "dineropublicapi:read dineropublicapi:write offline_access" &&
        authorize.searchParams.get("redirect_uri") === env.DINERO_REDIRECT_URI &&
        state?.length >= 40,
      "connect returns Visma's sign-in page with the right client, scopes, redirect and a state",
      start.json.data.url
    );
    const [request] = (await executeQuery(`SELECT * FROM accounting_connect_requests WHERE merchant_id = $1`, [merchantId])).rows;
    assert(request.provider === "dinero" && request.state_hash && !JSON.stringify(request).includes(state), "only a hash of the state is stored");

    const stolen = await other.api("GET", `${API}/callback?code=${vismaLogin([1002])}&state=${state}`);
    assert(stolen.location.endsWith("dinero=failed"), "another merchant cannot finish this connection with the same state");
    const wrongState = await api("GET", `${API}/callback?code=${vismaLogin([1001])}&state=${"x".repeat(43)}`);
    assert(wrongState.location.endsWith("dinero=failed") && (await api("GET", API)).json.data.connection === null, "a different state is refused");

    // The wrong-state attempt did not use up the request; the right one finishes it.
    const done = await api("GET", `${API}/callback?code=${vismaLogin([1001])}&state=${state}`);
    const overview = (await api("GET", API)).json.data;
    assert(done.location === `${env.CLIENT_URL}/dashboard/accounting?dinero=connected` && !done.location.includes("code"), "connecting leads back to the portal without the code in the address");
    assert(
      overview.connection?.companyName === "Bogføring ApS" && overview.connection.organizationId === 1001 && overview.connection.cvrMatches === true && overview.connection.status === "active",
      "the portal shows which Dinero company is connected",
      JSON.stringify(overview)
    );
    const reused = await api("GET", `${API}/callback?code=${vismaLogin([1001])}&state=${state}`);
    assert(reused.location.endsWith("dinero=failed"), "a state works only once");
    const [stored] = (await executeQuery(`SELECT * FROM accounting_connections WHERE merchant_id = $1`, [merchantId])).rows;
    assert(
      stored.provider === "dinero" && stored.access_token_expires_at && !/ref-|acc-|private@/.test(JSON.stringify(stored)) && !JSON.stringify(overview).includes("oken"),
      "the tokens are stored encrypted and never returned"
    );

    // One bookkeeping system at a time.
    Object.assign(env, { ECONOMIC_APP_SECRET_TOKEN: "app-secret", ECONOMIC_INSTALLATION_URL: "https://secure.e-conomic.example/install" });
    const economicStart = await api("POST", "/api/v1/accounting/e-conomic/connect");
    const economicView = (await api("GET", "/api/v1/accounting/e-conomic")).json.data;
    assert(economicStart.status === 409 && economicStart.json.message.includes("Disconnect Dinero") && economicView.otherProvider === "dinero" && economicView.connection === null, "e-conomic cannot be connected while Dinero is", JSON.stringify(economicStart.json));
    // Keep the e-conomic job away from the rest of this suite.
    Object.assign(env, { ECONOMIC_APP_SECRET_TOKEN: "", ECONOMIC_INSTALLATION_URL: "" });

    // =============================== MAPPING ===============================
    const options = (await api("GET", `${API}/options`)).json.data;
    assert(!options.accounts.some((a) => a.accountNumber === 2750) && options.accounts.length === 5, "hidden accounts are not offered", JSON.stringify(options.accounts));
    assert(options.accounts.find((a) => a.accountNumber === 55000)?.type === "deposit" && options.accounts.find((a) => a.accountNumber === 1000)?.type === "entry", "entry and deposit accounts are told apart");
    assert(options.vatCodes.map((v) => `${v.vatCode}:${v.rateBps}`).join() === "U25:2500,UEUV:0", "only sales VAT codes are offered, with their rates", JSON.stringify(options.vatCodes));

    await api("GET", "/api/v1/payment-methods"); // creates the default methods, CASH among them
    const card = `K${String(stamp).slice(-5)}`;
    await api("POST", "/api/v1/payment-methods", { code: card, description: "Kort", isDigital: true });
    const mapping = { vat: { 2500: { accountNumber: 1000, vatCode: "U25" }, 0: { accountNumber: 1010, vatCode: null } }, payments: { CASH: 55000, [card]: 55010 }, roundingAccount: 3990 };
    const wrong = await api("PUT", `${API}/mapping`, { ...mapping, vat: { 2500: { accountNumber: 55000, vatCode: "I25" } } });
    assert(wrong.status === 400 && wrong.json.errors.length === 2, "sales on a deposit account and a purchase VAT code are both refused", JSON.stringify(wrong.json));
    const saved = await api("PUT", `${API}/mapping`, { ...mapping, journalNumber: 1 });
    assert(saved.status === 200 && saved.json.data.mapping.vat["2500"].vatCode === "U25", "accounts are saved", JSON.stringify(saved.json));
    assert(!("journalNumber" in saved.json.data.mapping), "a journal sent along is not stored: Dinero has none");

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
    const send = (zId, body) => api("POST", `${API}/z-reports/${zId}/send`, body);
    const items = async () => (await api("GET", `${API}/z-reports?limit=100`)).json.data.items;

    await sale([line("Frokost", 99.8)], [{ paymentMethodCode: "CASH", amount: 200 }]); // rounded up to 100, change 100
    await sale([line("Vare", 250)], [{ paymentMethodCode: card, amount: 250 }]);
    await sale([line("Avis", 40, 0), line("Is", 60)], [{ paymentMethodCode: card, amount: 70 }, { paymentMethodCode: "CASH", amount: 30 }]);
    const z1 = await closeDay();

    let [item] = await items();
    assert(item.id === z1.id && item.problems.length === 0 && !item.problems.some((p) => p.code === "journal"), "the preview is complete without a journal", JSON.stringify(item.problems));

    const sent = await send(z1.id);
    const voucher = fake.vouchers[0];
    const booked = perAccount(voucher?.body.Lines || []);
    const row1 = await deliveryOf(z1.id);
    assert(sent.status === 200 && sent.json.data.voucherNumber === 700 && row1.external_id === voucher.guid && row1.status === "sent", "Send creates a draft voucher and keeps its number and guid", JSON.stringify(sent.json));
    assert(
      booked[55000] === 13000 && booked[55010] === 32000 && booked[1000] === -40980 && booked[1010] === -4000 && booked[3990] === -20,
      "cash (less change), card, sales incl. VAT, VAT-free sales and rounding land on the right accounts",
      JSON.stringify(booked)
    );
    assert(voucher.body.ExternalReference === row1.reference && voucher.orgId === 1001 && voucher.body.VoucherDate.length === 10, "the voucher carries StarPay's reference and the sales date, in the connected company");
    const twice = await send(z1.id);
    assert(twice.status === 409 && fake.vouchers.length === 1, "a sent Z-report cannot be sent again");
    const economicList = (await api("GET", "/api/v1/accounting/e-conomic/z-reports?limit=100")).json.data.items;
    assert(economicList.find((i) => i.id === z1.id)?.delivery === null, "a report sent to Dinero does not show as sent to e-conomic");

    // =============================== TOKENS ===============================
    await executeQuery(`UPDATE accounting_connections SET access_token_expires_at = NOW() - INTERVAL '1 minute' WHERE merchant_id = $1`, [merchantId]);
    const tokenCallsBefore = fake.tokenCalls;
    const zToken = await quickZ();
    const afterExpiry = await send(zToken.id);
    const [renewed] = (await executeQuery(`SELECT access_token_expires_at FROM accounting_connections WHERE merchant_id = $1`, [merchantId])).rows;
    assert(afterExpiry.status === 200 && fake.tokenCalls === tokenCallsBefore + 1 && renewed.access_token_expires_at > new Date(), "an expired access token is renewed with the refresh token");
    const zNoRefresh = await quickZ();
    await send(zNoRefresh.id);
    assert(fake.tokenCalls === tokenCallsBefore + 1, "a valid access token is reused, not renewed on every call");

    // Dinero stops accepting an access token that should still work; the refresh token is fine.
    fake.access.clear();
    const tokenCallsStale = fake.tokenCalls;
    const stale = await api("GET", `${API}/options`);
    const staleView = (await api("GET", API)).json.data;
    assert(
      stale.status === 200 && fake.tokenCalls === tokenCallsStale + 1 && staleView.connection.status === "active",
      "a refused access token is replaced and the request still works, without calling the connection broken",
      JSON.stringify([stale.status, fake.tokenCalls - tokenCallsStale, staleView.connection.status])
    );
    fake.access.clear();
    const zStale = await quickZ();
    const staleSend = await send(zStale.id);
    const staleRow = await deliveryOf(zStale.id);
    assert(
      staleSend.status === 200 && staleRow.status === "sent" && vouchersFor(staleRow.reference).length === 1 && staleRow.attempts === 2,
      "a send refused for an old token goes through once with a new one",
      JSON.stringify([staleSend.status, staleRow.status, staleRow.attempts])
    );

    // =============================== WHEN THINGS GO WRONG ===============================
    // Too many requests: nothing was created, so the job may try again.
    fake.mode = "busy";
    const zBusy = await quickZ();
    const busy = await send(zBusy.id);
    let row = await deliveryOf(zBusy.id);
    assert(busy.status === 424 && row.status === "retry" && vouchersFor(row.reference).length === 0, "429 is retried later", JSON.stringify([busy.status, row.status]));
    fake.mode = "ok";
    await retryDueDeliveries();
    assert((await deliveryOf(zBusy.id)).status === "retry", "the job waits before trying again");
    // Meanwhile Dinero also stopped accepting the stored access token: refused before anything was created.
    fake.access.clear();
    await executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW() WHERE id = $1`, [row.id]);
    await retryDueDeliveries();
    row = await deliveryOf(zBusy.id);
    const jobView = (await api("GET", API)).json.data;
    assert(
      row.status === "retry" && vouchersFor(row.reference).length === 0 && jobView.connection.status === "active",
      "a token refused in the job leaves the report for the next round, with the connection intact",
      JSON.stringify([row.status, jobView.connection.status])
    );
    await executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW() WHERE id = $1`, [row.id]);
    await retryDueDeliveries();
    row = await deliveryOf(zBusy.id);
    assert(row.status === "sent" && vouchersFor(row.reference).length === 1, "after the wait the job sends it, once");

    // Dinero cannot be reached at all: nothing left this server, so a retry is safe.
    const zOffline = await quickZ();
    env.DINERO_API_BASE_URL = `http://127.0.0.1:${FAKE_PORT + 4}`; // nothing listens there (port 9 would be refused by fetch itself)
    const offline = await send(zOffline.id);
    env.DINERO_API_BASE_URL = FAKE;
    row = await deliveryOf(zOffline.id);
    assert(offline.status === 424 && row.status === "retry", "no connection at all is a safe retry", JSON.stringify([offline.status, row.status]));

    // 503 while creating: maybe created, maybe not.
    fake.mode = "down";
    const zDown = await quickZ();
    const down = await send(zDown.id);
    row = await deliveryOf(zDown.id);
    assert(down.status === 424 && down.json.errors?.[0]?.code === "DINERO_UNKNOWN" && row.status === "unknown", "an error while creating makes the outcome unknown", JSON.stringify([down.status, row.status]));
    fake.mode = "ok";
    await executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW(), claimed_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [row.id]);
    const postsBefore = fake.posts;
    await retryDueDeliveries();
    assert((await deliveryOf(zDown.id)).status === "unknown" && fake.posts === postsBefore, "the job never repeats an uncertain send");
    const unconfirmed = await send(zDown.id);
    assert(unconfirmed.status === 409 && unconfirmed.json.errors?.[0]?.code === "DINERO_CHECK" && fake.posts === postsBefore, "Send again first asks for a look in Dinero");
    const confirmedSend = await send(zDown.id, { confirmUnknown: true });
    row = await deliveryOf(zDown.id);
    assert(confirmedSend.status === 200 && row.status === "sent" && vouchersFor(row.reference).length === 1, "after the person checked, it is sent once");

    // Created, but the answer got lost: the person finds it in Dinero.
    fake.mode = "lost";
    const zLost = await quickZ();
    const lost = await send(zLost.id);
    fake.mode = "ok";
    row = await deliveryOf(zLost.id);
    assert(lost.status === 424 && row.status === "unknown" && vouchersFor(row.reference).length === 1, "a lost answer is unknown, not retried", JSON.stringify([lost.status, row.status]));
    const foreignConfirm = await other.api("POST", `${API}/z-reports/${zLost.id}/confirm`);
    assert(foreignConfirm.status === 409, "another merchant cannot mark it");
    const confirm = await api("POST", `${API}/z-reports/${zLost.id}/confirm`);
    row = await deliveryOf(zLost.id);
    assert(confirm.status === 200 && row.status === "sent" && vouchersFor(row.reference).length === 1, "'It is in Dinero' marks it sent without sending again");
    assert((await api("POST", `${API}/z-reports/${zLost.id}/confirm`)).status === 409 && (await api("POST", `${API}/z-reports/${z1.id}/confirm`)).status === 409, "only an uncertain report can be marked");

    // A crash in the middle of sending.
    const zCrash = await quickZ();
    await send(zCrash.id);
    await executeQuery(`UPDATE accounting_deliveries SET status = 'sending', claimed_at = NOW() - INTERVAL '1 hour' WHERE z_report_id = $1 AND provider = 'dinero'`, [zCrash.id]);
    const postsBeforeCrash = fake.posts;
    await retryDueDeliveries();
    row = await deliveryOf(zCrash.id);
    const crashNote = (await api("GET", "/api/v1/notifications")).json.data.items.find((n) => n.type === "accounting_failed" && n.data.zReportId === zCrash.id);
    assert(row.status === "unknown" && fake.posts === postsBeforeCrash && crashNote?.data.unknown === true && crashNote.data.provider === "dinero", "an interrupted send becomes unknown, and the owner is asked to check", JSON.stringify([row.status, crashNote]));

    // An answer without a body still means it was created.
    fake.mode = "empty";
    const zEmpty = await quickZ();
    const empty = await send(zEmpty.id);
    fake.mode = "ok";
    row = await deliveryOf(zEmpty.id);
    assert(empty.status === 200 && row.status === "sent" && row.voucher_number === null && vouchersFor(row.reference).length === 1, "201 without a body counts as sent");

    // Refused, corrected, sent again.
    fake.mode = "reject";
    const zReject = await quickZ();
    const rejected = await send(zReject.id);
    row = await deliveryOf(zReject.id);
    assert(rejected.status === 422 && rejected.json.message.includes("Konto 1000 er spærret.") && row.status === "failed", "a refusal shows Dinero's reason", JSON.stringify(rejected.json));
    await executeQuery(`UPDATE accounting_deliveries SET claimed_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [row.id]);
    await retryDueDeliveries();
    assert((await deliveryOf(zReject.id)).status === "failed", "a refused report is left for the merchant to correct");
    fake.mode = "ok";
    await api("PUT", `${API}/mapping`, { ...mapping, vat: { ...mapping.vat, 2500: { accountNumber: 1010, vatCode: "U25" } } });
    const corrected = await send(zReject.id);
    row = await deliveryOf(zReject.id);
    assert(corrected.status === 200 && vouchersFor(row.reference)[0]?.body.Lines.some((l) => l.BalancingAccountNumber === 1010 && l.BalancingAccountVatCode === "U25"), "after a correction the new accounts are used");
    await api("PUT", `${API}/mapping`, mapping);

    // Access withdrawn in Dinero: the stored access token is refused, and so is the refresh token.
    fake.refresh.clear();
    fake.access.clear();
    const zRevoked = await quickZ();
    const revoked = await send(zRevoked.id);
    const revokedView = (await api("GET", API)).json.data;
    const revokedNotes = (await api("GET", "/api/v1/notifications")).json.data.items.filter((n) => n.type === "accounting_disconnected");
    const revokedRow = await deliveryOf(zRevoked.id);
    assert(
      revoked.status === 409 && revoked.json.errors?.[0]?.code === "DINERO_AUTH" && revokedView.connection.status === "revoked" && revokedNotes.length === 1 && revokedNotes[0].data.provider === "dinero",
      "withdrawn access is shown and reported",
      JSON.stringify([revoked.status, revokedView.connection.status, revokedNotes.length])
    );
    assert(revokedRow.status === "retry" && vouchersFor(revokedRow.reference).length === 0, "the refused report waits to be sent after the merchant connects again", JSON.stringify(revokedRow.status));
    await executeQuery(`UPDATE accounting_connections SET access_token_expires_at = NOW() - INTERVAL '1 minute' WHERE merchant_id = $1`, [merchantId]);
    const revokedAgain = await send(zRevoked.id);
    assert(revokedAgain.status === 409 && revokedAgain.json.errors?.[0]?.code === "DINERO_AUTH", "while the access is withdrawn, Send asks for a new connection");
    const tokenCallsRevoked = fake.tokenCalls;
    await retryDueDeliveries();
    assert(fake.tokenCalls === tokenCallsRevoked && (await api("GET", API)).json.data.connection.status === "revoked", "the job does not keep knocking on a refused Dinero connection");

    // =============================== DISCONNECT / OTHER COMPANIES ===============================
    const offNow = await api("POST", `${API}/disconnect`);
    const [gone] = (await executeQuery(`SELECT * FROM accounting_connections WHERE merchant_id = $1`, [merchantId])).rows;
    assert(offNow.json.data.connection.status === "disconnected" && gone.grant_token_encrypted === null && gone.access_token_encrypted === null && (await send(z1.id)).status === 409, "disconnecting deletes the tokens");

    // A login that opens several companies.
    const start2 = new URL((await api("POST", `${API}/connect`)).json.data.url).searchParams.get("state");
    const choose = await api("GET", `${API}/callback?code=${vismaLogin([1001, 1002, 2001])}&state=${start2}`);
    const picking = (await api("GET", API)).json.data;
    assert(choose.location.endsWith("dinero=choose") && picking.organizations?.length === 3 && picking.organizations.find((o) => o.id === 2001)?.hasPro === false && picking.connection.status === "disconnected", "several companies: the portal asks which one", JSON.stringify(picking.organizations));
    assert((await other.api("GET", API)).json.data.organizations === null, "the list is only for the person who signed in");
    const noProChoice = await api("POST", `${API}/organization`, { organizationId: 2001 });
    const unknownChoice = await api("POST", `${API}/organization`, { organizationId: 9999 });
    assert(noProChoice.status === 409 && noProChoice.json.message.includes("Pro") && unknownChoice.status === 400, "a company without Pro, or one not in the list, cannot be chosen");
    const chosen = await api("POST", `${API}/organization`, { organizationId: 1002 });
    assert(chosen.status === 200 && chosen.json.data.connection.organizationId === 1002 && chosen.json.data.mapping === null && chosen.json.data.connection.cvrMatches === false, "the chosen company is connected, without the other company's accounts, and a different CVR is pointed out", JSON.stringify(chosen.json.data));
    assert((await api("POST", `${API}/organization`, { organizationId: 1001 })).status === 409, "the choice is made once");

    // The only company has no Pro.
    await api("POST", `${API}/disconnect`);
    const start3 = new URL((await api("POST", `${API}/connect`)).json.data.url).searchParams.get("state");
    const noPro = await api("GET", `${API}/callback?code=${vismaLogin([2001])}&state=${start3}`);
    const cancelled = await api("GET", `${API}/callback?error=access_denied&state=${start3}`);
    assert(noPro.location.endsWith("dinero=nopro") && cancelled.location.endsWith("dinero=cancelled"), "no Pro, and a cancel at Visma, are told apart");

    // With Dinero disconnected, e-conomic may be connected.
    Object.assign(env, { ECONOMIC_APP_SECRET_TOKEN: "app-secret", ECONOMIC_INSTALLATION_URL: "https://secure.e-conomic.example/install" });
    assert((await api("POST", "/api/v1/accounting/e-conomic/connect")).status === 200, "after disconnecting Dinero, e-conomic can be connected");
    Object.assign(env, { ECONOMIC_APP_SECRET_TOKEN: "", ECONOMIC_INSTALLATION_URL: "" });

    const { rows: audits } = await executeQuery(`SELECT entity_type, entity_id, action, old_values, new_values FROM config_audit_logs WHERE merchant_id = $1 AND entity_type LIKE 'accounting%'`, [merchantId]);
    const kinds = new Set(audits.map((a) => `${a.entity_type}:${a.action}`));
    assert(
      ["accounting_connection:connect", "accounting_connection:disconnect", "accounting_mapping:create", "accounting_mapping:update", "accounting_delivery:send", "accounting_delivery:confirm"].every((k) => kinds.has(k)) &&
        !/ref-|acc-|C0DE/.test(JSON.stringify(audits)),
      "connecting, accounts, sending and confirming are in the activity log, without tokens",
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

  console.log(`\n=== DINERO ACCOUNTING SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
