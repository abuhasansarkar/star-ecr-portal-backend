/**
 * Till basics added in migration 0027: cash in / cash out (POST/GET /shifts/:id/cash-movements) and
 * diagnostic logs from tills (POST /devices/logs, portal GET /devices/:id/logs).
 * Run against a disposable database (see package.json "test").
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { purgeOldDeviceLogs } from "../src/services/deviceLog.service.js";

const PORT = 5094;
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

/** Portal client (cookie) or till client (bearer device token, no Origin). */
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
  const password = "TillApi#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Till Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Kasse Ind Ud ApS', "addressStreet" = 'Torvet', "addressNumber" = '2',
       "postCode" = '8000', city = 'Aarhus C', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2;`,
    [cvr, email.toLowerCase()]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  const id = (await executeQuery(`SELECT id FROM "user" WHERE LOWER(email) = $1`, [email.toLowerCase()])).rows[0].id;
  return { cookie: res.headers.get("set-cookie"), id };
}

async function pairTill(portal, name, branchId, stamp) {
  const pc = await portal("POST", "/api/v1/devices/pairing-codes", { name, branchId });
  const paired = await client()("POST", "/api/v1/devices/pair", { code: pc.json?.data?.code, terminalId: `${name}-${stamp}`.replace(/\s/g, "") });
  return { token: paired.json?.data?.token, registerId: paired.json?.data?.register?.id, deviceId: paired.json?.data?.deviceId };
}

async function run() {
  console.log("=== STARTING TILL API SUITE (cash in/out, till logs) ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();

  try {
    const a = await createMerchant(`till_a_${stamp}@example.test`, String(stamp).slice(-8));
    const b = await createMerchant(`till_b_${stamp}@example.test`, String(stamp + 3).slice(-8));
    const portal = client({ cookie: a.cookie });
    const other = client({ cookie: b.cookie });

    const br = await portal("POST", "/api/v1/branches", { name: `Butik ${stamp}`, timeZone: "Europe/Copenhagen", active: true });
    const branchId = br.json?.data?.id;
    const cat = await portal("POST", "/api/v1/categories", { name: `Kaffe ${stamp}`, sequence: 1, isActive: true });
    const product = await portal("POST", "/api/v1/products", {
      categoryId: cat.json?.data?.id,
      barcode: `58${String(stamp).slice(-10)}`, name: "Latte", salePrice: "40", purchasePrice: "8", isTaxInclusive: true, isActive: true,
    });
    const productId = product.json?.data?.id;
    assert(br.status === 201 && product.status === 201, "setup: branch and product");

    const till = await pairTill(portal, "Kasse 1", branchId, stamp);
    const till2 = await pairTill(portal, "Kasse 2", branchId, stamp);
    const pos = client({ token: till.token });
    const pos2 = client({ token: till2.token });
    assert(till.token && till2.token, "setup: two tills paired");

    // Default roles: the cashier role may sell and close, but not put cash in or take it out.
    const roles = await portal("GET", "/api/v1/staff/roles");
    const roleId = (name) => roles.json?.data?.find((r) => r.name === name)?.id;
    await portal("POST", "/api/v1/staff", { username: `ck${stamp}`, password: "2468", roleId: roleId("cashier") });
    await portal("POST", "/api/v1/staff", { username: `mg${stamp}`, password: "8642", roleId: roleId("manager") });
    const cashier = (await pos("POST", "/api/v1/staff/sessions/login", { username: `ck${stamp}`, password: "2468" })).json?.data?.session?.id;
    const manager = (await pos("POST", "/api/v1/staff/sessions/login", { username: `mg${stamp}`, password: "8642" })).json?.data?.session?.id;
    assert(cashier && manager, "setup: cashier and manager signed in on the till");

    // ================= Cash in / cash out =================
    const noCashierShift = await pos("POST", "/api/v1/shifts/open", { openingFloat: 500 });
    assert(noCashierShift.status === 403 && noCashierShift.json?.errors?.[0]?.code === "STAFF_SESSION_REQUIRED", "a till opens a shift only with a signed-in cashier", String(noCashierShift.status));
    const noShiftCash = await pos("POST", "/api/v1/transactions", { staffSessionId: cashier, lines: [{ productId, quantity: 1 }], payments: [{ paymentMethodCode: "CASH", amount: 40 }] });
    assert(noShiftCash.status === 409 && noShiftCash.json?.errors?.[0]?.code === "SHIFT_REQUIRED_FOR_CASH", "a till takes cash only with an open shift", JSON.stringify([noShiftCash.status, noShiftCash.json?.message]));
    const shift = await pos("POST", "/api/v1/shifts/open", { openingFloat: 500, staffSessionId: cashier });
    const shiftId = shift.json?.data?.id;
    assert(shift.status === 201, "till opens a shift with a 500 kr float");
    const sale = await pos("POST", "/api/v1/transactions", {
      staffSessionId: cashier,
      shiftId,
      lines: [{ productId, quantity: 1 }],
      payments: [{ paymentMethodCode: "CASH", amount: 40 }],
    });
    assert(sale.status === 201, "cash sale of 40 kr on the shift", JSON.stringify(sale.json?.message));

    const moves = `/api/v1/shifts/${shiftId}/cash-movements`;
    const noSession = await pos("POST", moves, { type: "cash_in", amount: 100, reason: "Byttepenge" });
    assert(noSession.status === 403 && noSession.json?.errors?.[0]?.code === "STAFF_SESSION_REQUIRED", "till needs a signed-in cashier for cash in/out", JSON.stringify(noSession.json));
    const denied = await pos("POST", moves, { type: "cash_out", amount: 50, reason: "Indkøb", staffSessionId: cashier });
    assert(denied.status === 403, "a cashier without the cashInOut right is refused (enforced on the server)", JSON.stringify(denied.json?.message));

    const cashIn = await pos("POST", moves, { type: "cash_in", amount: "200,00", reason: "Ekstra byttepenge", clientMovementId: `in-${stamp}`, staffSessionId: manager, occurredAt: new Date().toISOString() });
    assert(cashIn.status === 201 && cashIn.json?.data?.amount === 200 && cashIn.json?.data?.deviceId === till.registerId, "manager puts 200 kr in", JSON.stringify(cashIn.json));
    assert(cashIn.json?.data?.expectedCash === 740, "expected cash after cash in = 500 + 40 + 200", String(cashIn.json?.data?.expectedCash));
    const replay = await pos("POST", moves, { type: "cash_in", amount: 200, reason: "Ekstra byttepenge", clientMovementId: `in-${stamp}`, staffSessionId: manager });
    assert(replay.status === 200 && replay.json?.data?.idempotentReplay === true && replay.json?.data?.id === cashIn.json?.data?.id, "a resend with the same clientMovementId returns the first one", JSON.stringify(replay.json?.data));
    const clash = await pos("POST", moves, { type: "cash_in", amount: 300, reason: "x", clientMovementId: `in-${stamp}`, staffSessionId: manager });
    assert(clash.status === 409, "the same clientMovementId with another amount is refused");
    const cashOut = await pos("POST", moves, { type: "cash_out", amount: 150, reason: "Bankindsættelse", clientMovementId: `out-${stamp}`, staffSessionId: manager });
    assert(cashOut.status === 201 && cashOut.json?.data?.expectedCash === 590, "manager takes 150 kr out; expected cash 590", JSON.stringify(cashOut.json?.data));

    const zero = await pos("POST", moves, { type: "cash_out", amount: 0, reason: "x", staffSessionId: manager });
    const badType = await pos("POST", moves, { type: "drop", amount: 10, reason: "x", staffSessionId: manager });
    const noReason = await pos("POST", moves, { type: "cash_in", amount: 10, reason: " ", staffSessionId: manager });
    const future = await pos("POST", moves, { type: "cash_in", amount: 10, reason: "x", occurredAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), staffSessionId: manager });
    assert([zero, badType, noReason, future].every((r) => r.status === 400), "zero amount, unknown type, empty reason and a future time are rejected", JSON.stringify([zero, badType, noReason, future].map((r) => r.status)));

    const otherTill = await pos2("POST", moves, { type: "cash_in", amount: 10, reason: "x", staffSessionId: manager });
    assert(otherTill.status === 403 || otherTill.status === 404, "another till cannot use this drawer", String(otherTill.status));
    const otherMerchant = await other("GET", moves);
    assert(otherMerchant.status === 404, "another merchant cannot see the movements");

    const listed = await pos("GET", moves);
    assert(
      listed.status === 200 && listed.json?.data?.items?.length === 2 && listed.json?.data?.cashIn === 200 && listed.json?.data?.cashOut === 150 && listed.json?.data?.expectedCash === 590,
      "till lists the shift's movements with totals",
      JSON.stringify(listed.json?.data)
    );
    const shifts = await portal("GET", "/api/v1/shifts");
    const row = shifts.json?.data?.find((s) => s.id === shiftId);
    assert(row?.expectedCash === 590 && row?.cashIn === 200 && row?.cashOut === 150, "portal shift list shows cash in/out and the right expected cash", JSON.stringify(row));

    const x = await pos("GET", "/api/v1/reports/x");
    assert(x.status === 200 && x.json?.data?.cashIn === 200 && x.json?.data?.cashOut === 150 && x.json?.data?.cashMovementCount === 2, "X-report shows cash in/out", JSON.stringify([x.json?.data?.cashIn, x.json?.data?.cashOut]));

    const close = await pos("POST", `/api/v1/shifts/${shiftId}/close`, { closingCashCounted: 590, staffSessionId: manager });
    assert(close.status === 200 && close.json?.data?.cashDifference === 0 && close.json?.data?.expectedCash === 590, "closing with 590 kr counted gives no difference", JSON.stringify(close.json?.data));
    const afterClose = await pos("POST", moves, { type: "cash_in", amount: 10, reason: "x", staffSessionId: manager });
    assert(afterClose.status === 409, "no cash in/out on a closed shift");
    const lateReplay = await pos("POST", moves, { type: "cash_out", amount: 150, reason: "Bankindsættelse", clientMovementId: `out-${stamp}`, staffSessionId: manager });
    assert(lateReplay.status === 200 && lateReplay.json?.data?.idempotentReplay === true, "a late resend after closing still gets the original answer");

    const zNoCashier = await pos("POST", "/api/v1/reports/z", {});
    assert(zNoCashier.status === 403, "a till makes a Z-report only with a signed-in cashier", String(zNoCashier.status));
    const z1 = await pos("POST", "/api/v1/reports/z", { staffSessionId: manager });
    assert(z1.status === 201 && z1.json?.data?.cashIn === 200 && z1.json?.data?.cashOut === 150 && z1.json?.data?.cashMovementCount === 2, "Z-report includes cash in/out", JSON.stringify(z1.json?.data && [z1.json.data.cashIn, z1.json.data.cashOut]));
    const html = await portal("GET", `/api/v1/reports/z/${z1.json?.data?.id}?format=html`);
    assert(html.status === 200 && html.text.includes("Kontant ind") && html.text.includes("200,00"), "printed Z-report shows cash in/out");

    // Next period: only the new movement.
    const shift2 = (await pos("POST", "/api/v1/shifts/open", { openingFloat: 0, staffSessionId: manager })).json?.data?.id;
    await pos("POST", `/api/v1/shifts/${shift2}/cash-movements`, { type: "cash_in", amount: 50, reason: "Byttepenge", staffSessionId: manager });
    // A movement on another register must not land on this register's Z-report.
    const manager2 = (await pos2("POST", "/api/v1/staff/sessions/login", { username: `mg${stamp}`, password: "8642" })).json?.data?.session?.id;
    const shiftOther = (await pos2("POST", "/api/v1/shifts/open", { openingFloat: 0, staffSessionId: manager2 })).json?.data?.id;
    // A till books only on its own register's drawer.
    const foreign = await pos("POST", "/api/v1/transactions", { staffSessionId: manager, shiftId: shiftOther, lines: [{ productId, quantity: 1 }], payments: [{ paymentMethodCode: "CASH", amount: 40 }] });
    assert(foreign.status === 409, "a till cannot book a sale on another register's shift", JSON.stringify([foreign.status, foreign.json?.message]));
    const pinned = await pos("POST", "/api/v1/transactions", { staffSessionId: manager, lines: [{ productId, quantity: 2 }], payments: [{ paymentMethodCode: "CASH", amount: 80 }] });
    assert(pinned.status === 201 && pinned.json?.data?.shiftId === shift2, "a till sale without shiftId lands on the register's open shift", JSON.stringify([pinned.status, pinned.json?.data?.shiftId]));
    const tiny = await pos("POST", "/api/v1/transactions", { staffSessionId: manager, lines: [{ productId, quantity: 0.0001 }], payments: [{ paymentMethodCode: "CASH", amount: 1 }] });
    assert(tiny.status === 400, "a quantity with more than 3 decimals (which would round to 0) is refused", String(tiny.status));
    const pinnedLine = pinned.json?.data?.lines?.[0]?.id;
    const toCard = await pos("POST", `/api/v1/transactions/${pinned.json?.data?.id}/refund`, { staffSessionId: manager, lines: [{ lineId: pinnedLine, quantity: 1 }], refundPaymentMethodCode: "CARD" });
    assert(toCard.status === 400, "a cash sale cannot be refunded to a card", JSON.stringify([toCard.status, toCard.json?.message]));
    const cashBack = await pos("POST", `/api/v1/transactions/${pinned.json?.data?.id}/refund`, { staffSessionId: manager, lines: [{ lineId: pinnedLine, quantity: 1 }] });
    assert(cashBack.status === 201 && cashBack.json?.data?.shiftId === shift2, "a till refund is paid from its own open drawer", JSON.stringify([cashBack.status, cashBack.json?.data?.shiftId]));
    const onTill2 = await pos2("POST", `/api/v1/shifts/${shiftOther}/cash-movements`, { type: "cash_out", amount: 30, reason: "Indkøb", staffSessionId: manager2 });
    assert(onTill2.status === 201, "second till records its own cash out", JSON.stringify(onTill2.json?.message));
    const z2 = await pos("POST", "/api/v1/reports/z", { staffSessionId: manager });
    assert(z2.status === 201 && z2.json?.data?.cashIn === 50 && z2.json?.data?.cashOut === 0 && z2.json?.data?.cashMovementCount === 1, "next Z-report counts only movements since the previous one, on its own register", JSON.stringify(z2.json?.data && [z2.json.data.cashIn, z2.json.data.cashOut]));

    // Portal (owner) on a shift opened in the portal: no till, no cashier.
    const webShift = (await portal("POST", "/api/v1/shifts/open", { branchId, openingFloat: 100 })).json?.data?.id;
    const webMove = await portal("POST", `/api/v1/shifts/${webShift}/cash-movements`, { type: "cash_out", amount: 20, reason: "Frimærker" });
    assert(webMove.status === 201 && webMove.json?.data?.deviceId === null && webMove.json?.data?.staffUserId === null && webMove.json?.data?.expectedCash === 80, "owner records a cash out in the portal", JSON.stringify(webMove.json?.data));
    const webZ = await portal("POST", "/api/v1/reports/z", {});
    assert(webZ.status === 201 && webZ.json?.data?.cashOut === 20, "portal Z-report includes the portal cash out", JSON.stringify(webZ.json?.data?.cashOut));

    const verifyZ = await portal("GET", "/api/v1/reports/z/verify");
    assert(verifyZ.status === 200 && JSON.stringify(verifyZ.json?.data).includes("true") && !JSON.stringify(verifyZ.json?.data).match(/"valid":false|"ok":false/), "Z-report chains still verify", JSON.stringify(verifyZ.json?.data).slice(0, 300));
    const journal = await executeQuery(`SELECT event_type, data FROM electronic_journal_events WHERE merchant_id = $1 AND event_type IN ('CASH_IN','CASH_OUT') ORDER BY chain_seq`, [a.id]);
    assert(journal.rows.length === 5 && journal.rows[0].event_type === "CASH_IN" && JSON.parse(journal.rows[0].data).reason === "Ekstra byttepenge", "every movement is in the electronic journal", JSON.stringify(journal.rows.map((r) => r.event_type)));
    const verifyJournal = await portal("GET", "/api/v1/compliance/journal/verify");
    assert(verifyJournal.status === 200 && !JSON.stringify(verifyJournal.json?.data).match(/"valid":false|"ok":false/), "journal chain still verifies", JSON.stringify(verifyJournal.json?.data).slice(0, 200));
    const numbers = (await executeQuery(`SELECT movement_number FROM cash_movements WHERE merchant_id = $1 ORDER BY movement_number`, [a.id])).rows.map((r) => r.movement_number);
    assert(JSON.stringify(numbers) === JSON.stringify([1, 2, 3, 4, 5]), "movements are numbered without gaps", JSON.stringify(numbers));
    let blocked = false;
    try {
      await executeQuery(`UPDATE cash_movements SET amount_ore = 1 WHERE merchant_id = $1`, [a.id]);
    } catch (error) {
      blocked = /append-only/.test(error.message);
    }
    assert(blocked, "cash movements cannot be changed afterwards (append-only)");
    // Someone with database access changes the cash figure on a Z-report: the chain check must notice.
    const dbClient = await pool.connect();
    try {
      await dbClient.query("SET session_replication_role = replica");
      const changed = await dbClient.query("UPDATE z_reports SET cash_in_ore = cash_in_ore + 100 WHERE id = $1", [z1.json?.data?.id]);
      await dbClient.query("SET session_replication_role = origin");
      const tampered = await portal("GET", "/api/v1/reports/z/verify");
      assert(changed.rowCount === 1 && tampered.json?.data?.valid === false, "a changed cash in/out figure breaks the Z-report chain", JSON.stringify(tampered.json?.data).slice(0, 200));
    } finally {
      dbClient.release();
    }

    // ================= Till logs =================
    const now = new Date().toISOString();
    const sent = await pos("POST", "/api/v1/devices/logs", {
      entries: [
        { clientLogId: `l1-${stamp}`, level: "error", tag: "printer", message: "Printer offline", context: { code: 42 }, appVersion: "1.4.0", loggedAt: now },
        { clientLogId: `l2-${stamp}`, level: "info", tag: "sync", message: "Synced 12 products", loggedAt: now },
        { level: "warn", message: `Battery low${String.fromCharCode(0)} 9%`, loggedAt: now },
      ],
    });
    assert(sent.status === 201 && sent.json?.data?.stored === 3, "till sends a batch of log lines", JSON.stringify(sent.json));
    const resent = await pos("POST", "/api/v1/devices/logs", {
      entries: [
        { clientLogId: `l1-${stamp}`, level: "error", message: "Printer offline", loggedAt: now },
        { clientLogId: `l2-${stamp}`, level: "info", message: "Synced 12 products", loggedAt: now },
      ],
    });
    assert(resent.status === 201 && resent.json?.data?.stored === 0 && resent.json?.data?.duplicates === 2, "a resent batch is not stored twice", JSON.stringify(resent.json?.data));
    const tooMany = await pos("POST", "/api/v1/devices/logs", { entries: Array.from({ length: 201 }, () => ({ level: "info", message: "x", loggedAt: now })) });
    const badLevel = await pos("POST", "/api/v1/devices/logs", { entries: [{ level: "fatal", message: "x", loggedAt: now }] });
    const bigContext = await pos("POST", "/api/v1/devices/logs", { entries: [{ level: "info", message: "x", context: { blob: "y".repeat(5000) }, loggedAt: now }] });
    const empty = await pos("POST", "/api/v1/devices/logs", { entries: [] });
    assert([tooMany, badLevel, bigContext, empty].every((r) => r.status === 400), "too many lines, unknown level, large context and an empty batch are rejected", JSON.stringify([tooMany, badLevel, bigContext, empty].map((r) => r.status)));
    const fromPortal = await portal("POST", "/api/v1/devices/logs", { entries: [{ level: "info", message: "x", loggedAt: now }] });
    assert(fromPortal.status === 403, "only a paired till can send logs", String(fromPortal.status));

    const logs = await portal("GET", `/api/v1/devices/${till.deviceId}/logs`);
    assert(logs.status === 200 && logs.json?.data?.total === 3 && logs.json?.data?.items?.some((l) => l.message === "Battery low 9%"), "portal reads the till's logs (null character removed)", JSON.stringify(logs.json?.data?.items?.map((l) => l.message)));
    const errorsOnly = await portal("GET", `/api/v1/devices/${till.deviceId}/logs?level=error&search=printer`);
    assert(errorsOnly.json?.data?.total === 1 && errorsOnly.json?.data?.items?.[0]?.context?.code === 42, "logs filter by level and text", JSON.stringify(errorsOnly.json?.data));
    const till2Logs = await portal("GET", `/api/v1/devices/${till2.deviceId}/logs`);
    assert(till2Logs.json?.data?.total === 0, "each till has its own logs");
    const otherLogs = await other("GET", `/api/v1/devices/${till.deviceId}/logs`);
    assert(otherLogs.status === 404, "another merchant cannot read the logs");
    const tillReads = await pos("GET", `/api/v1/devices/${till.deviceId}/logs`);
    assert(tillReads.status === 403, "a till cannot read logs (portal only)");

    await executeQuery(`UPDATE device_logs SET received_at = NOW() - INTERVAL '31 days' WHERE register_id = $1 AND level = 'info'`, [till.registerId]);
    await purgeOldDeviceLogs();
    const kept = (await executeQuery(`SELECT level FROM device_logs WHERE register_id = $1 ORDER BY level`, [till.registerId])).rows.map((r) => r.level);
    assert(JSON.stringify(kept) === JSON.stringify(["error", "warn"]), "logs older than 30 days are deleted", JSON.stringify(kept));

    await portal("POST", `/api/v1/devices/${till.deviceId}/revoke`, {});
    const revoked = await pos("POST", "/api/v1/devices/logs", { entries: [{ level: "info", message: "x", loggedAt: now }] });
    assert(revoked.status === 401, "a revoked till cannot send logs");
  } catch (error) {
    console.error("Suite crashed:", error);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`\n=== TILL API SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
