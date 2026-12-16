/**
 * Production polish suite: request ids, error ids, background jobs (subscription renewals, overdue
 * invoices, offline registers, alert emails, multi-instance lock), admin invoice access and the
 * production configuration check.
 */
import { spawnSync } from "node:child_process";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import {provisionTestStaff} from "./helpers/platform.js";
import { auth } from "../src/config/auth.js";
import { env } from "../src/config/env.js";
import { collectConfigIssues } from "../src/config/productionCheck.js";
import { runJobsOnce } from "../src/jobs/scheduler.js";
import { authHostMismatchWarning, authUrlStartupWarnings, isLoopbackHost, warnOnAuthHostMismatch } from "../src/config/authUrlCheck.js";

const PORT = 5078;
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

function client(cookie) {
  return async function call(method, path, body, headers = {}) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("content-type") || "";
    const json = type.includes("application/json") ? await res.json().catch(() => null) : null;
    const text = json ? null : await res.text().catch(() => "");
    return { status: res.status, json, text, headers: res.headers };
  };
}

async function createMerchant(email, cvr, { role = "merchant" } = {}) {
  const password = "Prod#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Prod Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Drift ApS', "addressStreet" = 'Torvet', "addressNumber" = '1',
       "postCode" = '8000', city = 'Aarhus', "emailVerified" = true, role = $2,
       "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $3;`,
    [cvr, role, email.toLowerCase()]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  const [row] = (await executeQuery(`SELECT id FROM "user" WHERE LOWER(email) = $1`, [email.toLowerCase()])).rows;
  return { cookie: res.headers.get("set-cookie"), id: row.id };
}

