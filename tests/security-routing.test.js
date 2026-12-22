/**
 * Security regression suite: route-permission checks must not be bypassable by URL spelling.
 * Express matches routes case-insensitively and tolerates repeated slashes, so the team-role and
 * device allowlists must judge the same path Express actually routes.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5091;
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

async function createOwner(email, cvr) {
  const password = "SecRoute#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Ejer Person" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Rute ApS', "addressStreet" = 'Algade', "addressNumber" = '4',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2;`,
    [cvr, email.toLowerCase()]
  );
  return signIn(email, password);
}

const tokenOf = (devLink) => new URL(devLink).searchParams.get("token");

async function addMember(owner, anon, email, role) {
  const password = `${role}#Pass2026`;
  const inv = await owner("POST", "/api/v1/team/invitations", { email, name: `Test ${role}`, role });
  await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(inv.json?.data?.devLink), name: `Test ${role}`, password });
  return client(await signIn(email, password));
}

async function run() {
  console.log("=== STARTING SECURITY ROUTING SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const anon = client();

  try {
    const owner = client(await createOwner(`secr_o_${stamp}@example.test`, String(stamp + 41).slice(-8)));
    const manager = await addMember(owner, anon, `secr_m_${stamp}@example.test`, "manager");
    const accountant = await addMember(owner, anon, `secr_a_${stamp}@example.test`, "accountant");
    const admin = await addMember(owner, anon, `secr_d_${stamp}@example.test`, "administrator");

    const base = await manager("GET", "/api/v1/team");
    assert(base.status === 403, "manager cannot list the team (baseline)", base.status);

    for (const path of ["/api/v1/TEAM", "/api/v1/Team/", "/api/v1//team", "/api/v1/%74eam"]) {
      const r = await manager("GET", path);
      assert(r.status === 403 || r.status === 404, `manager cannot list the team via ${path}`, r.status);
    }

    const acc = await accountant("POST", "/api/v1/PRODUCTS", { name: "x" });
    assert(acc.status === 403 || acc.status === 404, "accountant cannot create products via upper-case path", acc.status);

    const billing = await admin("POST", "/api/v1/BILLING/cancel", {});
    assert(billing.status === 403 || billing.status === 404, "administrator cannot reach owner-only billing via upper-case path", billing.status);

    const me = await admin("PATCH", "/api/v1/AUTH/me", { name: "Hijacked" });
    assert(me.status === 403 || me.status === 404, "administrator cannot edit the owner's profile via upper-case path", me.status);

    const cvr = await admin("POST", "/api/v1/Auth/cvr-verification/send", {});
    assert(cvr.status === 403 || cvr.status === 404, "administrator cannot start owner-only CVR verification via mixed-case path", cvr.status);

    const own = await admin("PATCH", "/api/v1/auth/me", { name: "Hijacked" });
    assert(own.status === 403, "administrator cannot edit the owner's profile (baseline)", own.status);

    // Sanity: legitimate spelling still works for allowed roles.
    const ok = await manager("GET", "/api/v1/products");
    assert(ok.status === 200, "manager can still read products", ok.status);

    // Last, because it uses up this address's sign-in limit (100 in 15 minutes).
    const attempts = await Promise.all(Array.from({ length: 110 }, () => anon("POST", "/api/v1/auth/signup-merchant", {})));
    assert(attempts.some((r) => r.status === 429), "repeated sign-up and sign-in attempts are stopped by the limit", attempts.at(-1).status);
    for (const list of ["crypto-whitelist", "admin/unverified-merchants"]) {
      const r = await anon("GET", `/api/v1/auth/${list}`);
      assert(r.status === 401, `the staff list ${list} is not counted as a sign-in attempt, and still needs a login`, r.status);
    }
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== SECURITY ROUTING SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(async (error) => {
  console.error(error);
  await pool.end().catch(() => undefined);
  process.exit(1);
});
