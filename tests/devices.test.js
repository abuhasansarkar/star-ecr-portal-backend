/**
 * Phase 3 suite, part 1: POS device pairing and scoped device tokens.
 * Run against a disposable database with ENABLE_MOCK_CVR=true.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5063;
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

/** Portal client (cookie) or device client (bearer token, no Origin, like a real POS). */
function client({ cookie, token } = {}) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(cookie ? { Origin: ORIGIN, Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("content-type") || "";
    const json = type.includes("application/json") ? await res.json().catch(() => null) : null;
    const text = json ? null : await res.text().catch(() => "");
    return { status: res.status, json, text };
  };
}

async function createMerchant(email, cvr) {
  const password = "Devices#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Device Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Kasse Test ApS', "addressStreet" = 'Algade', "addressNumber" = '1',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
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

async function run() {
  console.log("=== STARTING DEVICE PAIRING SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();

  try {
    const portal = client({ cookie: await createMerchant(`dev_a_${stamp}@example.test`, String(stamp).slice(-8)) });
    const other = client({ cookie: await createMerchant(`dev_b_${stamp}@example.test`, String(stamp + 7).slice(-8)) });

    const br = await portal("POST", "/api/v1/branches", { name: `Butik ${stamp}`, timeZone: "Europe/Copenhagen", active: true });
    const branchId = br.json?.data?.id;
    const cat = await portal("POST", "/api/v1/categories", { name: `Drikke ${stamp}`, sequence: 1, isActive: true });
    const product = await portal("POST", "/api/v1/products", {
      categoryId: cat.json?.data?.id,
      barcode: `57${String(stamp).slice(-10)}`, name: "Kaffe", salePrice: "25", purchasePrice: "5", isTaxInclusive: true, isActive: true,
    });
    assert(br.status === 201 && product.status === 201, "setup: branch and product", JSON.stringify([br.json?.message, product.json]));

    // ---------- Pairing code ----------
    const pc = await portal("POST", "/api/v1/devices/pairing-codes", { name: "Kasse 1", branchId });
    const code = pc.json?.data?.code;
    assert(pc.status === 201 && /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code || ""), "portal creates an 8-character pairing code", JSON.stringify(pc.json));
    const badBranch = await portal("POST", "/api/v1/devices/pairing-codes", { name: "X", branchId: "00000000-0000-4000-8000-000000000000" });
    assert(badBranch.status === 404, "pairing code rejects a branch of another merchant");
    const anon = await client()("POST", "/api/v1/devices/pairing-codes", { name: "X" });
    assert(anon.status === 401, "pairing codes require a portal session");

    // ---------- Pair ----------
    const device = client();
    const wrong = await device("POST", "/api/v1/devices/pair", { code: "ABCD-EFGH", terminalId: `T-${stamp}` });
    assert(wrong.status === 400, "an unknown pairing code is rejected");
    const paired = await device("POST", "/api/v1/devices/pair", { code: code.toLowerCase().replace("-", " "), terminalId: `T-${stamp}`, model: "Sunmi T2" });
    const token = paired.json?.data?.token;
    const registerId = paired.json?.data?.register?.id;
    assert(paired.status === 201 && token?.startsWith("spd_") && registerId, "device pairs with the code (case and separator tolerant)", JSON.stringify(paired.json));
    assert(paired.json?.data?.register?.branchId === branchId && paired.json?.data?.register?.name === "Kasse 1", "register gets the name and branch chosen in the portal");
    const reuse = await device("POST", "/api/v1/devices/pair", { code, terminalId: `T2-${stamp}` });
    assert(reuse.status === 400, "a pairing code works only once");

    const [{ token_hash: storedHash }] = (await executeQuery(`SELECT token_hash FROM pos_device_tokens WHERE register_id = $1`, [registerId])).rows;
    assert(storedHash && storedHash.length === 64 && !storedHash.includes(token.slice(4, 20)), "only a hash of the token is stored");

    // ---------- Device API ----------
    const pos = client({ token });
    const me = await pos("GET", "/api/v1/devices/me");
    assert(me.status === 200 && me.json?.data?.register?.id === registerId && me.json?.data?.merchant?.companyName === "Kasse Test ApS", "device can read its own identity");
    const sync = await pos("GET", "/api/v1/products/sync?sinceVersion=0");
    assert(sync.status === 200, "device can pull the catalog delta", JSON.stringify(sync.json?.message));
    const hb = await pos("POST", "/api/v1/registers/heartbeat", { terminalId: "SPOOFED", status: "online", lastSyncedVersion: 3, pendingQueueCount: 0 });
    assert(hb.status === 200 && hb.json?.data?.terminalId === `T-${stamp}`, "heartbeat is pinned to the device's own terminal id", JSON.stringify(hb.json?.data?.terminalId));

    // Till sales, refunds and shift close need a cashier signed in on this till (review R1).
    const roles = await portal("GET", "/api/v1/staff/roles");
    const cashierRoleId = roles.json?.data?.find((r) => r.name === "cashier")?.id;
    const managerRoleId = roles.json?.data?.find((r) => r.name === "manager")?.id;
    await portal("POST", "/api/v1/staff", { username: `dk${stamp}`, password: "1357", roleId: cashierRoleId });
    await portal("POST", "/api/v1/staff", { username: `dm${stamp}`, password: "9753", roleId: managerRoleId });
    const cashierLogin = await pos("POST", "/api/v1/staff/sessions/login", { username: `dk${stamp}`, password: "1357" });
    const managerLogin = await pos("POST", "/api/v1/staff/sessions/login", { username: `dm${stamp}`, password: "9753" });
    const cashierSession = cashierLogin.json?.data?.session?.id;
    const managerSession = managerLogin.json?.data?.session?.id;
    assert(cashierSession && managerSession && cashierLogin.json?.data?.session?.deviceId === registerId, "cashiers sign in on the till's own register", JSON.stringify([cashierLogin.status, cashierLogin.json?.message]));

    const sale = await pos("POST", "/api/v1/transactions", {
      staffSessionId: cashierSession,
      deviceId: "00000000-0000-4000-8000-000000000000", branchId,
      lines: [{ productId: product.json.data.id, quantity: 2 }],
      payments: [{ paymentMethodCode: "CARD", amount: 50 }],
    });
    assert(sale.status === 201 && sale.json?.data?.deviceId === registerId, "device sale is recorded on its own register even if another id is sent", JSON.stringify([sale.status, sale.json?.message, sale.json?.data?.deviceId]));
    const receipt = await pos("GET", `/api/v1/transactions/${sale.json?.data?.id}/receipt`);
    assert(receipt.status === 200 && receipt.text.includes("KOPI"), "device can print a receipt copy");
    const x = await pos("GET", "/api/v1/reports/x?deviceId=web");
    assert(x.status === 200 && x.json?.data?.deviceId === registerId && x.json?.data?.saleCount === 1, "X-report from a device always covers its own register");
    const zNoSession = await pos("POST", "/api/v1/reports/z", { deviceId: null });
    assert(zNoSession.status === 403 && zNoSession.json?.errors?.[0]?.code === "STAFF_SESSION_REQUIRED", "a Z-report on the till needs a signed-in cashier", JSON.stringify(zNoSession.json));
    const z = await pos("POST", "/api/v1/reports/z", { deviceId: null, staffSessionId: managerSession });
    assert(z.status === 201 && z.json?.data?.scopeKey === registerId && z.json?.data?.zNumber === 1, "device closes the day for its own register only");

    // A merchant opts into the online-only checkout contract after its legacy day is closed.
    // Cash goes into the till's own drawer, so the till opens a shift first.
    const pilotShift = await pos("POST", "/api/v1/shifts/open", { openingFloat: 0, staffSessionId: cashierSession });
    assert(pilotShift.status === 201 && pilotShift.json?.data?.deviceId === registerId, "the till opens a shift for its cash sales", JSON.stringify([pilotShift.status, pilotShift.json?.message]));
    const oldPilot = process.env.ECR_PILOT_MERCHANT_IDS;
    process.env.ECR_PILOT_MERCHANT_IDS = me.json.data.merchant.id;
    try {
      const checkout = {
        staffSessionId: cashierSession,
        lines: [{ productId: product.json.data.id, quantity: 1 }],
        payments: [{ paymentMethodCode: "CASH", amount: 25 }],
      };
      const submit = body => pos("POST", "/api/v1/transactions", body);
      assert((await submit(checkout)).status === 400, "pilot till needs a stable checkout ID");
      const request = { ...checkout, clientTransactionId: `pilot-${stamp}` };
      assert((await submit({ ...request, payments: [{ paymentMethodCode: "CARD", amount: 25 }] })).status === 409,
        "manual card entry is not a pilot payment");
      const pair = await Promise.all([submit(request), submit(request)]);
      assert(pair.map(r => r.status).sort().join(",") === "200,201" &&
        pair[0].json.data.id === pair[1].json.data.id && pair[0].json.data.branchId === branchId,
        "parallel pilot checkouts return one branch receipt", JSON.stringify(pair.map(r => r.json?.message)));
      assert((await submit({ ...request, payments: [{ paymentMethodCode: "CASH", amount: 50 }] })).status === 409,
        "a changed cash tender cannot reuse the same checkout ID");
      for (const path of ["transactions", "z-reports"]) {
        assert((await pos("POST", "/api/v1/skat/" + path, {})).status === 409,
          "pilot blocks independent " + path);
      }
    } finally {
      if (oldPilot === undefined) delete process.env.ECR_PILOT_MERCHANT_IDS;
      else process.env.ECR_PILOT_MERCHANT_IDS = oldPilot;
    }

    // ---------- Scope limits ----------
    const blocked = [
      ["POST", "/api/v1/products", { name: "x" }],
      ["GET", "/api/v1/transactions"],
      ["POST", "/api/v1/compliance/saft-exports", {}],
      ["GET", "/api/v1/auth/me"],
      ["POST", "/api/v1/devices/pairing-codes", { name: "rogue" }],
      ["GET", "/api/v1/devices"],
      ["POST", "/api/v1/staff", { username: "x" }],
      ["GET", "/api/v1/auth/admin/unverified-merchants"],
    ];
    const blockedRes = await Promise.all(blocked.map(([m, p, b]) => pos(m, p, b)));
    assert(blockedRes.every((r) => r.status === 403), "device tokens cannot use portal-only endpoints", JSON.stringify(blockedRes.map((r, i) => `${blocked[i][1]}:${r.status}`)));

    // Shift opened on another register cannot be closed by this device
    const otherShift = await portal("POST", "/api/v1/shifts/open", { branchId, openingFloat: 100 });
    const closeOther = await pos("POST", `/api/v1/shifts/${otherShift.json?.data?.id}/close`, { closingCashCounted: 100, staffSessionId: managerSession });
    assert(otherShift.status === 201 && closeOther.status === 403, "device cannot close a shift of another register", JSON.stringify([otherShift.status, otherShift.json?.message, closeOther.status]));
    const closePilot = await pos("POST", `/api/v1/shifts/${pilotShift.json?.data?.id}/close`, { closingCashCounted: 25, staffSessionId: managerSession });
    assert(closePilot.status === 200, "the till closes the pilot shift", JSON.stringify(closePilot.json?.message));
    const openNoSession = await pos("POST", "/api/v1/shifts/open", { branchId, openingFloat: 200 });
    assert(openNoSession.status === 403 && openNoSession.json?.errors?.[0]?.code === "STAFF_SESSION_REQUIRED", "opening a shift on the till needs a signed-in cashier", JSON.stringify(openNoSession.json));
    const ownShift = await pos("POST", "/api/v1/shifts/open", { branchId, openingFloat: 200, staffSessionId: cashierSession });
    assert(ownShift.status === 201 && ownShift.json?.data?.deviceId === registerId, "device opens shifts on its own register", JSON.stringify([ownShift.status, ownShift.json?.message]));
    const closeNoSession = await pos("POST", `/api/v1/shifts/${ownShift.json?.data?.id}/close`, { closingCashCounted: 200 });
    assert(closeNoSession.status === 403 && closeNoSession.json?.errors?.[0]?.code === "STAFF_SESSION_REQUIRED", "closing a shift on the till needs a signed-in cashier", JSON.stringify(closeNoSession.json));
    const closeOwn = await pos("POST", `/api/v1/shifts/${ownShift.json?.data?.id}/close`, { closingCashCounted: 200, staffSessionId: managerSession });
    assert(closeOwn.status === 200, "device closes its own shift", JSON.stringify(closeOwn.json?.message));

    // ---------- Portal management ----------
    const list = await portal("GET", "/api/v1/devices");
    const listed = list.json?.data?.find((d) => d.registerId === registerId);
    assert(list.status === 200 && listed?.active === true && listed?.tokenPrefix === token.slice(0, 12) && !("tokenHash" in listed), "portal lists the paired device without secrets");
    const otherList = await other("GET", "/api/v1/devices");
    assert(otherList.status === 200 && !otherList.json?.data?.some((d) => d.registerId === registerId), "devices are isolated per merchant");
    const otherRevoke = await other("POST", `/api/v1/devices/${listed?.id}/revoke`);
    assert(otherRevoke.status === 404, "another merchant cannot revoke the device");

    // Re-pairing the same terminal revokes the old token
    const pc2 = await portal("POST", "/api/v1/devices/pairing-codes", { name: "Kasse 1 (ny)", branchId });
    const repaired = await device("POST", "/api/v1/devices/pair", { code: pc2.json?.data?.code, terminalId: `T-${stamp}` });
    const token2 = repaired.json?.data?.token;
    assert(repaired.status === 201 && repaired.json?.data?.register?.id === registerId, "re-pairing a terminal keeps the same register");
    const oldToken = await pos("GET", "/api/v1/devices/me");
    assert(oldToken.status === 401, "the previous token stops working after re-pairing");

    const pos2 = client({ token: token2 });
    const listed2 = (await portal("GET", "/api/v1/devices")).json?.data?.find((d) => d.registerId === registerId && d.active);
    const revoke = await portal("POST", `/api/v1/devices/${listed2?.id}/revoke`);
    assert(revoke.status === 200, "portal revokes a device");
    const afterRevoke = await pos2("GET", "/api/v1/devices/me");
    assert(afterRevoke.status === 401, "a revoked token is rejected immediately");
    const audit = await executeQuery(
      `SELECT action FROM config_audit_logs WHERE entity_type = 'pos_device' AND merchant_id = (SELECT merchant_id FROM pos_registers WHERE id = $1)`,
      [registerId]
    );
    const actions = audit.rows.map((r) => r.action);
    assert(actions.filter((a) => a === "pair").length === 2 && actions.includes("revoke"), "pairing and revocation are audit-logged", JSON.stringify(actions));

    const garbage = await client({ token: "spd_not-a-real-token" })("GET", "/api/v1/devices/me");
    assert(garbage.status === 401, "an invalid device token is rejected");
    const meNoToken = await portal("GET", "/api/v1/devices/me");
    assert(meNoToken.status === 401, "/devices/me needs a device token");

    // Expired code
    const pc3 = await portal("POST", "/api/v1/devices/pairing-codes", { name: "Kasse 2" });
    await executeQuery(`UPDATE pos_pairing_codes SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [pc3.json?.data?.id]);
    const expired = await device("POST", "/api/v1/devices/pair", { code: pc3.json?.data?.code, terminalId: `T3-${stamp}` });
    assert(expired.status === 400, "an expired pairing code is rejected");
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== DEVICE SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
