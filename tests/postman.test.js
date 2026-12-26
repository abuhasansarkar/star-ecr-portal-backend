/**
 * Runs the Postman collection (docs/postman/StarPay-API.postman_collection.json) against the API,
 * in order, exactly as the Postman Collection Runner would: variable substitution, cookie session,
 * bearer device token, the collection's test scripts (status checks + id capture). Requests marked
 * "MANUAL STEP" (they need an emailed code, an authenticator code or a file) are skipped.
 * Keeps the collection honest: if an endpoint changes, this suite fails.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5079;
const here = dirname(fileURLToPath(import.meta.url));
const collection = JSON.parse(readFileSync(resolve(here, "../../docs/postman/StarPay-API.postman_collection.json"), "utf8"));

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

const vars = Object.fromEntries(collection.variable.map((v) => [v.key, v.value]));
const sub = (s) => (typeof s === "string" ? s.replace(/\{\{(\w+)\}\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== "" ? vars[k] : m)) : s);
import {provisionTestStaff} from "./helpers/platform.js";
const cookies = new Map();
let platformCookie;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function storeCookies(res) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const c of list) {
    const [pair, ...attrs] = c.split(";");
    const idx = pair.indexOf("=");
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    const expired = !value || attrs.some((a) => /max-age=0/i.test(a.trim()) || /expires=thu, 01 jan 1970/i.test(a.trim()));
    if (expired) cookies.delete(name);
    else cookies.set(name, value);
  }
}

/** Minimal Postman sandbox: pm.test, pm.expect(...).to.be.oneOf / .to.eql, pm.response, pm.collectionVariables. */
function runScript(lines, response) {
  const results = [];
  const expect = (actual) => ({
    to: {
      be: {
        oneOf(list) {
          if (!list.includes(actual)) throw new Error(`expected ${JSON.stringify(actual)} to be one of ${JSON.stringify(list)}`);
        },
      },
      eql(expected) {
        if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`expected ${JSON.stringify(actual)} to deeply equal ${JSON.stringify(expected)}`);
      },
    },
  });
  const store = { get: (k) => vars[k], set: (k, v) => (vars[k] = String(v)) };
  const pm = {
    test(name, fn) {
      try {
        fn();
        results.push({ name, ok: true });
      } catch (error) {
        results.push({ name, ok: false, error: error.message });
      }
    },
    expect,
    response: response && { code: response.status, json: () => JSON.parse(response.text), text: () => response.text },
    collectionVariables: store,
    variables: store,
    environment: store,
  };
  // eslint-disable-next-line no-new-func
  new Function("pm", lines.join("\n"))(pm);
  return results;
}

async function runItem(item) {
  const r = item.request;
  if ((r.description || "").startsWith("**MANUAL STEP**")) {
    skipped++;
    console.log(`⏭️  SKIP (manual): ${item.name}`);
    return;
  }
  const pre = item.event?.find((e) => e.listen === "prerequest");
  if (pre) {
    const wait = pre.script.exec.join("\n").match(/setTimeout\([^,]+,\s*(\d+)\)/);
    if (wait) await sleep(Number(wait[1]));
  }
  const url = `http://localhost:${PORT}` + sub(r.url.raw).replace(/^\{\{baseUrl\}\}|^http:\/\/localhost:5000/, "");
  const headers = {};
  for (const h of r.header || []) headers[h.key] = sub(h.value);
  if (r.auth?.type === "bearer") headers.Authorization = `Bearer ${sub(r.auth.bearer.find((b) => b.key === "token").value)}`;
  if (cookies.size) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  const staffCall = /\/api\/v1\/(admin\/|auth\/admin\/|billing\/admin\/|auth\/crypto-whitelist(?!\/check))/.test(url);
  if(staffCall) headers.Cookie=platformCookie;
  const body = r.body?.mode === "raw" ? sub(r.body.raw) : undefined;

  const res = await fetch(url, { method: r.method, headers, body });
  if(!staffCall) storeCookies(res);
  const text = await res.text();
  const testEvent = item.event?.find((e) => e.listen === "test");
  let results = [];
  try {
    results = testEvent ? runScript(testEvent.script.exec, { status: res.status, text }) : [];
  } catch (error) {
    results = [{ name: "test script", ok: false, error: error.message }];
  }
  const bad = results.filter((t) => !t.ok);
  if (bad.length) {
    failed++;
    failures.push(item.name);
    console.log(`❌ FAIL: ${item.name} [${r.method} ${new URL(url).pathname}] -> ${res.status}`);
    for (const t of bad) console.log(`      ${t.name}: ${t.error}`);
    console.log(`      response: ${text.slice(0, 300).replace(/\s+/g, " ")}`);
  } else {
    passed++;
    console.log(`✅ PASS: ${item.name} -> ${res.status}`);
  }
}

