/**
 * Phase 3 suite, part 3: TOTP two-factor sign-in for portal accounts (Better Auth twoFactor plugin).
 * Includes a tiny RFC 6238 implementation to act as the authenticator app.
 */
import crypto from "crypto";
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5069;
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

function base32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of input.replace(/=+$/, "").toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function totp(secretB32, offsetSteps = 0) {
  const counter = Math.floor(Date.now() / 1000 / 30) + offsetSteps;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", base32Decode(secretB32)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
  return code;
}

/** Minimal cookie jar so the 2FA cookie from sign-in is sent to the verify step. */
function jar() {
  const cookies = new Map();
  return {
    store(res) {
      for (const c of res.headers.getSetCookie()) {
        const [pair, ...attrs] = c.split(";");
        const idx = pair.indexOf("=");
        const name = pair.slice(0, idx).trim();
        const value = pair.slice(idx + 1);
        const expired = attrs.some((a) => /max-age=0/i.test(a.trim())) || value === "";
        if (expired) cookies.delete(name);
        else cookies.set(name, value);
      }
    },
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
    has: (fragment) => [...cookies.keys()].some((k) => k.includes(fragment)),
    clear: () => cookies.clear(),
  };
}

async function call(cookieJar, method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      Origin: ORIGIN,
      ...(cookieJar.header() ? { Cookie: cookieJar.header() } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  cookieJar.store(res);
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function run() {
  console.log("=== STARTING TWO-FACTOR SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const email = `tfa_${stamp}@example.test`;
  const password = "TwoFactor#Pass2026";

  try {
    await auth.api.signUpEmail({ body: { email, password, name: "Two Factor" } });
    await executeQuery(
      `UPDATE "user" SET cvr = $1, "companyName" = 'Sikker ApS', "emailVerified" = true, "cvrVerifiedAt" = NOW() WHERE LOWER(email) = $2`,
      [String(stamp + 11).slice(-8), email]
    );
    const j = jar();
    const login = await call(j, "POST", "/api/auth/sign-in/email", { email, password });
    assert(login.status === 200 && !login.json?.twoFactorRedirect, "sign-in works normally before 2FA is enabled");

    // ---------- Enable ----------
    const badPw = await call(j, "POST", "/api/auth/two-factor/enable", { password: "wrong-password" });
    assert(badPw.status >= 400, "enabling 2FA requires the account password");
    const enable = await call(j, "POST", "/api/auth/two-factor/enable", { password });
    const uri = enable.json?.totpURI || "";
    const secret = new URL(uri.replace("otpauth://", "https://")).searchParams.get("secret");
    const backupCodes = enable.json?.backupCodes || [];
    assert(enable.status === 200 && uri.startsWith("otpauth://totp/") && uri.includes("StarPay") && secret, "enable returns an otpauth URI with issuer StarPay", JSON.stringify(enable.json)?.slice(0, 200));
    assert(backupCodes.length === 10, "10 backup codes are issued");
    let me = await call(j, "GET", "/api/v1/auth/me");
    assert(me.json?.data?.user?.twoFactorEnabled === false, "2FA is not active until the first code is confirmed");
    const stored = await executeQuery(`SELECT secret, "backupCodes" FROM "twoFactor" WHERE "userId" = (SELECT id FROM "user" WHERE email = $1)`, [email]);
    assert(stored.rows.length === 1 && !stored.rows[0].secret.includes(secret) && !stored.rows[0].backupCodes.includes(backupCodes[0]), "secret and backup codes are stored encrypted");

    const wrongSetup = await call(j, "POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) === "000000" ? "111111" : "000000" });
    assert(wrongSetup.status >= 400, "a wrong code does not activate 2FA");
    const confirm = await call(j, "POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) });
    assert(confirm.status === 200, "the first authenticator code activates 2FA", JSON.stringify(confirm.json));
    me = await call(j, "GET", "/api/v1/auth/me");
    assert(me.status === 200 && me.json?.data?.user?.twoFactorEnabled === true, "the session stays signed in and shows 2FA enabled");

    // ---------- Sign-in now needs a second step ----------
    await call(j, "POST", "/api/auth/sign-out", {});
    j.clear();
    const step1 = await call(j, "POST", "/api/auth/sign-in/email", { email, password });
    assert(step1.status === 200 && step1.json?.twoFactorRedirect === true && step1.json?.twoFactorMethods?.includes("totp"), "password alone returns twoFactorRedirect", JSON.stringify(step1.json));
    const noSession = await call(j, "GET", "/api/v1/auth/me");
    assert(noSession.status === 401, "no session exists after the password step alone");
    const wrong = await call(j, "POST", "/api/auth/two-factor/verify-totp", { code: "123456" === totp(secret) ? "654321" : "123456" });
    assert(wrong.status >= 400, "a wrong code is rejected at sign-in");
    const step2 = await call(j, "POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) });
    me = await call(j, "GET", "/api/v1/auth/me");
    assert(step2.status === 200 && me.status === 200 && me.json?.data?.user?.email === email, "the authenticator code completes sign-in");

    // ---------- Backup code ----------
    await call(j, "POST", "/api/auth/sign-out", {});
    j.clear();
    await call(j, "POST", "/api/auth/sign-in/email", { email, password });
    const backup = await call(j, "POST", "/api/auth/two-factor/verify-backup-code", { code: backupCodes[0] });
    me = await call(j, "GET", "/api/v1/auth/me");
    assert(backup.status === 200 && me.status === 200, "a backup code completes sign-in", JSON.stringify(backup.json));
    await call(j, "POST", "/api/auth/sign-out", {});
    j.clear();
    await call(j, "POST", "/api/auth/sign-in/email", { email, password });
    const reuse = await call(j, "POST", "/api/auth/two-factor/verify-backup-code", { code: backupCodes[0] });
    assert(reuse.status >= 400, "a backup code works only once");
    const fresh = await call(j, "POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) });
    assert(fresh.status === 200, "sign-in can still be completed with the app after a failed backup code");

    // ---------- 2FA cookie cannot be used without the password step ----------
    const stranger = jar();
    const direct = await call(stranger, "POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) });
    assert(direct.status >= 400, "verify-totp without the password step does nothing");

    // ---------- Disable ----------
    const disableBad = await call(j, "POST", "/api/auth/two-factor/disable", { password: "nope" });
    assert(disableBad.status >= 400, "disabling 2FA requires the password");
    const disable = await call(j, "POST", "/api/auth/two-factor/disable", { password });
    assert(disable.status === 200, "2FA can be disabled with the password", JSON.stringify(disable.json));
    await call(j, "POST", "/api/auth/sign-out", {});
    j.clear();
    const plain = await call(j, "POST", "/api/auth/sign-in/email", { email, password });
    assert(plain.status === 200 && !plain.json?.twoFactorRedirect, "after disabling, the password alone signs in again");

    // ---------- StarPay staff: optional, and asked for at every sign-in once it is on ----------
    const staffEmail = `tfa_staff_${stamp}@example.test`;
    await auth.api.signUpEmail({ body: { email: staffEmail, password, name: "Super Admin" } });
    await executeQuery(`UPDATE "user" SET role = 'admin', "emailVerified" = true WHERE email = $1`, [staffEmail]);
    await executeQuery(`INSERT INTO platform_members(user_id, role) SELECT id, 'super_admin' FROM "user" WHERE email = $1`, [staffEmail]);
    const s = jar();
    const staffLogin = await call(s, "POST", "/api/auth/sign-in/email", { email: staffEmail, password });
    assert(!staffLogin.json?.twoFactorRedirect && (await call(s, "GET", "/api/v1/admin/me")).status === 200, "staff open the console without two-factor sign-in");
    const staffSetup = await call(s, "POST", "/api/auth/two-factor/enable", { password });
    const staffSecret = new URL(staffSetup.json.totpURI.replace("otpauth://", "https://")).searchParams.get("secret");
    const staffConfirm = await call(s, "POST", "/api/auth/two-factor/verify-totp", { code: totp(staffSecret) });
    assert(staffConfirm.status === 200 && (await call(s, "GET", "/api/v1/admin/me")).status === 200, "staff can turn it on and keep working");
    await call(s, "POST", "/api/auth/sign-out", {});
    s.clear();
    const staffAgain = await call(s, "POST", "/api/auth/sign-in/email", { email: staffEmail, password });
    assert(staffAgain.json?.twoFactorRedirect === true && (await call(s, "GET", "/api/v1/admin/me")).status === 401, "from then on the password alone does not open the console");
    await call(s, "POST", "/api/auth/two-factor/verify-totp", { code: totp(staffSecret) });
    assert((await call(s, "GET", "/api/v1/admin/me")).json?.data?.role === "super_admin", "the code from the app completes the staff sign-in");
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== TWO-FACTOR SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
