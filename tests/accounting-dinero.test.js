/**
 * Dinero integration, against a stand-in for Visma Connect (OAuth) and the Dinero API (shapes from Dinero's OpenAPI:
 * files with their voucher links, manual vouchers with Status and Timestamp, booking, entries, accounting years).
 * The main promise under test: a Z-report is booked at most once, and when StarPay cannot tell whether Dinero got it,
 * it looks for the voucher by its Bilag file, and when that does not settle it, lets a person decide instead of guessing.
 */
import http from "node:http";
import crypto from "node:crypto";
import { env } from "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { collectConfigIssues } from "../src/config/productionCheck.js";
import { autoSendNew, retryDueDeliveries } from "../src/services/accounting/deliveries.js";
import { vatIncluded } from "../src/services/accounting/ledger.js";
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
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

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
/** The VAT codes of the fake company, and where its VAT is booked. */
const RATES = { U25: 2500, I25: 2500, UEUV: 0 };
const VAT_ACCOUNT = 14261;
const thisYear = new Date().getFullYear();
const fake = {
  mode: "ok", // creating a voucher: ok | down | busy | reject | lost | lostHidden | empty
  uploadMode: "ok", // a file: ok | lost
  bookMode: "ok", // booking: ok | lost | wrong
  closedBefore: null, // vouchers dated before this day are refused (a closed accounting year)
  closedBookingBefore: null, // drafts are made, but booking them before this day is refused
  swappedDates: false, // the file search reads uploadedAfter as "before" and uploadedBefore as "after", as the spec's texts say
  meddle: null, // the next book or delete finds the voucher changed in between: "edit" (new Timestamp) | "book" (booked by the accountant)
  years: [
    { Name: String(thisYear - 1), FromDate: `${thisYear - 1}-01-01`, ToDate: `${thisYear - 1}-12-31` },
    { Name: String(thisYear), FromDate: `${thisYear}-01-01`, ToDate: `${thisYear}-12-31` },
  ],
  posts: 0,
  uploads: 0,
  bookCalls: 0,
  tokenCalls: 0,
  vouchers: [],
  files: [],
  entries: [],
  challenge: null, // the PKCE challenge of the latest "Connect"
  logins: new Map(), // code -> { organization ids, PKCE challenge }
  refresh: new Map(), // refresh token -> organization ids
  access: new Map(), // access token -> organization ids
  orgs: {},
  seq: 0,
};
/** A person signing in at Visma, from an address with this PKCE challenge: returns the code Visma would put in the redirect. */
const vismaLogin = (orgIds, challenge = fake.challenge) => {
  const code = `C0DE${++fake.seq}${crypto.randomBytes(16).toString("hex")}`;
  fake.logins.set(code, { orgIds, challenge });
  return code;
};

const readModel = (v) => ({
  Guid: v.guid,
  VoucherNumber: v.number,
  VoucherDate: v.body.VoucherDate,
  Status: v.status,
  Timestamp: v.timestamp,
  FileGuid: v.body.FileGuid ?? null,
  ExternalReference: v.body.ExternalReference,
  Lines: [],
  TotalInclVat: 0,
  TotalExclVat: 0,
});
const closedYear = (date, before) => before && date < before;
const refusedYear = () => ({ Code: 47, Message: "Validation failed.", ValidationErrors: { VoucherDate: `Regnskabsåret ${thisYear} er lukket.` } });
/** Booking: every side of every line, with the VAT taken out (as Dinero does) onto the VAT account. */
function bookEntries(v) {
  const out = [];
  const side = (account, code, ore, text) => {
    const rate = code && code !== "none" ? RATES[code] : 0;
    const vat = rate ? vatIncluded(ore, rate) : 0;
    out.push({ AccountNumber: account, Amount: (ore - vat) / 100, Description: text, VatCode: code });
    if (vat) out.push({ AccountNumber: VAT_ACCOUNT, Amount: vat / 100, Description: text, VatCode: code });
  };
  for (const l of v.body.Lines) {
    const ore = cents(l.Amount);
    side(l.AccountNumber, l.AccountVatCode, ore, l.Description);
    side(l.BalancingAccountNumber, l.BalancingAccountVatCode, -ore, l.Description);
  }
  if (fake.bookMode === "wrong") out[0].Amount += 1; // a booking that differs from the voucher
  return out.map((e) => ({ ...e, Date: v.body.VoucherDate, VoucherNumber: v.number, VoucherGuid: v.guid, VoucherType: "Manuel", EntryGuid: crypto.randomUUID(), Type: "Normal", orgId: v.orgId }));
}
const linkFile = (v) => {
  const file = fake.files.find((f) => f.guid === v.body.FileGuid);
  if (file) file.links.push({ VoucherId: v.number, VoucherGuid: v.guid, LinkedAt: new Date().toISOString() });
};
/** Links that Dinero did not show (mode lostHidden) appear. */
const revealLinks = () => {
  for (const v of fake.vouchers.filter((x) => x.hiddenLink)) {
    v.hiddenLink = false;
    linkFile(v);
  }
};
const filesFor = (reference) => fake.files.filter((f) => f.name.startsWith(`${reference}-`));

const fakeServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://fake");
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const buffer = Buffer.concat(chunks);
  const raw = buffer.toString("utf8");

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
      const { orgIds, challenge } = fake.logins.get(form.get("code")) || {};
      fake.logins.delete(form.get("code"));
      const verifier = form.get("code_verifier") || "";
      const proven = /^[\w.~-]{43,128}$/.test(verifier) && crypto.createHash("sha256").update(verifier).digest("base64url") === challenge;
      if (!orgIds || !proven || form.get("redirect_uri") !== env.DINERO_REDIRECT_URI) return send(400, { error: "invalid_grant" });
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
      { AccountNumber: 1050, Name: "Rabatter", IsHidden: false, IsDefaultSalesAccount: false },
      { AccountNumber: 1060, Name: "Returvarer", IsHidden: false, IsDefaultSalesAccount: false },
      { AccountNumber: 2010, Name: "Vareforbrug", IsHidden: false, IsDefaultSalesAccount: false },
      { AccountNumber: 2020, Name: "Svind", IsHidden: false, IsDefaultSalesAccount: false },
      { AccountNumber: 3990, Name: "Øreafrunding", IsHidden: false, IsDefaultSalesAccount: false },
      { AccountNumber: 5500, Name: "Varelager", IsHidden: false, IsDefaultSalesAccount: false },
      { AccountNumber: VAT_ACCOUNT, Name: "Salgsmoms", IsHidden: false, IsDefaultSalesAccount: false },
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
  if (req.method === "GET" && rest === "accountingyears") return send(200, fake.years.map((y) => ({ ...y, SalarySumTaxStateEnum: "NotSalarySumTax" })));

  // The file archive. A file a voucher refers to is "Used" and names the voucher (Linked).
  if (req.method === "POST" && rest === "files") {
    fake.uploads++;
    const form = await new Response(buffer, { headers: { "content-type": req.headers["content-type"] || "" } }).formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file === "string") return send(400, "No file.");
    if (file.size > 6 * 1024 * 1024) return send(400, "The file is too large.");
    const saved = { orgId: Number(orgId), guid: `f${crypto.randomBytes(15).toString("hex")}`, name: file.name, bytes: Buffer.from(await file.arrayBuffer()), uploadedAt: new Date().toISOString(), links: [] };
    fake.files.push(saved);
    if (fake.uploadMode === "lost") return req.socket.destroy(); // saved, but the answer never arrives
    return send(200, { FileGuid: saved.guid });
  }
  if (req.method === "GET" && rest === "files") {
    const status = url.searchParams.get("fileStatus") || "All";
    const day = (name) => (url.searchParams.get(name) || "").replace(/\//g, "-");
    let [from, until] = [day("uploadedAfter"), day("uploadedBefore")];
    if (fake.swappedDates) [from, until] = [until, from];
    const page = Number(url.searchParams.get("page") || 0);
    const pageSize = Number(url.searchParams.get("pageSize") || 1000);
    return send(
      200,
      fake.files
        .filter((f) => f.orgId === Number(orgId) && (!from || f.uploadedAt.slice(0, 10) >= from) && (!until || f.uploadedAt.slice(0, 10) < until))
        .filter((f) => status === "All" || (status === "Used" ? f.links.length > 0 : f.links.length === 0))
        .slice(page * pageSize, (page + 1) * pageSize)
        .map((f) => ({ FileGuid: f.guid, Name: f.name, Extension: ".pdf", Size: f.bytes.length, UploadedAt: f.uploadedAt, Note: null, NumberOfPages: 1, Linked: f.links, UploadedBy: "StarPay" }))
    );
  }

  if (req.method === "POST" && rest === "vouchers/manuel") {
    fake.posts++;
    if (fake.mode === "down") return send(503, { Message: "Service unavailable" });
    if (fake.mode === "busy") return send(429, "API calls quota exceeded! (100 per minute)");
    if (fake.mode === "reject") return send(400, { Code: 42, Message: "Validation failed.", ValidationErrors: { "Lines[0].BalancingAccountNumber": "Konto 1000 er spærret." } });
    const body = JSON.parse(raw);
    if (closedYear(body.VoucherDate, fake.closedBefore)) return send(400, refusedYear());
    const voucher = { orgId: Number(orgId), guid: crypto.randomUUID(), number: 700 + fake.vouchers.length, body, status: "Draft", timestamp: `T${crypto.randomBytes(6).toString("hex")}` };
    fake.vouchers.push(voucher);
    // Created, but the answer never arrives; with lostHidden Dinero does not show the file's link either.
    if (fake.mode === "lostHidden") voucher.hiddenLink = true;
    else linkFile(voucher);
    if (fake.mode === "lost" || fake.mode === "lostHidden") return req.socket.destroy();
    if (fake.mode === "empty") {
      res.writeHead(201);
      return res.end();
    }
    return send(201, readModel(voucher));
  }
  const one = /^vouchers\/manuel\/([0-9a-f-]{36})(\/book)?$/.exec(rest);
  if (one) {
    const voucher = fake.vouchers.find((v) => v.guid === one[1] && v.orgId === Number(orgId) && !v.deleted);
    if (!voucher) return send(404, { Message: "Not found" });
    if (req.method === "GET" && !one[2]) return send(200, readModel(voucher));
    if (fake.meddle) {
      // Someone changes the voucher in Dinero after StarPay read it: its Timestamp is new.
      if (fake.meddle === "book") {
        voucher.status = "Booked";
        voucher.number = 900 + fake.vouchers.indexOf(voucher);
        fake.entries.push(...bookEntries(voucher));
      }
      voucher.timestamp = `T${crypto.randomBytes(6).toString("hex")}`;
      fake.meddle = null;
    }
    const body = raw ? JSON.parse(raw) : {};
    if (body.Timestamp !== voucher.timestamp) return send(400, { Code: 58, Message: "Timestamp outdated." });
    if (req.method === "POST" && one[2]) {
      fake.bookCalls++;
      if (voucher.status === "Booked") return send(400, { Message: "Bilaget er allerede bogført." });
      if (closedYear(voucher.body.VoucherDate, fake.closedBookingBefore)) return send(400, refusedYear());
      voucher.status = "Booked";
      voucher.number = 900 + fake.vouchers.indexOf(voucher);
      voucher.timestamp = `T${crypto.randomBytes(6).toString("hex")}`;
      fake.entries.push(...bookEntries(voucher));
      if (fake.bookMode === "lost") return req.socket.destroy(); // booked, but the answer never arrives
      return send(200, readModel(voucher));
    }
    if (req.method === "DELETE" && !one[2]) {
      if (voucher.status === "Booked") return send(400, { Message: "StarPay never deletes a booked voucher in this test." });
      voucher.deleted = true;
      for (const f of fake.files) f.links = f.links.filter((l) => l.VoucherGuid !== voucher.guid);
      res.writeHead(200);
      return res.end();
    }
  }
  if (req.method === "GET" && rest === "entries") {
    const from = url.searchParams.get("fromDate");
    const to = url.searchParams.get("toDate");
    return send(200, fake.entries.filter((e) => e.orgId === Number(orgId) && e.Date >= from && e.Date <= to).map(({ orgId: _o, ...e }) => e));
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
    const type = res.headers.get("content-type") || "";
    const json = type.includes("json") ? await res.json().catch(() => null) : null;
    const bytes = type.includes("pdf") ? Buffer.from(await res.arrayBuffer()) : null;
    return { status: res.status, json, bytes, sha256: res.headers.get("x-content-sha256"), location: res.headers.get("location") };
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
      ["PUT /accounting/dinero/settings", "POST /accounting/dinero/z-reports/abc/resolve-period", "POST /accounting/dinero/inventory-days/2026-12-01/send", "POST /accounting/dinero/deliveries/abc/reverse", "POST /accounting/dinero/deliveries/abc/delete-draft", "POST /accounting/dinero/deliveries/abc/confirm"].every((r) =>
        can("accountant", ...r.split(" "))
      ) &&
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
    assert(unasked.status === 303 && unasked.location.endsWith("dinero=expired") && (await api("GET", API)).json.data.connection === null, "an answer nobody asked for is ignored");
    const anonymous = await client()("GET", `${API}/callback?code=${vismaLogin([1001])}&state=${"s".repeat(43)}`);
    assert(anonymous.location.endsWith("dinero=signin"), "a signed-out visitor is sent back to sign in");

    const start = await api("POST", `${API}/connect`);
    const authorize = new URL(start.json.data.url);
    const state = authorize.searchParams.get("state");
    fake.challenge = authorize.searchParams.get("code_challenge");
    assert(
      /^[\w-]{43}$/.test(fake.challenge || "") && authorize.searchParams.get("code_challenge_method") === "S256" && fake.challenge !== crypto.createHash("sha256").update(state).digest("base64url"),
      "connect sends a PKCE challenge that the state alone does not explain"
    );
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
    assert(stolen.location.endsWith("dinero=expired"), "another merchant cannot finish this connection with the same state");
    const wrongState = await api("GET", `${API}/callback?code=${vismaLogin([1001])}&state=${"x".repeat(43)}`);
    assert(wrongState.location.endsWith("dinero=expired") && (await api("GET", API)).json.data.connection === null, "a different state is refused");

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
    assert(reused.location.endsWith("dinero=expired"), "a state works only once");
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
    assert(!options.accounts.some((a) => a.accountNumber === 2750) && options.accounts.length === 11, "hidden accounts are not offered", JSON.stringify(options.accounts));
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
    const file1 = fake.files.find((f) => f.guid === row1.external_file_id);
    assert(
      file1 && voucher.body.FileGuid === file1.guid && file1.name.startsWith(`${row1.reference}-`) && file1.bytes.subarray(0, 4).toString() === "%PDF" && file1.links[0]?.VoucherGuid === voucher.guid,
      "the Bilag goes into Dinero's file archive first, and the voucher refers to it",
      JSON.stringify([row1.external_file_id, voucher.body.FileGuid, file1?.name])
    );
    assert(row1.attachment_sha256 === sha(file1?.bytes ?? "") && row1.attached_at && row1.stage === "done" && Array.isArray(row1.lines) && row1.booked_at === null, "the Bilag's fingerprint and the voucher's lines are kept; in draft mode nothing is booked");
    const bilag1 = await api("GET", `${API}/deliveries/${row1.id}/bilag`);
    assert(bilag1.status === 200 && bilag1.bytes?.equals(file1?.bytes) && bilag1.sha256 === row1.attachment_sha256, "the Bilag can be downloaded again, exactly as Dinero has it");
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
      staleSend.status === 200 && staleRow.status === "sent" && vouchersFor(staleRow.reference).length === 1,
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
    // Nothing left this server: nothing is stored either (the accounting year is checked first), so sending again is safe.
    assert(offline.status === 424 && (!row || row.status === "retry"), "no connection at all is a safe retry", JSON.stringify([offline.status, row?.status]));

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

    // Created, but the answer got lost: the voucher is found through its Bilag file.
    fake.mode = "lost";
    const zLost = await quickZ();
    const lost = await send(zLost.id);
    fake.mode = "ok";
    row = await deliveryOf(zLost.id);
    assert(
      lost.status === 200 && row.status === "sent" && vouchersFor(row.reference).length === 1 && row.external_id === vouchersFor(row.reference)[0].guid,
      "a lost answer is settled by the Bilag file's link to the voucher, without sending again",
      JSON.stringify([lost.status, row.status, row.last_error])
    );

    // Dinero's spec describes uploadedAfter and uploadedBefore the other way round: either reading finds the file.
    fake.swappedDates = true;
    fake.mode = "lost";
    const zSwapped = await quickZ();
    const swapped = await send(zSwapped.id);
    fake.mode = "ok";
    fake.swappedDates = false;
    row = await deliveryOf(zSwapped.id);
    assert(
      swapped.status === 200 && row.status === "sent" && vouchersFor(row.reference).length === 1,
      "the Bilag file is found whichever way Dinero reads uploadedAfter and uploadedBefore",
      JSON.stringify([swapped.status, row.status, row.last_error])
    );

    // Many files in the archive: the search reads on to later pages.
    const fillerOrg = fake.files.at(-1).orgId; // the connected company
    const filler = Array.from({ length: 600 }, (_, i) => ({ orgId: fillerOrg, guid: `filler${i}`, name: `other-${i}.pdf`, bytes: Buffer.from("x"), uploadedAt: new Date().toISOString(), links: [{ VoucherId: i, VoucherGuid: crypto.randomUUID() }] }));
    fake.files.push(...filler);
    fake.mode = "lost";
    const zPaged = await quickZ();
    const paged = await send(zPaged.id);
    fake.mode = "ok";
    fake.files = fake.files.filter((f) => !f.guid.startsWith("filler"));
    row = await deliveryOf(zPaged.id);
    assert(
      paged.status === 200 && row.status === "sent" && vouchersFor(row.reference).length === 1,
      "a Bilag file on a later page of the archive is still found",
      JSON.stringify([paged.status, row.status, row.last_error])
    );

    // Lost, and Dinero does not show the file's link: unknown, and a person decides.
    fake.mode = "lostHidden";
    const zHidden = await quickZ();
    const hidden = await send(zHidden.id);
    fake.mode = "ok";
    row = await deliveryOf(zHidden.id);
    assert(hidden.status === 424 && row.status === "unknown" && vouchersFor(row.reference).length === 1 && row.next_attempt_at, "without the link it is unknown, not sent again, and the job will look again", JSON.stringify([hidden.status, row.status]));
    const foreignConfirm = await other.api("POST", `${API}/z-reports/${zHidden.id}/confirm`);
    assert(foreignConfirm.status === 409, "another merchant cannot mark it");
    const confirm = await api("POST", `${API}/z-reports/${zHidden.id}/confirm`);
    row = await deliveryOf(zHidden.id);
    assert(confirm.status === 200 && row.status === "sent" && vouchersFor(row.reference).length === 1, "'It is in Dinero' marks it sent without sending again");
    assert((await api("POST", `${API}/z-reports/${zHidden.id}/confirm`)).status === 409 && (await api("POST", `${API}/z-reports/${z1.id}/confirm`)).status === 409, "only an uncertain report can be marked");
    fake.mode = "lostHidden";
    const zHidden2 = await quickZ();
    await send(zHidden2.id);
    fake.mode = "ok";
    const hiddenRow = await deliveryOf(zHidden2.id);
    const byDelivery = await api("POST", `${API}/deliveries/${hiddenRow.id}/confirm`);
    assert(byDelivery.status === 200 && (await deliveryOf(zHidden2.id)).status === "sent", "a voucher can also be marked by its own id (days of stock, reversals)");

    // The link shows up later: the job finds the voucher by itself.
    fake.mode = "lostHidden";
    const zLater = await quickZ();
    await send(zLater.id);
    fake.mode = "ok";
    revealLinks();
    await executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW() WHERE z_report_id = $1 AND provider = 'dinero'`, [zLater.id]);
    const postsLater = fake.posts;
    await retryDueDeliveries();
    row = await deliveryOf(zLater.id);
    assert(row.status === "sent" && fake.posts === postsLater && row.external_id === vouchersFor(row.reference)[0]?.guid, "when the link shows up, the job settles it without sending again", JSON.stringify([row.status, row.last_error]));

    // Interrupted after Dinero made the voucher, before StarPay saved that: found through the file.
    const zMid = await quickZ();
    await send(zMid.id);
    await executeQuery(
      `UPDATE accounting_deliveries SET status = 'sending', stage = 'create', external_id = NULL, sent_at = NULL, claimed_at = NOW() - INTERVAL '1 hour' WHERE z_report_id = $1 AND provider = 'dinero'`,
      [zMid.id]
    );
    const postsMid = fake.posts;
    await retryDueDeliveries();
    row = await deliveryOf(zMid.id);
    assert(row.status === "sent" && fake.posts === postsMid && row.external_id === vouchersFor(row.reference)[0]?.guid, "an interrupted send whose voucher exists is finished through the file, not sent again", JSON.stringify([row.status, row.last_error]));

    // The file went up, but its answer got lost: the next round uses the file in the archive instead of a second copy.
    fake.uploadMode = "lost";
    const zUpload = await quickZ();
    const uploadLost = await send(zUpload.id);
    fake.uploadMode = "ok";
    row = await deliveryOf(zUpload.id);
    assert(uploadLost.status === 424 && row.status === "retry" && row.stage === "attach" && filesFor(row.reference).length === 1, "a file upload whose answer got lost is tried again later", JSON.stringify([uploadLost.status, row.status, row.stage]));
    await executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW() WHERE id = $1`, [row.id]);
    await retryDueDeliveries();
    row = await deliveryOf(zUpload.id);
    assert(
      row.status === "sent" && filesFor(row.reference).length === 1 && vouchersFor(row.reference)[0]?.body.FileGuid === filesFor(row.reference)[0].guid,
      "the file found in the archive is used, not uploaded twice",
      JSON.stringify([row.status, row.last_error, filesFor(row.reference).length])
    );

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
    assert(
      empty.status === 200 && row.status === "sent" && vouchersFor(row.reference).length === 1 && row.external_id === vouchersFor(row.reference)[0].guid,
      "201 without a body counts as sent, and the Bilag file names the voucher",
      JSON.stringify([empty.status, row.status, row.external_id])
    );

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

    // =============================== BOOKING ===============================
    const settings = (values) => api("PUT", `${API}/settings`, values);
    const rowsOf = async (zId) => (await executeQuery(`SELECT * FROM accounting_deliveries WHERE z_report_id = $1 AND provider = 'dinero' ORDER BY created_at`, [zId])).rows;
    const voucherOf = (r) => fake.vouchers.find((v) => v.guid === r?.external_id);
    const dayAfter = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

    const bookOn = await settings({ autoSend: false, bookingMode: "book", inventory: false });
    assert(bookOn.status === 200 && bookOn.json.data.settings.bookingMode === "book", "booking can be turned on for Dinero", JSON.stringify(bookOn.json));
    const zBook = await quickZ(250);
    const bookSend = await send(zBook.id);
    row = await deliveryOf(zBook.id);
    assert(
      bookSend.status === 200 && row.status === "sent" && voucherOf(row)?.status === "Booked" && row.booked_at && row.verified_at && row.voucher_number === voucherOf(row).number && row.verification?.ok === true,
      "in booking mode the voucher is booked, gets its number, and what Dinero booked is checked against it",
      JSON.stringify([bookSend.json, row.status, row.last_error, row.verification])
    );

    fake.bookMode = "lost";
    const zBookLost = await quickZ();
    const bookLost = await send(zBookLost.id);
    fake.bookMode = "ok";
    row = await deliveryOf(zBookLost.id);
    const bookCalls = fake.bookCalls;
    assert(bookLost.status === 424 && row.status === "retry" && row.stage === "book" && voucherOf(row)?.status === "Booked", "a booking whose answer got lost waits for the next round", JSON.stringify([bookLost.status, row.status, row.stage]));
    await executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW() WHERE id = $1`, [row.id]);
    await retryDueDeliveries();
    row = await deliveryOf(zBookLost.id);
    assert(row.status === "sent" && fake.bookCalls === bookCalls && row.verified_at, "the next round sees that it is booked and does not book it twice", JSON.stringify([row.status, row.last_error]));

    // The voucher changes in Dinero between StarPay reading it and booking it (code 58): read again, then booked.
    fake.meddle = "edit";
    const zEdited = await quickZ();
    const edited = await send(zEdited.id);
    row = await deliveryOf(zEdited.id);
    assert(
      edited.status === 200 && row.status === "sent" && voucherOf(row)?.status === "Booked" && row.verified_at && fake.meddle === null,
      "an outdated Timestamp (code 58) is read again and the voucher booked",
      JSON.stringify([edited.json, row.status, row.last_error])
    );

    fake.bookMode = "wrong";
    const zWrong = await quickZ();
    const wrongBooking = await send(zWrong.id);
    fake.bookMode = "ok";
    row = await deliveryOf(zWrong.id);
    const wrongItem = (await items()).find((i) => i.id === zWrong.id);
    assert(
      wrongBooking.status === 422 && wrongBooking.json.errors?.[0]?.code === "VERIFY_MISMATCH" && row.status === "failed" && row.stage === "verify" && wrongItem?.delivery.verification?.problems.length > 0,
      "a booking that differs from the voucher is reported, account by account",
      JSON.stringify([wrongBooking.json, row.status, wrongItem?.delivery])
    );

    // =============================== CLOSED ACCOUNTING YEARS ===============================
    // Before the company's first accounting year: refused before anything is sent, with the first open day.
    const yearsBefore = fake.years;
    fake.years = [{ Name: String(thisYear + 1), FromDate: `${thisYear + 1}-01-01`, ToDate: `${thisYear + 1}-12-31` }];
    const zEarly = await quickZ();
    const early = await send(zEarly.id);
    fake.years = yearsBefore;
    assert(
      early.status === 409 && early.json.errors?.[0]?.code === "PERIOD_CLOSED" && early.json.errors[0].suggestedDate === `${thisYear + 1}-01-01` && !(await deliveryOf(zEarly.id)),
      "a day before the company's first accounting year is refused before anything is sent",
      JSON.stringify(early.json)
    );

    // Dinero refuses the day when the voucher is made (a closed year): blocked until a person chooses a day.
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });
    fake.closedBefore = "9999-12-31";
    const zClosed = await quickZ();
    const closed = await send(zClosed.id);
    row = await deliveryOf(zClosed.id);
    assert(
      closed.status === 409 && closed.json.errors?.[0]?.code === "PERIOD_CLOSED" && row.status === "blocked" && vouchersFor(row.reference).length === 0,
      "Dinero refusing the day stops the voucher until a person chooses another day",
      JSON.stringify([closed.json, row.status, row.last_error])
    );
    const closedItem = (await items()).find((i) => i.id === zClosed.id);
    const salesDay = row.payload.VoucherDate;
    fake.closedBefore = dayAfter(salesDay);
    const closedAgain = await send(zClosed.id);
    assert(closedAgain.status === 409 && closedAgain.json.errors?.[0]?.code === "PERIOD_CLOSED" && closedItem?.delivery.blocked, "sending again without a day is refused, and the list says why", JSON.stringify(closedItem?.delivery));
    const closedFix = await api("POST", `${API}/z-reports/${zClosed.id}/resolve-period`, { entryDate: dayAfter(salesDay) });
    row = await deliveryOf(zClosed.id);
    const movedVoucher = vouchersFor(row.reference)[0];
    assert(
      closedFix.status === 200 && row.status === "sent" && movedVoucher?.body.VoucherDate === dayAfter(salesDay) && movedVoucher.body.Lines[0].Description.includes(`(salg ${salesDay})`) && movedVoucher.body.FileGuid === row.external_file_id,
      "it is booked on the open day the person chose, with the day of the sales on the voucher and a new Bilag",
      JSON.stringify([closedFix.json, row.status, movedVoucher?.body.VoucherDate])
    );
    fake.closedBefore = null;

    // The draft is made, but Dinero refuses to book it on that day: the draft goes, and it is made again on the new day.
    await settings({ autoSend: false, bookingMode: "book", inventory: false });
    fake.closedBookingBefore = "9999-12-31";
    const zLate = await quickZ();
    const late = await send(zLate.id);
    row = await deliveryOf(zLate.id);
    const lateDraft = voucherOf(row);
    assert(late.status === 409 && row.status === "blocked" && row.stage === "book" && lateDraft?.status === "Draft", "Dinero refusing to book the draft on that day stops it too", JSON.stringify([late.json, row.status, row.stage]));
    const lateDay = row.payload.VoucherDate;
    fake.closedBookingBefore = dayAfter(lateDay);
    const lateFix = await api("POST", `${API}/z-reports/${zLate.id}/resolve-period`, { entryDate: dayAfter(lateDay) });
    row = await deliveryOf(zLate.id);
    assert(
      lateFix.status === 200 && lateDraft.deleted === true && voucherOf(row)?.status === "Booked" && voucherOf(row).body.VoucherDate === dayAfter(lateDay),
      "the refused draft is deleted, and the voucher is made and booked on the chosen day",
      JSON.stringify([lateFix.json, row.status, row.last_error])
    );
    fake.closedBookingBefore = null;

    // =============================== CORRECTIONS ===============================
    // A booked voucher is reversed by a voucher of its own, then the Z-report is sent again as a correction.
    const original = await deliveryOf(zBook.id);
    const reversed = await api("POST", `${API}/deliveries/${original.id}/reverse`, { reason: "Forkert konto" });
    let bookRows = await rowsOf(zBook.id);
    const reversal = bookRows.find((r) => r.kind === "reversal");
    const rv = voucherOf(reversal);
    const ov = voucherOf(original);
    const opposite = rv && ov && Object.entries(perAccount(ov.body.Lines)).every(([account, ore]) => (perAccount(rv.body.Lines)[account] || 0) === -ore);
    assert(
      reversed.status === 200 && reversal?.status === "sent" && opposite && rv.status === "Booked" && rv.body.FileGuid && rv.body.FileGuid !== ov.body.FileGuid && reversal.reference.startsWith("SPX0-"),
      "a booked voucher is reversed by a voucher with the opposite amounts and a Bilag of its own",
      JSON.stringify([reversed.json, reversal?.status, reversal?.last_error])
    );
    assert(bookRows.find((r) => r.id === original.id).superseded_at && !ov.deleted && ov.status === "Booked", "the reversed voucher is replaced, and stays in Dinero as it was");
    const corrected2 = await send(zBook.id);
    bookRows = await rowsOf(zBook.id);
    const correction = bookRows.find((r) => r.kind === "correction");
    assert(corrected2.status === 200 && correction?.status === "sent" && correction.reference.startsWith("SPC1-") && voucherOf(correction)?.status === "Booked", "then the Z-report can be sent again, as a correction", JSON.stringify(corrected2.json));

    // A draft is not reversed: it is deleted, and the Z-report goes again.
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });
    const zDraft = await quickZ();
    await send(zDraft.id);
    const draftRow = await deliveryOf(zDraft.id);
    const notReversed = await api("POST", `${API}/deliveries/${draftRow.id}/reverse`, { reason: "Forkert konto" });
    assert(notReversed.status === 409 && notReversed.json.errors?.[0]?.code === "STILL_DRAFT", "a draft is not reversed", JSON.stringify(notReversed.json));
    const deletedDraft = await api("POST", `${API}/deliveries/${draftRow.id}/delete-draft`, { reason: "Forkert konto" });
    const draftRows = await rowsOf(zDraft.id);
    const resent = draftRows.find((r) => r.revision === 1);
    assert(
      deletedDraft.status === 200 && deletedDraft.json.data.deleted && voucherOf(draftRow).deleted && draftRows.find((r) => r.id === draftRow.id).superseded_at && resent?.status === "sent" && voucherOf(resent)?.status === "Draft",
      "deleting a draft removes it in Dinero and sends the Z-report again as a correction",
      JSON.stringify(deletedDraft.json)
    );

    // Booked by the accountant in Dinero meanwhile: not deleted, and reversed with Dinero's number.
    const zAccountant = await quickZ();
    await send(zAccountant.id);
    const accountantRow = await deliveryOf(zAccountant.id);
    Object.assign(voucherOf(accountantRow), { status: "Booked", number: 950 });
    const refusedDelete = await api("POST", `${API}/deliveries/${accountantRow.id}/delete-draft`, { reason: "Forkert konto" });
    assert(refusedDelete.status === 409 && refusedDelete.json.errors?.[0]?.code === "ALREADY_BOOKED" && !voucherOf(accountantRow).deleted, "a voucher the accountant booked meanwhile is not deleted", JSON.stringify(refusedDelete.json));
    const accountantReversed = await api("POST", `${API}/deliveries/${accountantRow.id}/reverse`, { reason: "Forkert konto" });
    const accountantNow = (await rowsOf(zAccountant.id)).find((r) => r.id === accountantRow.id);
    assert(accountantReversed.status === 200 && accountantNow.voucher_number === 950, "it is reversed instead, and keeps the number Dinero gave it when it was booked", JSON.stringify([accountantReversed.json, accountantNow.voucher_number]));

    // Booked by the accountant between StarPay reading the draft and deleting it: Dinero refuses the old Timestamp, so no
    // offsetting entry is made, and StarPay sees that it is booked now.
    const zRace = await quickZ();
    await send(zRace.id);
    const raceRow = await deliveryOf(zRace.id);
    fake.meddle = "book";
    const raceDelete = await api("POST", `${API}/deliveries/${raceRow.id}/delete-draft`, { reason: "Forkert konto" });
    assert(
      raceDelete.status === 409 && raceDelete.json.errors?.[0]?.code === "ALREADY_BOOKED" && voucherOf(raceRow)?.status === "Booked" && !voucherOf(raceRow).deleted,
      "a draft booked just before it is deleted is not deleted (no offsetting entry), and is reported as booked",
      JSON.stringify(raceDelete.json)
    );

    // A reversal whose answer got lost, with the file's link not showing yet: a person is asked, then it is found.
    const zUnsure = await quickZ();
    await send(zUnsure.id);
    const unsureRow = await deliveryOf(zUnsure.id);
    voucherOf(unsureRow).status = "Booked";
    fake.mode = "lostHidden";
    const unsureReverse = await api("POST", `${API}/deliveries/${unsureRow.id}/reverse`, { reason: "Forkert dato" });
    fake.mode = "ok";
    const unsureAgain = await api("POST", `${API}/deliveries/${unsureRow.id}/reverse`, { reason: "Forkert dato" });
    assert(
      unsureReverse.status === 424 && unsureReverse.json.errors?.[0]?.code === "DINERO_UNKNOWN" && unsureAgain.status === 409 && unsureAgain.json.errors?.[0]?.code === "DINERO_CHECK",
      "a reversal whose arrival is uncertain is not made again without a person's look",
      JSON.stringify([unsureReverse.json, unsureAgain.json])
    );
    revealLinks();
    const postsUnsure = fake.posts;
    const unsureFound = await api("POST", `${API}/deliveries/${unsureRow.id}/reverse`, { reason: "Forkert dato" });
    const unsureRows = await rowsOf(zUnsure.id);
    assert(
      unsureFound.status === 200 && fake.posts === postsUnsure && unsureRows.find((r) => r.kind === "reversal")?.status === "sent" && unsureRows.find((r) => r.id === unsureRow.id).superseded_at,
      "once the link shows, the reversal is found and finished without making it again",
      JSON.stringify([unsureFound.json, unsureRows.map((r) => [r.kind, r.status])])
    );

    // =============================== AUTOMATIC SENDING ===============================
    const zBefore = await quickZ();
    const autoOn = await settings({ autoSend: true, bookingMode: "draft", inventory: false });
    const zAuto = await quickZ();
    await autoSendNew();
    const autoRow = await deliveryOf(zAuto.id);
    assert(
      autoOn.status === 200 && autoRow?.status === "sent" && autoRow.sent_by === null && vouchersFor(autoRow.reference)[0]?.body.FileGuid && !(await deliveryOf(zBefore.id)),
      "with automatic sending a new Z-report goes to Dinero by itself, with its Bilag; older ones wait for a person",
      JSON.stringify([autoOn.status, autoRow?.status, autoRow?.last_error])
    );
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });

    // =============================== MORE ACCOUNTS AND STOCK ===============================
    const badExtended = await api("PUT", `${API}/mapping`, { ...mapping, refunds: { 2500: { accountNumber: 55010, vatCode: "U25" } }, inventory: { cogsAccount: 55000, inventoryAccount: 5500, adjustmentAccount: 2020 } });
    assert(badExtended.status === 400 && badExtended.json.errors?.length === 2, "refunds and cost of goods sold cannot go to a deposit account", JSON.stringify(badExtended.json));
    const extendedMapping = {
      ...mapping,
      discounts: { 2500: { accountNumber: 1050, vatCode: "U25" } },
      refunds: { 2500: { accountNumber: 1060, vatCode: "U25" } },
      cash: { drawerAccount: 55000, differenceAccount: 3990 },
      vatAdjustment: { outputVatAccount: VAT_ACCOUNT },
      inventory: { cogsAccount: 2010, inventoryAccount: 5500, adjustmentAccount: 2020 },
    };
    const extendedSaved = await api("PUT", `${API}/mapping`, extendedMapping);
    assert(extendedSaved.status === 200 && extendedSaved.json.data.mapping.inventory?.cogsAccount === 2010 && extendedSaved.json.data.mapping.cash?.drawerAccount === 55000, "discounts, refunds, cash, VAT rounding and stock accounts can be chosen for Dinero", JSON.stringify(extendedSaved.json));

    const tax25 = await api("POST", "/api/v1/taxes", { name: `Moms ${stamp}`, rate: "25", isDefault: false, isActive: true });
    const cat = await api("POST", "/api/v1/categories", { name: `Varer ${stamp}`, sequence: 1, isActive: true });
    const product = await api("POST", "/api/v1/products", { barcode: `8${String(stamp).slice(-10)}`, name: "Chokolade", salePrice: "25", purchasePrice: "8", categoryId: cat.json?.data?.id, taxId: tax25.json?.data?.id, isTaxInclusive: true, isActive: true });
    const productId = product.json?.data?.id;
    await api("PATCH", `/api/v1/inventory/${productId}`, { trackStock: true });
    await api("POST", `/api/v1/inventory/${productId}/movements`, { kind: "receive", quantity: 10 });
    const stockOn = await settings({ autoSend: false, bookingMode: "draft", inventory: true });
    await sale([{ productId, productName: "Chokolade", quantity: 2, unitPrice: 25 }], [{ paymentMethodCode: "CASH", amount: 50 }]);
    const zStock = await closeDay();
    const stockSend = await send(zStock.id);
    row = await deliveryOf(zStock.id);
    const stockTotals = perAccount(vouchersFor(row?.reference ?? "-")[0]?.body.Lines || []);
    assert(
      stockOn.status === 200 && stockSend.status === 200 && stockTotals[2010] === 1600 && stockTotals[5500] === -1600 && stockTotals[1000] === -5000 && stockTotals[55000] === 5000,
      "with stock bookkeeping the cost of goods sold is booked with the sales",
      JSON.stringify([stockSend.json, stockTotals])
    );

    await api("POST", `/api/v1/inventory/${productId}/movements`, { kind: "waste", quantity: 1, reason: "Knust" });
    const yesterday = new Intl.DateTimeFormat("en-CA", { timeZone: env.DEFAULT_TIMEZONE }).format(new Date(Date.now() - 86_400_000));
    const back = await pool.connect();
    try {
      await back.query("SET session_replication_role = replica");
      await back.query(`UPDATE stock_movements SET created_at = created_at - INTERVAL '1 day' WHERE product_id = $1 AND kind = 'waste'`, [productId]);
    } finally {
      await back.query("SET session_replication_role = DEFAULT");
      back.release();
    }
    await executeQuery(`UPDATE accounting_connections SET settings = jsonb_set(settings, '{inventoryFrom}', to_jsonb($2::text)) WHERE merchant_id = $1`, [merchantId, new Date(Date.now() - 2 * 86_400_000).toISOString()]);
    const days = (await api("GET", `${API}/inventory-days`)).json?.data;
    const wasteDay = days?.items.find((x) => x.date === yesterday);
    assert(days?.enabled && wasteDay?.lines.some((l) => l.accountNumber === 2020 && cents(l.amount) === 800) && wasteDay.problems.length === 0, "a day of waste is ready to book on the stock accounts", JSON.stringify(days));
    const daySent = await api("POST", `${API}/inventory-days/${yesterday}/send`);
    const [dayRow] = (await executeQuery(`SELECT * FROM accounting_deliveries WHERE merchant_id = $1 AND provider = 'dinero' AND source_type = 'inventory_day' AND source_key = $2`, [merchantId, yesterday])).rows;
    const dayVoucher = vouchersFor(dayRow?.reference ?? "-")[0];
    const dayFile = fake.files.find((f) => f.guid === dayVoucher?.body.FileGuid);
    assert(daySent.status === 200 && dayRow?.status === "sent" && dayRow.reference.startsWith("SPI-") && dayFile && perAccount(dayVoucher.body.Lines)[2020] === 800, "a day of stock adjustments is its own voucher, with a Bilag", JSON.stringify([daySent.json, dayRow?.status, dayRow?.last_error]));
    const dayBilag = await api("GET", `${API}/deliveries/${dayRow?.id}/bilag`);
    assert(dayBilag.bytes?.equals(dayFile?.bytes), "its Bilag can be downloaded again");
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });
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
    assert(!revokedRow || (revokedRow.status !== "sent" && vouchersFor(revokedRow.reference).length === 0), "nothing reaches Dinero; the report can be sent after the merchant connects again", JSON.stringify(revokedRow?.status));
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

    const newState = async () => {
      const { searchParams } = new URL((await api("POST", `${API}/connect`)).json.data.url);
      fake.challenge = searchParams.get("code_challenge");
      return searchParams.get("state");
    };

    // A login that opens several companies.
    const start2 = await newState();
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

    // Every way it can fail after the sign-in says which step it was.
    await api("POST", `${API}/disconnect`);
    const fail = async (login, before = () => {}) => {
      const state = await newState();
      before();
      return (await api("GET", `${API}/callback?${login()}&state=${state}`)).location.split("dinero=")[1];
    };
    const refusedByVisma = await fail(() => "error=invalid_scope&error_description=nope");
    const badProof = await fail(() => `code=${vismaLogin([1001], "another-challenge")}`);
    const noCompany = await fail(() => `code=${vismaLogin([])}`);
    const realBase = env.DINERO_API_BASE_URL;
    const noList = await fail(() => `code=${vismaLogin([1001])}`, () => (env.DINERO_API_BASE_URL = `${FAKE}/missing`));
    env.DINERO_API_BASE_URL = realBase;
    assert(
      [refusedByVisma, badProof, noCompany, noList].join() === "refused,token,nocompany,companies",
      "a refusal by Visma, a code that is not exchanged, a login without companies and a failed company list are told apart",
      [refusedByVisma, badProof, noCompany, noList].join()
    );

    // The only company has no Pro.
    await api("POST", `${API}/disconnect`);
    const start3 = await newState();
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
      [
        "accounting_connection:connect",
        "accounting_connection:disconnect",
        "accounting_mapping:create",
        "accounting_mapping:update",
        "accounting_settings:create",
        "accounting_settings:update",
        "accounting_delivery:send",
        "accounting_delivery:confirm",
        "accounting_delivery:reverse",
        "accounting_delivery:delete_draft",
      ].every((k) => kinds.has(k)) &&
        !/\b(?:ref|acc)-\d|C0DE/.test(JSON.stringify(audits)),
      "connecting, accounts, sending and confirming are in the activity log, without tokens",
      `${[...kinds].join()} ${JSON.stringify(audits).match(/.{30}(?:\b(?:ref|acc)-\d|C0DE).{10}/)?.[0] ?? ""}`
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