async function run() {
  console.log("=== STARTING POSTMAN COLLECTION SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  try {
    // Keep platform and merchant identities separate.
    const stamp = Date.now();
    const email = `postman_${stamp}@example.test`;
    const password = "Postman#Run2026";
    await auth.api.signUpEmail({ body: { email, password, name: "Postman Runner" } });
    await executeQuery(
      `UPDATE "user" SET cvr = $1, "companyName" = 'Postman Café ApS', "addressStreet" = 'Nørregade', "addressNumber" = '7',
         "postCode" = '1165', city = 'København K', "emailVerified" = true, role = 'merchant',
         "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
       WHERE LOWER(email) = $2;`,
      [String(stamp).slice(-8), email.toLowerCase()]
    );
    const staffEmail="staff_"+email;
    await auth.api.signUpEmail({body:{email:staffEmail,password,name:"Test Staff"}});
    await executeQuery(`UPDATE "user" SET "emailVerified"=true,role='admin' WHERE email=$1`,[staffEmail]);
    const login=await fetch(`http://localhost:${PORT}/api/auth/sign-in/email`,{
      method:"POST",headers:{"Content-Type":"application/json",Origin:"http://localhost:3000"},
      body:JSON.stringify({email:staffEmail,password})
    });
    platformCookie=login.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
    await provisionTestStaff(staffEmail,"super_admin");
    vars.email = email;
    vars.password = password;
    vars.origin = "http://localhost:3000";
    vars.platformEmail = staffEmail;
    vars.platformPassword = password;

    for (const folder of collection.item) {
      console.log(`\n--- ${folder.name} ---`);
      // Subfolders (folder 11 has one) run in place, in order.
      const runAll = async (items) => {
        for (const item of items) await (item.item ? runAll(item.item) : runItem(item));
      };
      await runAll(folder.item);
    }

    // The collection is also run against live servers: it may only change what the run itself created.
    console.log("\n--- Clean-up guards ---");
    const guard = (ok, name, detail = "") => {
      if (ok) {
        passed++;
        console.log(`✅ PASS: ${name}`);
      } else {
        failed++;
        failures.push(name);
        console.log(`❌ FAIL: ${name} ${detail}`);
      }
    };
    const [plan] = (await executeQuery(
      `SELECT archived FROM platform_plan_versions WHERE code = $1 ORDER BY effective_at DESC, id DESC LIMIT 1`,
      [`pm${vars.runId}`]
    )).rows;
    guard(plan?.archived === true, "the plan the run created ends archived (merchants never see it)", JSON.stringify(plan));
    const [device] = vars.adminDeviceId
      ? (await executeQuery(`SELECT merchant_id FROM pos_registers WHERE id::text = $1`, [vars.adminDeviceId])).rows
      : [];
    guard(!device || device.merchant_id === vars.merchantId, "device revoke/replace only touched the run's own till", JSON.stringify(device));
    guard(!vars.subscriptionId || vars.subscriptionId === vars.merchantId, "the subscription change only touched the run's own merchant", vars.subscriptionId);
    const [invite] = vars.staffInvitationId
      ? (await executeQuery(`SELECT email FROM platform_invitations WHERE id::text = $1`, [vars.staffInvitationId])).rows
      : [];
    guard(!invite || invite.email === `agent${vars.runId}@example.test`, "the invitation revoke only touched the run's own invitation", JSON.stringify(invite));
    const [setting] = (await executeQuery(`SELECT value FROM platform_settings WHERE key = 'support_access_minutes'`)).rows;
    guard(!setting || String(setting.value) === String(vars.supportAccessMinutes), "the settings step wrote back the value it read", JSON.stringify([setting, vars.supportAccessMinutes]));
  } catch (error) {
    console.error("Suite crashed:", error);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`\n=== POSTMAN COLLECTION SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED (${skipped} manual skipped) ===`);
  if (failures.length) console.log("Failed requests:", failures.join(" | "));
  process.exit(failed > 0 ? 1 : 0);
}

run();