async function run() {
  console.log("=== STARTING PRODUCTION POLISH SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();

  try {
    // ============================ REQUEST IDS ============================
    const anon = client();
    const health = await anon("GET", "/api/v1/health");
    const rid = health.headers.get("x-request-id");
    assert(health.status === 200 && /^[0-9a-f-]{36}$/.test(rid || ""), "every response carries a generated X-Request-Id", rid);
    assert(!health.headers.get("x-powered-by"), "the X-Powered-By header is not sent");

    const echoed = await anon("GET", "/api/v1/health", undefined, { "X-Request-Id": "lb-trace-12345678" });
    assert(echoed.headers.get("x-request-id") === "lb-trace-12345678", "a safe X-Request-Id from the load balancer is kept");
    const unsafe = await anon("GET", "/api/v1/health", undefined, { "X-Request-Id": "bad id <script>" });
    assert(unsafe.headers.get("x-request-id") !== "bad id <script>" && /^[0-9a-f-]{36}$/.test(unsafe.headers.get("x-request-id") || ""), "an unsafe X-Request-Id is replaced");

    const notFound = await anon("GET", "/api/v1/does-not-exist");
    assert(
      notFound.status === 404 && notFound.json?.requestId === notFound.headers.get("x-request-id"),
      "error responses include the request id for support",
      JSON.stringify(notFound.json)
    );
    assert(
      (notFound.headers.get("access-control-expose-headers") || "").toLowerCase().includes("x-request-id"),
      "the portal may read X-Request-Id (CORS exposed header)"
    );

    // ============================ BACKGROUND JOBS ============================
    const ownerA = await createMerchant(`jobs_a_${stamp}@example.test`, String(stamp + 31).slice(-8));
    const ownerB = await createMerchant(`jobs_b_${stamp}@example.test`, String(stamp + 32).slice(-8));
    const ownerC = await createMerchant(`jobs_c_${stamp}@example.test`, String(stamp + 33).slice(-8));
    const a = client(ownerA.cookie);
    const b = client(ownerB.cookie);
    const c = client(ownerC.cookie);
    for (const call of [a, b, c]) await call("GET", "/api/v1/billing"); // creates the trial rows

    // An offline register for A (heartbeat 20 minutes ago), added while the trial is still running.
    const hb = await a("POST", "/api/v1/registers/heartbeat", { terminalId: `JOB-${stamp}`, name: "Kasse Job" });
    assert(hb.status === 200 || hb.status === 201, "setup: register heartbeat", JSON.stringify([hb.status, hb.json?.message]));
    await executeQuery(`UPDATE pos_registers SET last_heartbeat_at = NOW() - INTERVAL '20 minutes' WHERE merchant_id = $1`, [ownerA.id]);

    // A: trial ended yesterday. B: active plan whose period ended yesterday (renewal due).
    // C: active plan with an invoice past its due date (overdue).
    await executeQuery(`UPDATE subscriptions SET trial_ends_at = NOW() - INTERVAL '1 day' WHERE merchant_id = $1`, [ownerA.id]);
    const chooseB = await b("POST", "/api/v1/billing/plan", { plan: "starter" });
    assert(chooseB.status === 200, "setup: B chooses Starter", JSON.stringify(chooseB.json?.message));
    await executeQuery(
      `UPDATE billing_invoices SET status = 'paid', paid_at = NOW() WHERE merchant_id = $1`,
      [ownerB.id]
    );
    await executeQuery(
      `UPDATE subscriptions SET current_period_start = NOW() - INTERVAL '1 month 1 day', current_period_end = NOW() - INTERVAL '1 day' WHERE merchant_id = $1`,
      [ownerB.id]
    );
    const chooseC = await c("POST", "/api/v1/billing/plan", { plan: "starter" });
    assert(chooseC.status === 200, "setup: C chooses Starter");
    await executeQuery(`UPDATE billing_invoices SET due_at = NOW() - INTERVAL '1 day' WHERE merchant_id = $1 AND status = 'open'`, [ownerC.id]);


    const invoicesBefore = Number((await executeQuery(`SELECT COUNT(*) FROM billing_invoices WHERE merchant_id = $1`, [ownerB.id])).rows[0].count);

    // Nobody opens the portal: the job alone must bring everything up to date.
    const summary = await runJobsOnce();
    assert(!summary.skipped && summary.subscriptions?.failed === 0 && summary.subscriptions.checked >= 3, "a job pass checks every live subscription", JSON.stringify(summary));

    const subA = (await executeQuery(`SELECT status FROM subscriptions WHERE merchant_id = $1`, [ownerA.id])).rows[0];
    assert(subA.status === "expired", "the job ends an expired trial without the merchant logging in", subA.status);

    const subB = (await executeQuery(`SELECT status, current_period_end > NOW() AS renewed FROM subscriptions WHERE merchant_id = $1`, [ownerB.id])).rows[0];
    const invoicesAfter = Number((await executeQuery(`SELECT COUNT(*) FROM billing_invoices WHERE merchant_id = $1`, [ownerB.id])).rows[0].count);
    assert(subB.status === "active" && subB.renewed && invoicesAfter === invoicesBefore + 1, "the job renews a due subscription and issues one invoice", JSON.stringify({ subB, invoicesBefore, invoicesAfter }));

    const subC = (await executeQuery(`SELECT status FROM subscriptions WHERE merchant_id = $1`, [ownerC.id])).rows[0];
    assert(subC.status === "past_due", "the job flags an overdue invoice as past due", subC.status);

    const types = async (id) => (await executeQuery(`SELECT type, emailed_at FROM notifications WHERE merchant_id = $1`, [id])).rows;
    const nA = await types(ownerA.id);
    assert(nA.some((n) => n.type === "trial_expired") && nA.some((n) => n.type === "register_offline"), "the job raises trial-ended and register-offline alerts", JSON.stringify(nA.map((n) => n.type)));
    assert((await types(ownerC.id)).some((n) => n.type === "invoice_overdue"), "the job raises the invoice-overdue alert");
    assert(nA.every((n) => n.emailed_at !== null), "every alert is claimed by the email step exactly once (no email transport in tests, so skipped)");

    const second = await runJobsOnce();
    const invoicesAgain = Number((await executeQuery(`SELECT COUNT(*) FROM billing_invoices WHERE merchant_id = $1`, [ownerB.id])).rows[0].count);
    const nA2 = await types(ownerA.id);
    assert(invoicesAgain === invoicesAfter && nA2.length === nA.length, "a second pass is idempotent: no new invoices or alerts", JSON.stringify(second));

    // Another instance holding the lock: this one skips instead of doing the work twice.
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(735201901)");
      const skipped = await runJobsOnce();
      assert(Boolean(skipped.skipped), "with several API instances only one runs the jobs (advisory lock)", JSON.stringify(skipped));
    } finally {
      await holder.query("SELECT pg_advisory_unlock(735201901)");
      holder.release();
    }

    // The merchant still sells while past due (billing never blocks sales).
    const sale = await c("POST", "/api/v1/transactions", {
      lines: [{ productName: "Kaffe", quantity: 1, unitPrice: 30, vatRate: 25, isTaxInclusive: true }],
      payments: [{ paymentMethodCode: "CASH", amount: 30 }],
    });
    assert(sale.status === 201, "a past-due merchant can still sell", JSON.stringify(sale.json?.message));

    // ============================ ADMIN INVOICES ============================
    const admin = await createMerchant(`jobs_admin_${stamp}@example.test`, String(stamp + 34).slice(-8), { role: "admin" });
    await provisionTestStaff(`jobs_admin_${stamp}@example.test`,"finance");
    const adminApi = client(admin.cookie);
    const list = await adminApi("GET", "/api/v1/billing/admin/invoices?status=open");
    const overdueInv = list.json?.data?.find((i) => i.merchantEmail === `jobs_c_${stamp}@example.test`);
    assert(list.status === 200 && overdueInv?.overdue === true, "admins see open invoices with the overdue flag", JSON.stringify(list.json?.data?.slice?.(0, 1)));
    const html = await adminApi("GET", `/api/v1/billing/admin/invoices/${overdueInv?.id}`);
    assert(html.status === 200 && (html.text || "").includes("Faktura") && (html.text || "").includes("Drift ApS"), "admins can open any merchant's invoice", String(html.status));
    const notAdmin = await a("GET", `/api/v1/billing/admin/invoices/${overdueInv?.id}`);
    assert(notAdmin.status === 403, "merchants cannot open another merchant's invoice through the admin route");
    const paid = await adminApi("POST", `/api/v1/billing/admin/invoices/${overdueInv?.id}/mark-paid`);
    const subC2 = (await executeQuery(`SELECT status FROM subscriptions WHERE merchant_id = $1`, [ownerC.id])).rows[0];
    assert(paid.status === 200 && subC2.status === "active", "marking the invoice paid makes the subscription active again", JSON.stringify([paid.status, subC2.status]));

    // ============================ CONFIG CHECK ============================
    const bad = collectConfigIssues(
      { ...env, SAFT_SIGNING_KEY_PATH: "", SAFT_SIGNING_CERT_PATH: "", CLIENT_ORIGINS: ["http://localhost:3000"], BETTER_AUTH_URL: "http://localhost:5000", BILLING_SELLER_CVR: "", BILLING_SELLER_ADDRESS: "", BILLING_BANK_ACCOUNT: "", BILLING_PROVIDER: "manual", CVR_API_TOKEN: "", CVR_API_USER: "", CVR_API_PASSWORD: "", PAYMENT_PROVIDER: "simulated" },
      { mailerConfigured: false, saftDir: "Z:/does-not-exist" }
    );
    const errorKeys = bad.filter((i) => i.level === "error").map((i) => i.key);
    for (const key of ["SMTP", "BILLING_SELLER_*", "BILLING_BANK_ACCOUNT", "CLIENT_URL", "BETTER_AUTH_URL", "CVR_API_*", "SAFT_SIGNING_*"]) {
      assert(errorKeys.includes(key), `config check reports a missing ${key}`, JSON.stringify(errorKeys));
    }
    assert(bad.some((i) => i.key === "PAYMENT_PROVIDER" && i.level === "warning") && bad.some((i) => i.key === "SAF-T XSD"), "config check warns about the card simulator and the missing SAF-T XSD");
    const good = collectConfigIssues(
      {
        ...env,
        CLIENT_ORIGINS: ["https://portal.starpay.dk"], BETTER_AUTH_URL: "https://api.starpay.dk",
        BILLING_SELLER_NAME: "StarPay ApS", BILLING_SELLER_CVR: "12345678", BILLING_SELLER_ADDRESS: "Vej 1, 1000 København K", BILLING_SELLER_EMAIL: "faktura@starpay.dk",
        BILLING_BANK_ACCOUNT: "1234 1234567890", BILLING_PROVIDER: "manual", CVR_API_TOKEN: "x", PAYMENT_PROVIDER: "simulated",
        SAFT_SIGNING_KEY_PATH: "/run/secrets/saft-key.pem", SAFT_SIGNING_CERT_PATH: "/run/secrets/saft-cert.pem",
      },
      { mailerConfigured: true }
    );
    assert(!good.some((i) => i.level === "error"), "a complete production configuration has no errors", JSON.stringify(good.filter((i) => i.level === "error")));
    assert(
      collectConfigIssues({ ...env, BILLING_PRICES_CONFIGURED: false }, { mailerConfigured: true }).some((i) => i.key === "BILLING_PRICE_*" && i.level === "warning") &&
        !collectConfigIssues({ ...env, BILLING_PRICES_CONFIGURED: true }, { mailerConfigured: true }).some((i) => i.key === "BILLING_PRICE_*"),
      "config check warns while plan prices are the built-in placeholders"
    );
    const readPrices = (extra) =>
      spawnSync(process.execPath, ["--input-type=module", "-e", "const { env } = await import('./src/config/env.js'); console.log(JSON.stringify([env.BILLING_PRICE_STARTER_ORE, env.BILLING_PRICE_BUSINESS_ORE, env.BILLING_PRICE_PRO_ORE]));"], {
        env: { ...process.env, BILLING_PRICE_STARTER: "", BILLING_PRICE_BUSINESS: "", BILLING_PRICE_PRO: "", ...extra },
        encoding: "utf8",
      });
    const priced = readPrices({ BILLING_PRICE_STARTER: "199", BILLING_PRICE_BUSINESS: "449,50", BILLING_PRICE_PRO: "999.95" });
    assert(priced.status === 0 && priced.stdout.trim().endsWith("[19900,44950,99995]"), "plan prices are read from BILLING_PRICE_* in DKK (comma or dot decimals)", priced.stdout + priced.stderr);
    const badPrice = readPrices({ BILLING_PRICE_PRO: "799 kr" });
    assert(badPrice.status !== 0 && badPrice.stderr.includes("BILLING_PRICE_PRO"), "an invalid plan price stops start-up with a clear message", badPrice.stderr.slice(0, 200));
    const simBilling = collectConfigIssues({ ...env, BILLING_PROVIDER: "simulated" }, { mailerConfigured: true });
    assert(simBilling.some((i) => i.key === "BILLING_PROVIDER" && i.level === "error"), "simulated subscription billing is an error in production");

    // ---- Google sign-in: errors return to the portal, localhost BETTER_AUTH_URL is flagged ----
    const cb = await fetch(`${BASE}/api/auth/callback/google?state=not-a-real-state&code=x`, { redirect: "manual" });
    const cbTo = cb.headers.get("location") || "";
    assert(
      cb.status >= 300 && cb.status < 400 && cbTo.startsWith(`${env.CLIENT_URL}/login?`) && /[?&]error=/.test(cbTo),
      "a failed Google callback redirects to the portal login page with ?error=",
      `${cb.status} ${cbTo}`
    );
    // (Better Auth skips its callback-URL origin check under NODE_ENV=test; checked against the dev server instead.)
    assert(isLoopbackHost("localhost") && isLoopbackHost("127.0.0.1") && isLoopbackHost("::1") && !isLoopbackHost("192.168.1.20") && !isLoopbackHost("api.starpay.dk"), "loopback host detection");
    const localAuth = "http://localhost:5000";
    assert(authHostMismatchWarning("localhost:5000", localAuth) === null && authHostMismatchWarning("127.0.0.1:5000", localAuth) === null, "no warning for requests on this machine");
    const lan = authHostMismatchWarning("192.168.1.20:5000", localAuth);
    assert(Boolean(lan) && lan.includes("192.168.1.20:5000") && lan.includes("state_mismatch"), "a LAN/public host with a localhost BETTER_AUTH_URL is flagged", lan);
    assert(authHostMismatchWarning("api.starpay.dk", "https://api.starpay.dk") === null, "no warning when BETTER_AUTH_URL is a real address");
    const logged = [];
    const mw = warnOnAuthHostMismatch({ logger: (m) => logged.push(m), authUrl: localAuth });
    let nexts = 0;
    for (const host of ["localhost:5000", "203.0.113.7", "203.0.113.8"]) mw({ headers: { host } }, {}, () => nexts++);
    assert(nexts === 3 && logged.length === 1 && logged[0].includes("203.0.113.7"), "the host warning is logged once, on the first non-localhost request", JSON.stringify(logged));
    const googleEnv = { ...env, GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret", CLIENT_URL: "http://localhost:3000" };
    const devWarn = authUrlStartupWarnings({ ...googleEnv, NODE_ENV: "development", BETTER_AUTH_URL: localAuth });
    assert(devWarn.length === 1 && devWarn[0].includes("http://localhost:3000"), "start-up explains that local Google sign-in needs the localhost portal", devWarn[0]);
    const prodWarn = authUrlStartupWarnings({ ...googleEnv, NODE_ENV: "production", BETTER_AUTH_URL: localAuth });
    assert(prodWarn.length === 1 && prodWarn[0].includes("public https URL"), "start-up warns when production uses a localhost BETTER_AUTH_URL", prodWarn[0]);
    assert(authUrlStartupWarnings({ ...googleEnv, NODE_ENV: "production", BETTER_AUTH_URL: "https://api.starpay.dk" }).length === 0, "no start-up warning with a public BETTER_AUTH_URL");
  } catch (error) {
    console.error("Suite crashed:", error);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== PRODUCTION POLISH SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
