/**
 * Review phase 4 suite: team two-factor rule (S2), 12-hour portal session (S3), cashier branch rule
 * (R6), weak PINs (S5), quiet paired devices (S6), portal test logins in the journal (F6), terms
 * acceptance at signup (C2) and the customer data download (C3).
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { runNotificationChecks } from "../src/services/notification.service.js";
import { assertSafeXlsxArchive } from "../src/utils/spreadsheet.js";
import ExcelJS from "exceljs";

const PORT = 5081;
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
const j = (r) => JSON.stringify([r.status, r.json?.message, r.json?.errors]);

function client(cookie, token) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
  const body = await res.clone().json().catch(() => null);
  return { status: res.status, cookie: res.headers.get("set-cookie"), userId: body?.user?.id };
}

async function createOwner(email, cvr) {
  const password = "ReviewOwner#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Review Ejer" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Fire ApS', "addressStreet" = 'Algade', "addressNumber" = '4',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2;`,
    [cvr, email.toLowerCase()]
  );
  return signIn(email, password);
}

const tokenOf = (devLink) => new URL(devLink).searchParams.get("token");

async function run() {
  console.log("=== STARTING REVIEW PHASE 4 SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const anon = client();

  try {
    const ownerLogin = await createOwner(`rev4_o_${stamp}@example.test`, String(stamp + 41).slice(-8));
    const owner = client(ownerLogin.cookie);
    const merchantId = ownerLogin.userId;

    // ================= S3: 12-hour portal session =================
    const maxAge = Number(/better-auth\.session_token=[^;]*;[^,]*?Max-Age=(\d+)/i.exec(ownerLogin.cookie || "")?.[1]);
    assert(maxAge === 12 * 60 * 60, "S3: a portal sign-in lasts 12 hours, not 7 days", ownerLogin.cookie);
    const [{ hours }] = (await executeQuery(`SELECT EXTRACT(EPOCH FROM ("expiresAt" - NOW())) / 3600 AS hours FROM session WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 1`, [merchantId])).rows;
    assert(Number(hours) > 11.9 && Number(hours) <= 12, "S3: the stored session ends 12 hours after sign-in", String(hours));

    // ================= C2: terms at signup =================
    const noTerms = await anon("POST", "/api/v1/auth/signup-merchant", { email: `rev4_t_${stamp}@example.test`, password: "Merchant#2026x", name: "Ny Kunde", cvr: "00000000", companyName: "X" });
    assert(noTerms.status === 400 && JSON.stringify(noTerms.json?.errors || "").includes("acceptedTerms"), "C2: signup without accepting the terms is refused", j(noTerms));

    // ================= S2: two-factor rule for the team =================
    const mgrEmail = `rev4_m_${stamp}@example.test`;
    const inv = await owner("POST", "/api/v1/team/invitations", { email: mgrEmail, name: "Mia Leder", role: "manager" });
    await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(inv.json?.data?.devLink), name: "Mia Leder", password: "Manager#Pass2026" });
    const mgrLogin = await signIn(mgrEmail, "Manager#Pass2026");
    const mgr = client(mgrLogin.cookie);
    assert(mgrLogin.status === 200 && (await mgr("GET", "/api/v1/products")).status === 200, "setup: a manager works normally while the rule is off");
    const ruleOn = await owner("PATCH", "/api/v1/settings/merchant", { requireTeam2fa: true });
    assert(ruleOn.status === 200 && ruleOn.json?.data?.requireTeam2fa === true, "S2: the owner turns on the two-factor rule", j(ruleOn));
    const blocked = await mgr("GET", "/api/v1/products");
    assert(blocked.status === 403 && blocked.json?.errors?.[0]?.code === "TEAM_2FA_REQUIRED", "S2: a team member without two-factor is stopped", j(blocked));
    const me = await mgr("GET", "/api/v1/auth/me");
    assert(me.status === 200 && me.json?.data?.user?.twoFactorSetupRequired === true, "S2: they can still load their profile, which says setup is required", j(me));
    await executeQuery(`UPDATE "user" SET "twoFactorEnabled" = true WHERE id = $1`, [mgrLogin.userId]);
    const after = await mgr("GET", "/api/v1/products");
    const meAfter = await mgr("GET", "/api/v1/auth/me");
    assert(after.status === 200 && meAfter.json?.data?.user?.twoFactorSetupRequired === false, "S2: with two-factor on, the portal opens again", j(after));
    const mgrTurnsOff = await mgr("PATCH", "/api/v1/settings/merchant", { requireTeam2fa: false });
    assert(mgrTurnsOff.status === 403, "S2: a manager cannot switch the rule off", j(mgrTurnsOff));
    const ownerOwn = await owner("GET", "/api/v1/products");
    assert(ownerOwn.status === 200, "S2: the rule does not lock out the owner");
    await owner("PATCH", "/api/v1/settings/merchant", { requireTeam2fa: false });

    // ================= S5: weak PINs =================
    const roles = await owner("GET", "/api/v1/staff/roles");
    const cashierRoleId = roles.json?.data?.find((r) => r.name === "cashier")?.id;
    const weak = await Promise.all(["1234", "0000", "4321", "98765", "2580"].map((pin, i) => owner("POST", "/api/v1/staff", { username: `w${i}${stamp}`, password: pin, roleId: cashierRoleId })));
    assert(weak.every((r) => r.status === 400), "S5: easy PINs (1234, 0000, 4321, 98765, 2580) are refused", JSON.stringify(weak.map((r) => r.status)));

    // ================= R6: cashiers only on their own branch =================
    const branchA = await owner("POST", "/api/v1/branches", { name: `Nord ${stamp}` });
    const branchB = await owner("POST", "/api/v1/branches", { name: `Syd ${stamp}` });
    const staff = await owner("POST", "/api/v1/staff", { username: `nord${stamp}`, password: "3816", roleId: cashierRoleId, branchId: branchA.json?.data?.id });
    assert(staff.status === 201, "S5: an ordinary PIN is accepted", j(staff));
    const weakEdit = await owner("PATCH", `/api/v1/staff/${staff.json?.data?.id}`, { password: "1111" });
    assert(weakEdit.status === 400, "S5: an easy PIN is refused on edit too", j(weakEdit));
    const pc = await owner("POST", "/api/v1/devices/pairing-codes", { name: "Syd kasse", branchId: branchB.json?.data?.id });
    const paired = await anon("POST", "/api/v1/devices/pair", { code: pc.json?.data?.code, terminalId: `R4-${stamp}` });
    const till = client(null, paired.json?.data?.token);
    const warnOnly = await till("POST", "/api/v1/staff/sessions/login", { username: `nord${stamp}`, password: "3816" });
    assert(warnOnly.status === 200 && warnOnly.json?.data?.warnings?.includes("REGISTER_OTHER_BRANCH"), "R6: by default another branch's register only gives a warning", j(warnOnly));
    await owner("PATCH", "/api/v1/settings/merchant", { blockOtherBranchLogin: true });
    const refused = await till("POST", "/api/v1/staff/sessions/login", { username: `nord${stamp}`, password: "3816" });
    assert(refused.status === 403 && refused.json?.errors?.[0]?.code === "STAFF_OTHER_BRANCH", "R6: with the setting on, the login is refused", j(refused));
    await owner("PATCH", "/api/v1/settings/merchant", { blockOtherBranchLogin: false });

    // ================= F6: portal test logins are marked in the journal =================
    const portalLogin = await owner("POST", "/api/v1/staff/sessions/login", { username: `nord${stamp}`, password: "3816" });
    const sessionId = portalLogin.json?.data?.session?.id;
    const rows = (await executeQuery(`SELECT event_type, data FROM electronic_journal_events WHERE staff_session_id IN ($1, $2) ORDER BY id`, [sessionId, warnOnly.json?.data?.session?.id])).rows;
    const sources = rows.map((r) => `${r.event_type}:${JSON.parse(r.data || "{}").source}`);
    assert(sources.includes("STAFF_LOGIN:portal") && sources.includes("STAFF_LOGIN:till"), "F6: the journal tells a portal test login from a till login", JSON.stringify(sources));

    // ================= S6: quiet paired devices =================
    await executeQuery(`UPDATE pos_device_tokens SET last_used_at = NOW() - INTERVAL '31 days' WHERE merchant_id = $1`, [merchantId]);
    await runNotificationChecks(merchantId, { force: true });
    const notes = await owner("GET", "/api/v1/notifications?limit=50");
    const quiet = notes.json?.data?.items?.find((n) => n.type === "device_inactive");
    assert(quiet && quiet.data?.name === "Syd kasse", "S6: the owner is told about a device unused for 30 days", j(notes));
    await runNotificationChecks(merchantId, { force: true });
    const notes2 = await owner("GET", "/api/v1/notifications?limit=50");
    assert(notes2.json?.data?.items?.filter((n) => n.type === "device_inactive").length === 1, "S6: the alert is not repeated for the same quiet period");

    // ================= C3: customer data download =================
    const kunde = await owner("POST", "/api/v1/customers", { name: "Data Kunde", email: `kunde_${stamp}@example.test`, marketingConsent: true });
    const sale = await owner("POST", "/api/v1/transactions", {
      customerId: kunde.json?.data?.id,
      lines: [{ productName: "Kage", quantity: 2, unitPrice: 20, vatRate: 25, isTaxInclusive: true }],
      payments: [{ paymentMethodCode: "CASH", amount: 40 }],
    });
    assert(sale.status === 201, "setup: a sale to the customer", j(sale));
    const data = await owner("GET", `/api/v1/customers/${kunde.json?.data?.id}/export`);
    const d = data.json?.data;
    assert(
      data.status === 200 && d?.customer?.email === `kunde_${stamp}@example.test` && d?.customer?.marketingConsent === true && d?.purchases?.[0]?.lines?.[0]?.product === "Kage" && d?.purchases?.[0]?.lines?.[0]?.quantity === 2,
      "C3: the download holds the profile, consent and purchases with their lines",
      j(data)
    );
    assert(Array.isArray(d?.pointsHistory), "C3: the download holds the points history");
    const exportAudit = await executeQuery(`SELECT 1 FROM config_audit_logs WHERE entity_type = 'customer' AND entity_id = $1 AND action = 'export'`, [kunde.json?.data?.id]);
    assert(exportAudit.rows.length === 1, "C3: the download is written to the activity log");
    const tillExport = await till("GET", `/api/v1/customers/${kunde.json?.data?.id}/export`);
    assert(tillExport.status === 403, "C3: a till cannot download customer data", j(tillExport));

    // ================= O4: Excel imports cannot unpack into gigabytes =================
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Varer").addRow(["Navn", "Pris"]);
    const xlsx = Buffer.from(await wb.xlsx.writeBuffer());
    let okXlsx = true;
    try {
      assertSafeXlsxArchive(xlsx);
    } catch {
      okXlsx = false;
    }
    const bomb = Buffer.from(xlsx);
    for (let i = bomb.length - 22; i >= 0; i--) {
      if (bomb.readUInt32LE(i) === 0x06054b50) {
        bomb.writeUInt32LE(60 * 1024 * 1024, bomb.readUInt32LE(i + 16) + 24);
        break;
      }
    }
    const refusal = (buf) => {
      try {
        assertSafeXlsxArchive(buf);
        return null;
      } catch (e) {
        return e.statusCode;
      }
    };
    assert(okXlsx && refusal(bomb) === 400 && refusal(Buffer.from("plain text, not a workbook")) === 400, "O4: a normal workbook passes; one that unpacks past 50 MB or is not a zip is refused");
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== REVIEW PHASE 4 SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
