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
import { autoSendNew, retryDueDeliveries } from "../src/services/accounting/deliveries.js";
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
const OPENAPI = "/journalsapi/v16.0.1";
const fake = {
  mode: "ok",
  cvr: "",
  vouchers: [], // drafts in journal 1
  booked: [],
  byKey: new Map(),
  bookByKey: new Set(),
  posts: 0,
  attachPosts: 0,
  bookPosts: 0,
  deletes: 0,
  entry: 1,
  agreements: { "grant-token-A": 111, "grant-token-B": 222 },
  closed: false,
  barred: new Set(), // "YYYY-MM" periods locked by the accountant
  nextYear: false, // the next accounting year has been created
};
const VAT_ACCOUNT = { U25: 7250, I25: 7260 };
const pad = (n) => String(n).padStart(2, "0");
const lastDay = (y, m) => new Date(Date.UTC(Number(y), m, 0)).getUTCDate();
const years = () => [year, ...(fake.nextYear ? [String(Number(year) + 1)] : [])];
const periodsOf = (y) =>
  Array.from({ length: 12 }, (_, i) => ({ periodNumber: i + 1, fromDate: `${y}-${pad(i + 1)}-01`, toDate: `${y}-${pad(i + 1)}-${lastDay(y, i + 1)}`, barred: fake.barred.has(`${y}-${pad(i + 1)}`) }));
const toOre = (kr) => Math.round(kr * 100);
/** e-conomic books the VAT of a line with a VAT code on the code's account. */
function bookedLines(v) {
  return v.lines.flatMap((l) => {
    const code = l.vatAccount?.vatCode;
    if (!code) return [l];
    const gross = toOre(l.amount);
    const vat = Math.sign(gross) * Math.round((Math.abs(gross) * 2500) / 12500);
    return [
      { ...l, amount: (gross - vat) / 100 },
      { account: { accountNumber: VAT_ACCOUNT[code] }, amount: vat / 100, text: l.text, date: l.date },
    ];
  });
}

const fakeServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://fake");
  const send = (status, body) => {
    if (status === 204) {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const buffer = Buffer.concat(chunks);
  const raw = buffer.toString();
  const agreement = fake.agreements[req.headers["x-agreementgranttoken"]];
  if (req.headers["x-appsecrettoken"] !== "app-secret" || !agreement) return send(401, { title: "Token does not correspond to a valid grant.", status: 401, errorCode: "GrantNotFound" });
  const collection = (items) => send(200, { collection: items, pagination: { results: items.length } });
  const filter = url.searchParams.get("filter") || "";
  const text = /^text\$like:(.+)$/.exec(filter)?.[1];
  const number = Number(/voucherNumber\$eq:(\d+)/.exec(filter)?.[1] ?? NaN);
  const matches = (l, v) => (text ? l.text.includes(text) : v.number === number);
  const draftOf = (y, n) => fake.vouchers.find((v) => v.year === y && v.number === n);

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
      { accountNumber: 2010, name: "Vareforbrug", accountType: "profitAndLoss", blockDirectEntries: false },
      { accountNumber: 2020, name: "Lagerregulering", accountType: "profitAndLoss", blockDirectEntries: false },
      { accountNumber: 3990, name: "Øreafrunding", accountType: "profitAndLoss", blockDirectEntries: false },
      { accountNumber: 5500, name: "Varelager", accountType: "status", blockDirectEntries: false },
      { accountNumber: 5810, name: "Kasse", accountType: "status", blockDirectEntries: false },
      { accountNumber: 5820, name: "Kort", accountType: "status", blockDirectEntries: false },
      { accountNumber: 5830, name: "Bank", accountType: "status", blockDirectEntries: false },
      { accountNumber: 5600, name: "Debitorer", accountType: "status", blockDirectEntries: true },
      { accountNumber: 7250, name: "Salgsmoms", accountType: "status", blockDirectEntries: false },
    ]);
  if (url.pathname === "/vat-accounts")
    return collection([
      { vatCode: "U25", name: "Salg", ratePercentage: 25, vatType: { vatTypeNumber: 1 }, account: { accountNumber: VAT_ACCOUNT.U25 } },
      { vatCode: "I25", name: "Køb", ratePercentage: 25, vatType: { vatTypeNumber: 2 }, account: { accountNumber: VAT_ACCOUNT.I25 } },
    ]);
  if (url.pathname === "/accounting-years")
    return collection(
      years().map((y) => ({
        year: y,
        fromDate: `${y}-01-01`,
        toDate: `${y}-12-31`,
        ...(fake.closed && y === year ? { closed: true } : {}),
        self: `https://restapi.e-conomic.com/accounting-years/${y}`,
        entries: `https://restapi.e-conomic.com/accounting-years/${y}/entries`,
      }))
    );
  const inYear = /^\/accounting-years\/(\d{4})\/(entries|periods)$/.exec(url.pathname);
  if (inYear && inYear[2] === "periods") return collection(periodsOf(inYear[1]));
  if (inYear) return collection(fake.booked.filter((v) => v.year === inYear[1]).flatMap((v) => v.lines.filter((l) => matches(l, v)).map((l) => ({ entryType: "financeVoucher", ...l, voucherNumber: v.number }))));
  if (url.pathname === "/journals/1/entries") {
    if (fake.mode === "down") return send(503, {});
    return collection(fake.vouchers.flatMap((v) => v.lines.filter((l) => l.text.includes(text)).map((l) => ({ ...l, voucher: { voucherNumber: v.number } }))));
  }
  if (req.method === "POST" && url.pathname === "/journals/1/vouchers") {
    fake.posts++;
    if (fake.mode === "down") return send(503, {});
    if (fake.mode === "reject") return send(400, { message: "Validation error.", httpStatusCode: 400, errors: { entries: { items: [{ account: { errors: [{ errorMessage: "Account '1010' is barred." }] } }] } } });
    const key = req.headers["idempotency-key"];
    let voucher = fake.byKey.get(key);
    if (!voucher) {
      const body = JSON.parse(raw);
      const lines = body.entries.financeVouchers;
      voucher = { number: 500 + fake.vouchers.length + fake.booked.length, year: body.accountingYear.year, body, lines, entries: lines.map(() => fake.entry++), attachment: null };
      fake.vouchers.push(voucher);
      if (key) fake.byKey.set(key, voucher);
    }
    if (fake.mode === "slow") await new Promise((r) => setTimeout(r, 400));
    // The voucher was created, but the answer never arrives.
    if (fake.mode === "lost") return req.socket.destroy();
    return send(201, [{ voucherNumber: voucher.number, self: `https://restapi.e-conomic.com/journals/1/vouchers/${voucher.year}-${voucher.number}` }]);
  }
  // The Bilag: only on drafts, one file per voucher.
  const attachment = /^\/journals\/1\/vouchers\/(\d{4})-(\d+)\/attachment(\/file)?$/.exec(url.pathname);
  if (attachment) {
    const v = draftOf(attachment[1], Number(attachment[2]));
    if (!v) return send(404, { message: "Voucher not found among the drafts.", httpStatusCode: 404 });
    if (req.method === "GET" && !attachment[3]) return send(200, { pages: v.attachment ? 1 : 0 });
    if (req.method === "POST" && attachment[3] && fake.mode === "noAttach") return send(503, {});
    if (req.method === "POST" && attachment[3]) {
      fake.attachPosts++;
      if (v.attachment) return send(400, { message: "The voucher already has an attachment.", httpStatusCode: 400 });
      const form = await new Response(buffer, { headers: { "content-type": req.headers["content-type"] } }).formData();
      const [[field, file]] = [...form.entries()];
      const pdf = Buffer.from(await file.arrayBuffer());
      v.attachment = { field, filename: file.name, type: file.type, pdf, sha256: crypto.createHash("sha256").update(pdf).digest("hex") };
      if (fake.mode === "lostAttach") return req.socket.destroy();
      return send(201, { pages: 1 });
    }
  }
  // Journals OpenAPI: draft entries, booking and deleting them.
  if (url.pathname === `${OPENAPI}/draft-entries` && req.method === "GET") {
    return send(200, fake.vouchers.filter((v) => v.number === number).flatMap((v) => v.lines.map((l, i) => ({ entryNumber: v.entries[i], journalNumber: 1, voucherNumber: v.number, date: l.date, accountNumber: l.account.accountNumber, amount: l.amount, text: l.text }))));
  }
  const deleting = new RegExp(`^${OPENAPI}/draft-entries/(\\d+)$`).exec(url.pathname);
  if (deleting && req.method === "DELETE") {
    const entryNumber = Number(deleting[1]);
    const v = fake.vouchers.find((x) => x.entries.includes(entryNumber));
    if (!v) return send(404, { message: "Not found" });
    fake.deletes++;
    const i = v.entries.indexOf(entryNumber);
    v.entries.splice(i, 1);
    v.lines.splice(i, 1);
    if (!v.entries.length) fake.vouchers.splice(fake.vouchers.indexOf(v), 1);
    return send(204);
  }
  if (url.pathname === `${OPENAPI}/journals/1/bookdraftentries` && req.method === "POST") {
    fake.bookPosts++;
    if (fake.mode === "noRole") return send(403, { message: "Forbidden" });
    const key = req.headers["idempotency-key"];
    if (!fake.bookByKey.has(key)) {
      const { entryNumbers } = JSON.parse(raw);
      for (const v of fake.vouchers.filter((x) => x.entries.some((e) => entryNumbers.includes(e)))) {
        fake.vouchers.splice(fake.vouchers.indexOf(v), 1);
        const lines = bookedLines(v);
        // Something else ends up in the books than was sent.
        if (fake.mode === "bookWrong") lines[0] = { ...lines[0], amount: lines[0].amount + 1, account: { accountNumber: 3990 } };
        fake.booked.push({ ...v, lines });
      }
      fake.bookByKey.add(key);
    }
    if (fake.mode === "lostBook") return req.socket.destroy();
    return send(204);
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
    const isJson = (res.headers.get("content-type") || "").includes("json");
    const json = isJson ? await res.json().catch(() => null) : null;
    const bytes = isJson ? null : Buffer.from(await res.arrayBuffer());
    return { status: res.status, json, location: res.headers.get("location"), headers: res.headers, bytes };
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
  assert(
    ["PUT /accounting/e-conomic/settings", "POST /accounting/e-conomic/z-reports/abc/resolve-period", "POST /accounting/e-conomic/inventory-days/2026-12-01/send", "POST /accounting/e-conomic/deliveries/abc/reverse", "POST /accounting/e-conomic/deliveries/abc/delete-draft"].every((r) => {
      const [method, path] = r.split(" ");
      return can("accountant", method, path) && !can("supervisor", method, path) && !can("manager", method, path);
    }),
    "the accountant also handles settings, closed periods, stock days and corrections"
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

    Object.assign(env, { ECONOMIC_APP_SECRET_TOKEN: "app-secret", ECONOMIC_INSTALLATION_URL: "https://secure.e-conomic.example/install", ECONOMIC_API_BASE_URL: `http://localhost:${FAKE_PORT}`, ECONOMIC_OPENAPI_BASE_URL: `http://localhost:${FAKE_PORT}${OPENAPI}` });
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
    assert(!options.accounts.some((a) => [1000, 5600].includes(a.accountNumber)) && options.accounts.length === 10, "headings and blocked accounts are not offered");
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

    const row1 = await deliveryOf(z1.id);
    assert(
      voucher.attachment?.field === "" && voucher.attachment.type === "application/pdf" && voucher.attachment.sha256 === row1.attachment_sha256 && row1.attached_at && row1.stage === "done" && row1.booking_mode === "draft" && !row1.booked_at,
      "the Bilag is attached to the draft voucher, and by default the accountant books it",
      JSON.stringify({ field: voucher.attachment?.field, stage: row1.stage, mode: row1.booking_mode })
    );
    const bilag1 = await api("GET", `${API}/deliveries/${row1.id}/bilag`);
    const zBilag1 = await api("GET", `${API}/z-reports/${z1.id}/bilag`);
    assert(
      bilag1.status === 200 && bilag1.headers.get("content-type").includes("application/pdf") && bilag1.bytes.equals(voucher.attachment.pdf) && zBilag1.bytes?.equals(voucher.attachment.pdf),
      "the Bilag can be downloaded again, byte for byte the file in e-conomic"
    );
    assert((await other.api("GET", `${API}/deliveries/${row1.id}/bilag`)).status === 404, "another merchant cannot download it");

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
    const preview = await api("GET", `${API}/z-reports/${zLate.id}/bilag`);
    assert(preview.status === 200 && preview.bytes.subarray(0, 5).toString() === "%PDF-" && preview.headers.get("content-disposition").includes("preview"), "before sending, the Bilag can be previewed");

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

    // =============================== STEPS: BILAG, BOOKING, CHECK ===============================
    const due = (zId) => executeQuery(`UPDATE accounting_deliveries SET next_attempt_at = NOW() WHERE z_report_id = $1 AND status = 'retry'`, [zId]);
    const rowsOf = async (zId) => (await executeQuery(`SELECT *, entry_date::text AS entry_day, original_date::text AS original_day FROM accounting_deliveries WHERE z_report_id = $1 ORDER BY created_at`, [zId])).rows;
    const settings = (body) => api("PUT", `${API}/settings`, body);
    const notifications = async () => (await api("GET", "/api/v1/notifications")).json.data.items;

    // The Bilag arrived, but the answer got lost: it is not attached twice.
    fake.mode = "lostAttach";
    const zAttach = await quickZ();
    const lostAttach = await send(zAttach.id);
    const midAttach = await deliveryOf(zAttach.id);
    const attachPosts = fake.attachPosts;
    fake.mode = "ok";
    await due(zAttach.id);
    await retryDueDeliveries();
    row = await deliveryOf(zAttach.id);
    assert(
      lostAttach.status === 424 && midAttach.stage === "attach" && midAttach.status === "retry" && row.status === "sent" && fake.attachPosts === attachPosts && vouchersFor(row.reference).length === 1 && vouchersFor(row.reference)[0].attachment,
      "a Bilag whose answer got lost is not attached twice",
      JSON.stringify([lostAttach.status, midAttach.stage, midAttach.status, row.status, fake.attachPosts - attachPosts])
    );

    // StarPay books, then checks what e-conomic booked.
    const booking = await settings({ autoSend: false, bookingMode: "book", inventory: false });
    assert(booking.status === 200 && booking.json.data.settings.bookingMode === "book" && booking.json.data.settings.autoSend === false, "the merchant can let StarPay book the vouchers", JSON.stringify(booking.json));
    const zBook = await quickZ(250);
    const bookedNow = await send(zBook.id);
    const [rowBook] = await rowsOf(zBook.id);
    const inBooks = fake.booked.find((v) => v.number === rowBook.voucher_number);
    assert(
      bookedNow.status === 200 && bookedNow.json.data.bookedAt && rowBook.status === "sent" && rowBook.booked_at && rowBook.verified_at && rowBook.verification?.ok === true && inBooks && !fake.vouchers.some((v) => v.number === rowBook.voucher_number),
      "in booking mode the voucher is booked and the booking is checked",
      JSON.stringify([bookedNow.json, rowBook.verification])
    );
    assert(inBooks.attachment && inBooks.lines.some((l) => l.account.accountNumber === 7250 && toOre(l.amount) === -5000), "the Bilag was attached before booking, and e-conomic moved the VAT to its VAT account", JSON.stringify(inBooks.lines));

    // Booked, but the answer got lost: the next attempt finds the booking and only checks it.
    fake.mode = "lostBook";
    const zLostBook = await quickZ();
    const lostBook = await send(zLostBook.id);
    const midBook = await deliveryOf(zLostBook.id);
    const bookPosts = fake.bookPosts;
    fake.mode = "ok";
    await due(zLostBook.id);
    await retryDueDeliveries();
    row = await deliveryOf(zLostBook.id);
    assert(
      lostBook.status === 424 && midBook.stage === "book" && midBook.status === "retry" && row.status === "sent" && row.verified_at && fake.bookPosts === bookPosts && vouchersFor(row.reference).length === 1,
      "a booking whose answer got lost is checked, not booked again",
      JSON.stringify([lostBook.status, midBook.stage, midBook.status, row.status, fake.bookPosts - bookPosts])
    );

    // Something else was booked than was sent.
    fake.mode = "bookWrong";
    const zWrong = await quickZ();
    const wrongBooking = await send(zWrong.id);
    fake.mode = "ok";
    row = await deliveryOf(zWrong.id);
    assert(
      wrongBooking.status === 422 && wrongBooking.json.errors?.[0]?.code === "VERIFY_MISMATCH" && row.status === "failed" && row.stage === "verify" && row.verification?.ok === false,
      "a booking that differs from the voucher is reported",
      JSON.stringify(wrongBooking.json)
    );
    fake.mode = "noRole";
    const zNoRole = await quickZ();
    const noRole = await send(zNoRole.id);
    fake.mode = "ok";
    assert(noRole.status === 422 && noRole.json.message.includes("Bookkeeping role") && (await deliveryOf(zNoRole.id)).stage === "book", "without the Bookkeeping role the merchant is told what to change in e-conomic", JSON.stringify(noRole.json));

    // =============================== CORRECTIONS ===============================
    // Booked: reversed by a new voucher, then sent again as a correction.
    const reversed = await api("POST", `${API}/deliveries/${rowBook.id}/reverse`, { reason: "Forkert konto for kort" });
    let [original, reversal] = await rowsOf(zBook.id);
    const reversalVoucher = fake.booked.find((v) => v.number === reversal?.voucher_number);
    assert(
      reversed.status === 200 && reversal?.kind === "reversal" && reversal.reverses_delivery_id === rowBook.id && reversal.status === "sent" && reversal.verified_at && original.superseded_at && reversalVoucher?.attachment,
      "a booked voucher is reversed by a new, booked voucher with its own Bilag",
      JSON.stringify(reversed.json)
    );
    const net = {};
    for (const v of fake.booked.filter((x) => [rowBook.voucher_number, reversal.voucher_number].includes(x.number))) {
      for (const l of v.lines) net[l.account.accountNumber] = (net[l.account.accountNumber] || 0) + toOre(l.amount);
    }
    assert(
      Object.values(net).length >= 3 && Object.values(net).every((n) => n === 0) && reversalVoucher.lines.every((l) => l.text.includes("Tilbageført")) && reversal.entry_day === original.entry_day,
      "the reversal cancels every account, VAT included, on the original date",
      JSON.stringify(net)
    );
    const correctionSend = await send(zBook.id);
    const correction = (await rowsOf(zBook.id)).find((r) => r.kind === "correction");
    assert(correctionSend.status === 200 && correction?.revision === 1 && correction.reference.startsWith("SPC1-") && vouchersFor(correction.reference).length === 1, "then the Z-report can be sent again as a correction", JSON.stringify(correctionSend.json));
    const listedBook = (await items()).find((i) => i.id === zBook.id);
    assert(listedBook.delivery.kind === "correction" && listedBook.history.length === 2 && listedBook.history.some((h) => h.kind === "reversal"), "the list shows the voucher in force and what it replaced", JSON.stringify(listedBook.history));
    assert((await api("POST", `${API}/deliveries/${rowBook.id}/reverse`, { reason: "Igen" })).status === 409, "a voucher is reversed only once");
    const noDelete = await api("POST", `${API}/deliveries/${correction.id}/delete-draft`, { reason: "Forkert" });
    assert(noDelete.status === 409 && noDelete.json.errors?.[0]?.code === "ALREADY_BOOKED", "a booked voucher cannot be deleted, only reversed", JSON.stringify(noDelete.json));

    // A draft: deleted in e-conomic and sent again.
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });
    const zDraft = await quickZ();
    await send(zDraft.id);
    const [rowDraft] = await rowsOf(zDraft.id);
    const notReversible = await api("POST", `${API}/deliveries/${rowDraft.id}/reverse`, { reason: "Forkert" });
    assert(notReversible.status === 409 && notReversible.json.errors?.[0]?.code === "STILL_DRAFT", "a draft is not reversed but deleted", JSON.stringify(notReversible.json));
    const deletes = fake.deletes;
    const redo = await api("POST", `${API}/deliveries/${rowDraft.id}/delete-draft`, { reason: "Forkert konto" });
    const correctedDraft = (await rowsOf(zDraft.id)).find((r) => r.kind === "correction");
    assert(
      redo.status === 200 && redo.json.data.deleted && redo.json.data.resent?.status === "sent" && vouchersFor(rowDraft.reference).length === 0 && fake.deletes - deletes === rowDraft.payload.entries.financeVouchers.length && correctedDraft?.status === "sent",
      "a draft is deleted in e-conomic and the Z-report sent again",
      JSON.stringify(redo.json)
    );
    const { rows: corrections } = await executeQuery(`SELECT entity_type, action FROM config_audit_logs WHERE merchant_id = $1 AND action IN ('reverse','delete_draft')`, [merchantId]);
    assert(corrections.some((a) => a.action === "reverse") && corrections.some((a) => a.action === "delete_draft"), "corrections are in the activity log");

    // =============================== WHAT THE ACCOUNTANT DOES IN E-CONOMIC ===============================
    const correct = (id, action) => api("POST", `${API}/deliveries/${id}/${action}`, { reason: "Forkert konto" });
    const draftNumbered = (n) => fake.vouchers.find((v) => v.number === n);
    const bookByHand = (v) => {
      fake.vouchers.splice(fake.vouchers.indexOf(v), 1);
      fake.booked.push({ ...v, lines: bookedLines(v) });
    };
    // A customer invoice has the same number: e-conomic numbers invoices and journal vouchers apart (seen in its demo agreement).
    const invoiceNumbered = (n) =>
      fake.booked.push({ number: n, year, lines: [[1010, -70], [7250, -17.5], [5600, 87.5]].map(([accountNumber, amount]) => ({ account: { accountNumber }, amount, text: "Faktura", date: `${year}-01-02`, entryType: "customerInvoice" })) });

    await settings({ autoSend: false, bookingMode: "book", inventory: false });
    const zShared = await quickZ();
    invoiceNumbered(500 + fake.vouchers.length + fake.booked.length + 1);
    const shared = await send(zShared.id);
    row = await deliveryOf(zShared.id);
    assert(fake.booked.filter((v) => v.number === row.voucher_number).length === 2 && shared.status === 200 && row.verified_at, "an invoice with the same number does not disturb the check of the booking", JSON.stringify([shared.json?.message, row.voucher_number]));

    await settings({ autoSend: false, bookingMode: "draft", inventory: false });
    const zGone = await quickZ();
    await send(zGone.id);
    row = await deliveryOf(zGone.id);
    invoiceNumbered(row.voucher_number);
    fake.vouchers.splice(fake.vouchers.indexOf(draftNumbered(row.voucher_number)), 1);
    const gonePosts = fake.posts;
    const goneRedo = await correct(row.id, "delete-draft");
    assert(goneRedo.status === 200 && goneRedo.json.data.resent?.status === "sent" && fake.posts === gonePosts + 1, "a draft the accountant deleted is sent again, although an invoice has its number", JSON.stringify(goneRedo.json));

    const zMoved = await quickZ();
    await send(zMoved.id);
    row = await deliveryOf(zMoved.id);
    let moved = draftNumbered(row.voucher_number);
    moved.number = 9001;
    bookByHand(moved);
    const movedPosts = fake.posts;
    const movedDelete = await correct(row.id, "delete-draft");
    assert(movedDelete.status === 409 && movedDelete.json.errors?.[0]?.code === "ALREADY_BOOKED" && fake.posts === movedPosts, "a voucher booked under another number is not taken for deleted and booked twice", JSON.stringify(movedDelete.json));
    const movedReverse = await correct(row.id, "reverse");
    assert(movedReverse.status === 200 && (await rowsOf(zMoved.id))[0].voucher_number === 9001, "it can be reversed, and the portal shows its new number", JSON.stringify(movedReverse.json));

    const zRenamed = await quickZ();
    await send(zRenamed.id);
    row = await deliveryOf(zRenamed.id);
    for (const l of draftNumbered(row.voucher_number).lines) l.text = "Kassesalg";
    const renamedPosts = fake.posts;
    const renamed = await correct(row.id, "delete-draft");
    assert(renamed.status === 200 && fake.posts === renamedPosts + 1 && !fake.vouchers.some((v) => v.lines[0].text === "Kassesalg"), "a draft whose texts were changed is still known by its payments, and deleted", JSON.stringify(renamed.json));

    const zEdited = await quickZ();
    await send(zEdited.id);
    row = await deliveryOf(zEdited.id);
    const edited = draftNumbered(row.voucher_number);
    edited.lines = edited.lines.map((l) => ({ ...l, text: "Rettet", amount: l.amount * 2 }));
    const editedPosts = fake.posts;
    const editedRedo = await correct(row.id, "delete-draft");
    assert(editedRedo.status === 422 && editedRedo.json.errors?.[0]?.code === "VOUCHER_CHANGED" && fake.posts === editedPosts && fake.vouchers.includes(edited), "a voucher rewritten in e-conomic is left alone, and not sent a second time", JSON.stringify(editedRedo.json));

    // Booked by the accountant between "create" and "attach": finished, with the Bilag to attach by hand.
    fake.mode = "noAttach";
    const zEarly = await quickZ();
    await send(zEarly.id);
    row = await deliveryOf(zEarly.id);
    fake.mode = "ok";
    bookByHand(draftNumbered(row.voucher_number));
    await due(zEarly.id);
    await retryDueDeliveries();
    row = await deliveryOf(zEarly.id);
    const earlyItem = (await items()).find((i) => i.id === zEarly.id).delivery;
    assert(row.status === "sent" && row.booked_at && earlyItem.bilagMissing === true, "booked before the Bilag arrived: finished, and the portal asks for the Bilag by hand", JSON.stringify([row.status, row.stage, row.last_error]));

    // Refused while booking, then the draft was deleted in e-conomic: the portal offers a way on.
    await settings({ autoSend: false, bookingMode: "book", inventory: false });
    fake.mode = "noRole";
    const zStuck = await quickZ();
    await send(zStuck.id);
    fake.mode = "ok";
    row = await deliveryOf(zStuck.id);
    fake.vouchers.splice(fake.vouchers.indexOf(draftNumbered(row.voucher_number)), 1);
    const stuckAgain = await send(zStuck.id);
    const stuck = (await items()).find((i) => i.id === zStuck.id).delivery;
    const stuckRedo = await correct(row.id, "delete-draft");
    assert(stuckAgain.status === 422 && stuck.status === "failed" && stuck.correctable === true && stuckRedo.json.data?.resent?.status === "sent", "a voucher that failed after it was created can be corrected", JSON.stringify([stuckAgain.status, stuck.correctable, stuckRedo.json]));
    assert((await items()).find((i) => i.id === zWrong.id).delivery.correctable === false, "a booking that differs is left to the accountant");

    // A refused reversal is built again: e-conomic repeats a refusal for the same key, and the period may be closed by now.
    const zRev = await quickZ();
    await send(zRev.id);
    row = await deliveryOf(zRev.id);
    fake.mode = "reject";
    const revRefused = await correct(row.id, "reverse");
    fake.mode = "ok";
    const refusedKey = (await rowsOf(zRev.id))[1].idempotency_key;
    fake.barred.add(today.slice(0, 7));
    fake.nextYear = true;
    const revAgain = await correct(row.id, "reverse");
    fake.barred.clear();
    fake.nextYear = false;
    const revRow = (await rowsOf(zRev.id))[1];
    assert(revRefused.status === 422 && revAgain.status === 200 && revRow.idempotency_key !== refusedKey && revRow.entry_day > today && revRow.original_day === today, "a refused reversal is built again with a new key, on a day that is open now", JSON.stringify([revAgain.json, revRow.entry_day, revRow.original_day]));
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });

    // =============================== CLOSED PERIODS ===============================
    fake.nextYear = true;
    fake.barred.add(today.slice(0, 7));
    const zBarred = await quickZ();
    const barred = await send(zBarred.id);
    const suggested = barred.json?.errors?.[0]?.suggestedDate;
    assert(
      barred.status === 409 && barred.json.errors[0].code === "PERIOD_CLOSED" && barred.json.errors[0].reason === "period_barred" && suggested > today && !(await deliveryOf(zBarred.id)),
      "a locked period is refused before anything is sent, with the first open day",
      JSON.stringify(barred.json)
    );
    const tooEarly = await api("POST", `${API}/z-reports/${zBarred.id}/resolve-period`, { entryDate: `${Number(year) - 1}-12-31` });
    assert(tooEarly.status === 400, "it cannot be booked before the day of the sales", JSON.stringify(tooEarly.json));
    const resolved = await api("POST", `${API}/z-reports/${zBarred.id}/resolve-period`, { entryDate: suggested });
    [row] = await rowsOf(zBarred.id);
    const movedVoucher = vouchersFor(row.reference)[0];
    assert(
      resolved.status === 200 && row.entry_day === suggested && row.original_day === today && movedVoucher.lines.every((l) => l.date === suggested) && movedVoucher.lines[0].text.includes(`salg ${today}`) && movedVoucher.year === suggested.slice(0, 4),
      "it is booked on the chosen open day, with the day of the sales in the text",
      JSON.stringify([resolved.json, row.entry_day, row.original_day, movedVoucher?.lines[0]])
    );

    // =============================== AUTOMATIC SENDING ===============================
    fake.barred.clear();
    const zBefore = await quickZ(); // made before automatic sending was turned on
    const auto = await settings({ autoSend: true, bookingMode: "draft", inventory: false });
    const zAuto = await quickZ();
    await Promise.all([autoSendNew(), autoSendNew()]);
    row = await deliveryOf(zAuto.id);
    assert(
      auto.json.data.settings.autoSend && auto.json.data.settings.autoSendFrom && row?.status === "sent" && row.sent_by === null && vouchersFor(row.reference).length === 1 && !(await deliveryOf(zBefore.id)),
      "new Z-reports are sent by themselves, once, from the moment it is turned on",
      JSON.stringify([row?.status, row?.sent_by])
    );
    const autoLog = await executeQuery(`SELECT actor_user_id, new_values FROM config_audit_logs WHERE entity_type = 'accounting_delivery' AND entity_id = $1`, [zAuto.id]);
    assert(autoLog.rows.length === 1 && autoLog.rows[0].actor_user_id === merchantId && JSON.parse(autoLog.rows[0].new_values).automatic === true, "an automatic send is in the activity log as automatic", JSON.stringify(autoLog.rows));

    // A locked period stops it and asks for an open day.
    fake.barred.add(today.slice(0, 7));
    const zAutoBarred = await quickZ();
    await autoSendNew();
    row = await deliveryOf(zAutoBarred.id);
    const blockedItem = (await items()).find((i) => i.id === zAutoBarred.id);
    assert(
      row?.status === "blocked" && blockedItem.delivery?.blocked?.suggestedDate === suggested && (await notifications()).some((n) => n.type === "accounting_failed" && n.data.blocked && n.data.zReportId === zAutoBarred.id),
      "in a locked period automatic sending stops and asks for an open day",
      JSON.stringify(blockedItem?.delivery)
    );
    await autoSendNew();
    const stillBlocked = await deliveryOf(zAutoBarred.id);
    const blockedSend = await send(zAutoBarred.id);
    assert(stillBlocked.status === "blocked" && stillBlocked.attempts === row.attempts && blockedSend.status === 409 && blockedSend.json.errors?.[0]?.code === "PERIOD_CLOSED", "it is not tried again by itself, and Send asks for a day");
    const autoResolved = await api("POST", `${API}/z-reports/${zAutoBarred.id}/resolve-period`, { entryDate: suggested });
    assert(autoResolved.status === 200 && (await deliveryOf(zAutoBarred.id)).status === "sent", "after choosing a day it is sent", JSON.stringify(autoResolved.json));
    fake.barred.clear();

    // Something without an account waits until the accounts are chosen.
    const mobile = `M${String(stamp).slice(-5)}`;
    await api("POST", "/api/v1/payment-methods", { code: mobile, description: "MobilePay", isDigital: true });
    await sale([line("Kage", 40)], [{ paymentMethodCode: mobile, amount: 40 }]);
    const zUnmapped = await closeDay();
    await autoSendNew();
    row = await deliveryOf(zUnmapped.id);
    assert(
      row?.status === "failed" && row.payload.problems?.some((p) => p.code === "payment") && (await notifications()).some((n) => n.data?.needsAccounts && n.data.zReportId === zUnmapped.id),
      "a Z-report with something unmapped waits, and the owner is told what to do",
      JSON.stringify(row)
    );
    await autoSendNew();
    assert((await deliveryOf(zUnmapped.id)).attempts === row.attempts, "it is not tried again until the accounts change");
    await api("PUT", `${API}/mapping`, { ...mapping, payments: { ...mapping.payments, [mobile]: 5820 } });
    await autoSendNew();
    row = await deliveryOf(zUnmapped.id);
    assert(row.status === "sent" && vouchersFor(row.reference).length === 1, "when the accounts are chosen it is sent by itself", JSON.stringify([row.status, row.last_error]));
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });

    // =============================== A CHOSEN START DAY, AND THE TABS ===============================
    const ago = (days) => new Intl.DateTimeFormat("en-CA", { timeZone: env.DEFAULT_TIMEZONE }).format(new Date(Date.now() - days * 86_400_000));
    const setZDay = async (id, days) => {
      const c = await pool.connect();
      try {
        await c.query("SET session_replication_role = replica");
        await c.query("UPDATE z_reports SET created_at = NOW() - make_interval(days => $2) WHERE id = $1", [id, days]);
      } finally {
        await c.query("SET session_replication_role = DEFAULT");
        c.release();
      }
    };
    const zOlder = await quickZ();
    const zChosen = await quickZ();
    const zEmpty = await closeDay();
    const zElsewhere = await quickZ(); // sent to the books the merchant used before
    await executeQuery(
      `INSERT INTO accounting_deliveries (merchant_id, z_report_id, provider, agreement_number, status, stage, reference, payload, idempotency_key)
       VALUES ($1, $2, 'dinero', 999, 'sent', 'done', 'SP-elsewhere', '{}', gen_random_uuid())`,
      [merchantId, zElsewhere.id]
    );
    await setZDay(zOlder.id, 5);
    await setZDay(zChosen.id, 3);
    const tabList = async (status) => (await api("GET", `${API}/z-reports?limit=100${status ? `&status=${status}` : ""}`)).json.data;
    const has = (data, z) => data.items.some((i) => i.id === z.id);
    assert(has(await tabList("empty"), zEmpty) && has(await tabList("unsent"), zChosen) && !has(await tabList("unsent"), zEmpty), "a report without sales has its own tab, apart from those not sent");

    const badDay = await settings({ autoSend: true, autoSendFrom: "2026-02-31", bookingMode: "draft", inventory: false });
    assert(badDay.status === 400, "a day that does not exist is refused", JSON.stringify(badDay.json));
    const typo = await settings({ autoSend: true, autoSendFrom: "0026-12-24", bookingMode: "draft", inventory: false });
    const farAhead = await settings({ autoSend: true, autoSendFrom: ago(-800), bookingMode: "draft", inventory: false });
    assert(typo.status === 400 && farAhead.status === 400, "a mistyped year is refused", JSON.stringify([typo.status, farAhead.status]));
    const future = await settings({ autoSend: true, autoSendFrom: ago(-2), bookingMode: "draft", inventory: false });
    await autoSendNew();
    assert(future.status === 200 && !(await deliveryOf(zChosen.id)) && !(await deliveryOf(zOlder.id)), "with a start day ahead nothing is sent yet", JSON.stringify(future.json));

    const chosen = await settings({ autoSend: true, autoSendFrom: ago(4), bookingMode: "draft", inventory: false });
    const autoStart = new Date(chosen.json.data.settings.autoSendFrom);
    const localStart = new Intl.DateTimeFormat("en-GB", { timeZone: env.DEFAULT_TIMEZONE, dateStyle: "short", timeStyle: "short" }).format(autoStart);
    assert(new Intl.DateTimeFormat("en-CA", { timeZone: env.DEFAULT_TIMEZONE }).format(autoStart) === ago(4) && localStart.endsWith("00:00"), "the chosen day starts at local midnight", localStart);
    for (let i = 0; i < 5; i++) await autoSendNew(); // 20 at a time
    row = await deliveryOf(zChosen.id);
    assert(row?.status === "sent" && vouchersFor(row.reference).length === 1 && !(await deliveryOf(zOlder.id)), "reports from the chosen day on are sent, older ones are not", JSON.stringify([row?.status, row?.last_error]));

    const elsewhere = (await executeQuery(`SELECT provider FROM accounting_deliveries WHERE z_report_id = $1`, [zElsewhere.id])).rows;
    assert(elsewhere.length === 1, "a report already sent to other books is left to a person, so sales are not booked twice", JSON.stringify(elsewhere));

    const emptyItem = (await tabList("empty")).items.find((i) => i.id === zEmpty.id);
    assert(
      (await deliveryOf(zEmpty.id))?.status === "failed" && emptyItem && emptyItem.delivery === null && !(await notifications()).some((n) => n.data?.zReportId === zEmpty.id),
      "a report without sales is not shown as failed, and the owner is not alerted",
      JSON.stringify(emptyItem)
    );
    const kept = await settings({ autoSend: true, autoSendFrom: ago(4), bookingMode: "book", inventory: false });
    const omitted = await settings({ autoSend: true, bookingMode: "draft", inventory: false });
    assert([kept, omitted].every((r) => r.json.data.settings.autoSendFrom === autoStart.toISOString()), "saving other settings keeps the start");

    const everything = await tabList();
    const tabs = await Promise.all(["unsent", "draft", "booked", "attention", "empty"].map(async (s) => [s, await tabList(s)]));
    assert(
      tabs.every(([s, x]) => x.pagination.total === everything.counts[s] && x.items.length === Math.min(100, x.pagination.total)) &&
        tabs.reduce((n, [, x]) => n + x.pagination.total, 0) === everything.counts.all && everything.counts.all === everything.pagination.total,
      "every Z-report is in exactly one tab, and the counts match",
      JSON.stringify(everything.counts)
    );
    assert(
      tabs[1][1].items.every((i) => i.delivery.status === "sent" && !i.delivery.bookedAt) && tabs[2][1].items.length > 0 && tabs[2][1].items.every((i) => i.delivery.bookedAt) && tabs[4][1].items.every((i) => i.problems.some((p) => p.code === "empty")),
      "drafts, booked reports and reports without sales are told apart"
    );
    assert((await api("GET", `${API}/z-reports?status=nonsense`)).status === 400, "an unknown tab is refused");
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });

    // =============================== STOCK ===============================
    const tax25 = await api("POST", "/api/v1/taxes", { name: `Moms ${stamp}`, rate: "25", isDefault: false, isActive: true });
    const cat = await api("POST", "/api/v1/categories", { name: `Varer ${stamp}`, sequence: 1, isActive: true });
    const product = await api("POST", "/api/v1/products", { barcode: `9${String(stamp).slice(-10)}`, name: "Chokolade", salePrice: "25", purchasePrice: "8", categoryId: cat.json?.data?.id, taxId: tax25.json?.data?.id, isTaxInclusive: true, isActive: true });
    const productId = product.json?.data?.id;
    await api("PATCH", `/api/v1/inventory/${productId}`, { trackStock: true });
    await api("POST", `/api/v1/inventory/${productId}/movements`, { kind: "receive", quantity: 10 });
    const stockMapping = { ...mapping, payments: { ...mapping.payments, [mobile]: 5820 }, inventory: { cogsAccount: 2010, inventoryAccount: 5500, adjustmentAccount: 2020 } };
    const stockSaved = await api("PUT", `${API}/mapping`, stockMapping);
    const stockOn = await settings({ autoSend: false, bookingMode: "draft", inventory: true });
    assert(stockSaved.status === 200 && stockOn.json?.data?.settings?.inventory === true, "stock accounts can be chosen and stock bookkeeping turned on", JSON.stringify([stockSaved.json, stockOn.json]));
    await sale([{ productId, productName: "Chokolade", quantity: 2, unitPrice: 25 }], [{ paymentMethodCode: "CASH", amount: 50 }]);
    const zStock = await closeDay();
    const stockSend = await send(zStock.id);
    row = await deliveryOf(zStock.id);
    const stockAmounts = Object.fromEntries((vouchersFor(row?.reference ?? "-")[0]?.lines || []).map((l) => [l.account.accountNumber, l.amount]));
    assert(stockSend.status === 200 && stockAmounts[2010] === 16 && stockAmounts[5500] === -16 && stockAmounts[1010] === -50, "with stock bookkeeping the cost of goods sold is booked with the sales", JSON.stringify([stockSend.json, stockAmounts]));

    // Waste yesterday: booked as its own voucher once the day is over.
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
    const todaySend = await api("POST", `${API}/inventory-days/${today}/send`);
    assert(todaySend.status === 409, "a day of stock adjustments waits until the day is over");
    const days = (await api("GET", `${API}/inventory-days`)).json?.data;
    const day = days?.items.find((x) => x.date === yesterday);
    assert(days?.enabled && day?.lines.some((l) => l.accountNumber === 2020 && cents(l.amount) === 800) && day.problems.length === 0, "a day of waste is ready to book on the stock accounts", JSON.stringify(days));
    const daySent = await api("POST", `${API}/inventory-days/${yesterday}/send`);
    const [dayRow] = (await executeQuery(`SELECT * FROM accounting_deliveries WHERE merchant_id = $1 AND source_type = 'inventory_day' AND source_key = $2`, [merchantId, yesterday])).rows;
    assert(daySent.status === 200 && dayRow?.status === "sent" && dayRow.reference.startsWith("SPI-") && vouchersFor(dayRow.reference)[0]?.attachment, "it is sent as its own voucher, with a Bilag", JSON.stringify(daySent.json));
    assert((await api("POST", `${API}/inventory-days/${yesterday}/send`)).status === 409, "a day is sent once");
    const dayBilag = await api("GET", `${API}/deliveries/${dayRow?.id}/bilag`);
    assert(dayBilag.bytes?.equals(vouchersFor(dayRow.reference)[0].attachment.pdf), "its Bilag can be downloaded again");
    await settings({ autoSend: false, bookingMode: "draft", inventory: false });

    // =============================== OLD ROWS ===============================
    // A voucher sent before the steps existed: no lines or Bilag of its own, still listed and printable.
    const zOld = await quickZ();
    const sample = await deliveryOf(z1.id);
    await executeQuery(
      `INSERT INTO accounting_deliveries(merchant_id,z_report_id,agreement_number,status,stage,reference,journal_number,voucher_number,payload,idempotency_key,sent_at)
       VALUES($1,$2,111,'sent','done',$3,1,999,$4,gen_random_uuid(),NOW())`,
      [merchantId, zOld.id, `SP-${zOld.id.replace(/-/g, "").slice(0, 16)}`, JSON.stringify(sample.payload)]
    );
    const oldItem = (await items()).find((i) => i.id === zOld.id);
    const [oldRow] = await rowsOf(zOld.id);
    const oldBilag = await api("GET", `${API}/deliveries/${oldRow.id}/bilag`);
    assert(oldItem.delivery?.status === "sent" && oldItem.delivery.voucherNumber === 999 && !oldItem.delivery.bilagMissing && (await send(zOld.id)).status === 409 && oldBilag.status === 200, "vouchers sent before still show as sent, and their Bilag can be printed", JSON.stringify(oldItem?.delivery));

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
