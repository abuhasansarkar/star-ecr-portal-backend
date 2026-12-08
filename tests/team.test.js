/**
 * Phase 3 suite, part 5: team accounts (invite, accept, roles, removal, audit attribution).
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { runJobsOnce } from "../src/jobs/scheduler.js";

const PORT = 5073;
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
  const body = await res.clone().json().catch(() => null);
  return { status: res.status, cookie: res.headers.get("set-cookie"), userId: body?.user?.id };
}

async function createOwner(email, cvr) {
  const password = "TeamOwner#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Ejer Person" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Hold ApS', "addressStreet" = 'Algade', "addressNumber" = '4',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2;`,
    [cvr, email.toLowerCase()]
  );
  return (await signIn(email, password)).cookie;
}

const tokenOf = (devLink) => new URL(devLink).searchParams.get("token");

async function run() {
  console.log("=== STARTING TEAM ACCOUNTS SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const anon = client();

  try {
    const owner = client(await createOwner(`team_o_${stamp}@example.test`, String(stamp + 19).slice(-8)));
    const otherOwner = client(await createOwner(`team_x_${stamp}@example.test`, String(stamp + 23).slice(-8)));
    const cat = await owner("POST", "/api/v1/categories", { name: `Kat ${stamp}`, sequence: 1, isActive: true });
    const product = await owner("POST", "/api/v1/products", { barcode: `61${String(stamp).slice(-10)}`, name: "Kaffe", salePrice: "30", purchasePrice: "5", categoryId: cat.json?.data?.id, isTaxInclusive: true, isActive: true });
    assert(product.status === 201, "setup: owner with a product");

    // ---------- Invite ----------
    const mgrEmail = `team_m_${stamp}@example.test`;
    const accEmail = `team_a_${stamp}@example.test`;
    const inv1 = await owner("POST", "/api/v1/team/invitations", { email: mgrEmail.toUpperCase(), name: "Test Person", role: "manager" });
    assert(inv1.status === 201 && inv1.json?.data?.email === mgrEmail && inv1.json?.data?.devLink?.includes("/accept-invite?token="), "owner invites a manager (email normalised, dev link without a mail server)", JSON.stringify(inv1.json));
    const inv2 = await owner("POST", "/api/v1/team/invitations", { email: accEmail, name: "Test Person", role: "accountant" });
    const badRole = await owner("POST", "/api/v1/team/invitations", { email: `x_${stamp}@example.test`, name: "Test Person", role: "admin" });
    const existingEmail = await owner("POST", "/api/v1/team/invitations", { email: `team_x_${stamp}@example.test`, name: "Test Person", role: "manager" });
    assert(inv2.status === 201 && badRole.status === 400 && existingEmail.status === 409, "roles are validated and existing accounts cannot be invited");
    const stored = await executeQuery(`SELECT token_hash FROM team_invitations WHERE id = $1`, [inv1.json.data.id]);
    assert(stored.rows[0]?.token_hash?.length === 64 && !stored.rows[0].token_hash.includes(tokenOf(inv1.json.data.devLink)), "only a hash of the invitation token is stored");

    // ---------- Lookup & accept ----------
    const look = await anon("GET", `/api/v1/team/invitations/lookup?token=${encodeURIComponent(tokenOf(inv1.json.data.devLink))}`);
    assert(look.status === 200 && look.json?.data?.companyName === "Hold ApS" && look.json?.data?.role === "manager", "invitee can see company and role from the link");
    const weak = await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(inv1.json.data.devLink), name: "Mette Leder", password: "short" });
    assert(weak.status === 400, "a weak password is rejected");
    const mgrPassword = "Manager#Pass2026";
    const accept = await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(inv1.json.data.devLink), name: "Mette Leder", password: mgrPassword });
    assert(accept.status === 201 && accept.json?.data?.role === "manager", "invitee accepts and creates a login", JSON.stringify(accept.json));
    const again = await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(inv1.json.data.devLink), name: "Second Try", password: mgrPassword });
    assert(again.status === 410, "an invitation works only once", JSON.stringify([again.status, again.json?.message]));
    const accPassword = "Account#Pass2026";
    await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(inv2.json.data.devLink), name: "Bo Bogholder", password: accPassword });

    const mgrLogin = await signIn(mgrEmail, mgrPassword);
    const mgr = client(mgrLogin.cookie);
    const acc = client((await signIn(accEmail, accPassword)).cookie);
    const me = await mgr("GET", "/api/v1/auth/me");
    const u = me.json?.data?.user;
    assert(mgrLogin.status === 200 && u?.email === mgrEmail && u?.teamRole === "manager" && u?.cvr === String(stamp + 19).slice(-8) && u?.companyName === "Hold ApS", "manager signs in with their own login and sees the company", JSON.stringify(u));

    // ---------- Manager rights ----------
    const mgrProducts = await mgr("GET", "/api/v1/products");
    assert(mgrProducts.status === 200 && mgrProducts.json?.data?.items?.some((p) => p.id === product.json.data.id), "manager works on the merchant's catalog");
    const mgrSale = await mgr("POST", "/api/v1/transactions", { lines: [{ productId: product.json.data.id, quantity: 1 }], payments: [{ paymentMethodCode: "CARD", amount: 30 }] });
    assert(mgrSale.status === 201, "manager records a sale for the merchant", JSON.stringify(mgrSale.json?.message));
    const mgrEdit = await mgr("PATCH", `/api/v1/products/${product.json.data.id}`, { salePrice: "32", version: product.json.data.version });
    assert(mgrEdit.status === 200, "manager edits a product", JSON.stringify(mgrEdit.json?.message));
    const audit = await executeQuery(
      `SELECT actor_user_id, merchant_id FROM config_audit_logs WHERE entity_type = 'product' AND entity_id = $1 ORDER BY id DESC LIMIT 1`,
      [product.json.data.id]
    );
    assert(audit.rows[0]?.actor_user_id === u?.id && audit.rows[0]?.merchant_id !== u?.id, "the audit log names the manager, not the owner", JSON.stringify(audit.rows[0]));
    const mgrBlocked = await Promise.all([
      mgr("GET", "/api/v1/team"),
      mgr("POST", "/api/v1/team/invitations", { email: `y_${stamp}@example.test`, name: "Test Person", role: "manager" }),
      mgr("PATCH", "/api/v1/auth/me", { name: "Hijack" }),
      mgr("POST", "/api/v1/auth/cvr-verification/send"),
    ]);
    assert(mgrBlocked.every((r) => r.status === 403), "manager cannot manage the team, the owner profile or CVR verification", JSON.stringify(mgrBlocked.map((r) => r.status)));

    // ---------- Accountant rights ----------
    const accReads = await Promise.all([
      acc("GET", "/api/v1/transactions"),
      acc("GET", `/api/v1/reports/vat?from=2026-01-01&to=2026-12-31`),
      acc("GET", "/api/v1/compliance/journal"),
    ]);
    assert(accReads.every((r) => r.status === 200), "accountant reads sales, reports and the journal", JSON.stringify(accReads.map((r) => r.status)));
    const accSaft = await acc("POST", "/api/v1/compliance/saft-exports", { exportType: "PERIODIC", periodStart: "2026-01-01T00:00:00.000Z", periodEnd: "2026-12-31T23:59:59.000Z" });
    assert(accSaft.status === 201, "accountant can generate a SAF-T export", JSON.stringify(accSaft.json?.message));
    const accWrites = await Promise.all([
      acc("POST", "/api/v1/transactions", { lines: [{ productId: product.json.data.id, quantity: 1 }], payments: [{ paymentMethodCode: "CARD", amount: 30 }] }),
      acc("PATCH", `/api/v1/products/${product.json.data.id}`, { salePrice: "1" }),
      acc("POST", `/api/v1/transactions/${mgrSale.json?.data?.id}/refund`, {}),
      acc("POST", "/api/v1/reports/z", { deviceId: null }),
    ]);
    assert(accWrites.every((r) => r.status === 403), "accountant cannot sell, refund, edit or close the day", JSON.stringify(accWrites.map((r) => r.status)));

    // ---------- Isolation ----------
    const foreign = await otherOwner("GET", "/api/v1/team");
    assert(foreign.status === 200 && foreign.json?.data?.members?.length === 0, "another merchant does not see this team");
    const team = await owner("GET", "/api/v1/team");
    const mgrMember = team.json?.data?.members?.find((m) => m.email === mgrEmail);
    assert(team.json?.data?.members?.length === 2 && team.json?.data?.invitations?.length === 0, "owner sees two members and no pending invitations");
    const crossRemove = await otherOwner("POST", `/api/v1/team/members/${mgrMember?.id}/remove`);
    assert(crossRemove.status === 404, "another merchant cannot remove the member");

    // ---------- Role change & removal ----------
    const demote = await owner("PATCH", `/api/v1/team/members/${mgrMember?.id}`, { role: "accountant" });
    const demotedEdit = await mgr("PATCH", `/api/v1/products/${product.json.data.id}`, { salePrice: "33" });
    assert(demote.status === 200 && demotedEdit.status === 403, "a role change takes effect on the next request");
    const remove = await owner("POST", `/api/v1/team/members/${mgrMember?.id}/remove`);
    const afterRemove = await mgr("GET", "/api/v1/products");
    assert(remove.status === 200 && afterRemove.status === 401, "removing a member ends their sessions immediately", JSON.stringify(afterRemove.status));
    const reLogin = await signIn(mgrEmail, mgrPassword);
    const reMe = await client(reLogin.cookie)("GET", "/api/v1/products");
    assert(reMe.status === 403, "a removed member can no longer reach the company's data");

    // ---------- Revoke a pending invitation ----------
    const inv3 = await owner("POST", "/api/v1/team/invitations", { email: `team_r_${stamp}@example.test`, name: "Test Person", role: "accountant" });
    const revoke = await owner("POST", `/api/v1/team/invitations/${inv3.json?.data?.id}/revoke`);
    const useRevoked = await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(inv3.json.data.devLink), name: "Revoked", password: accPassword });
    assert(revoke.status === 200 && useRevoked.status === 410, "a withdrawn invitation cannot be used");
    const inv4 = await owner("POST", "/api/v1/team/invitations", { email: `team_e_${stamp}@example.test`, name: "Test Person", role: "accountant" });
    await executeQuery(`UPDATE team_invitations SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [inv4.json?.data?.id]);
    const expired = await anon("GET", `/api/v1/team/invitations/lookup?token=${encodeURIComponent(tokenOf(inv4.json.data.devLink))}`);
    assert(expired.status === 410, "an expired invitation is rejected");
    const junk = await anon("GET", `/api/v1/team/invitations/lookup?token=${"x".repeat(43)}`);
    assert(junk.status === 404, "an unknown invitation token is rejected");

    // ---------- Name, access end date, suspend / enable, last login ----------
    const noName = await owner("POST", "/api/v1/team/invitations", { email: `team_n_${stamp}@example.test`, role: "manager" });
    const pastEnd = await owner("POST", "/api/v1/team/invitations", { email: `team_n_${stamp}@example.test`, name: "Per Fortid", role: "manager", accessExpiresAt: "2020-01-01T00:00:00.000Z" });
    assert(noName.status === 400 && pastEnd.status === 400, "an invitation needs a name and a future access end date", JSON.stringify([noName.status, pastEnd.status]));
    const until = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const inv5 = await owner("POST", "/api/v1/team/invitations", { email: `team_s_${stamp}@example.test`, name: "Sara Supervisor", role: "supervisor", accessExpiresAt: until });
    const look5 = await anon("GET", `/api/v1/team/invitations/lookup?token=${encodeURIComponent(tokenOf(inv5.json.data.devLink))}`);
    assert(inv5.status === 201 && look5.json?.data?.name === "Sara Supervisor" && look5.json?.data?.accessExpiresAt === until, "the invitation keeps the name and access end date for the accept page", JSON.stringify(look5.json?.data));
    const pending = (await owner("GET", "/api/v1/team")).json?.data?.invitations?.find((i) => i.id === inv5.json.data.id);
    assert(pending?.name === "Sara Supervisor", "pending invitations show the name");
    const supPassword = "Super#Pass2026";
    await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(inv5.json.data.devLink), name: "Sara Supervisor", password: supPassword });
    const supLogin = await signIn(`team_s_${stamp}@example.test`, supPassword);
    const sup = client(supLogin.cookie);
    const supMember = (await owner("GET", "/api/v1/team")).json?.data?.members?.find((m) => m.email === `team_s_${stamp}@example.test`);
    assert(supMember?.role === "supervisor" && supMember?.accessExpiresAt === until && supMember?.lastLoginAt, "the member gets the role, the access end date and a last-login time", JSON.stringify(supMember));
    const suspend = await owner("PATCH", `/api/v1/team/members/${supMember?.id}`, { suspended: true });
    const whileSuspended = await sup("GET", "/api/v1/products");
    const signInSuspended = client((await signIn(`team_s_${stamp}@example.test`, supPassword)).cookie);
    const suspendedRead = await signInSuspended("GET", "/api/v1/products");
    assert(
      suspend.status === 200 && suspend.json?.data?.suspendedAt && whileSuspended.status === 401 && suspendedRead.status === 403 && /temporarily disabled/.test(suspendedRead.json?.message || ""),
      "suspending ends their sessions and blocks them with a clear message",
      JSON.stringify([suspend.status, whileSuspended.status, suspendedRead.status, suspendedRead.json?.message])
    );
    const enable = await owner("PATCH", `/api/v1/team/members/${supMember?.id}`, { suspended: false });
    const afterEnable = await signInSuspended("GET", "/api/v1/products");
    assert(enable.status === 200 && enable.json?.data?.suspendedAt === null && afterEnable.status === 200, "a suspended member can be enabled again", JSON.stringify([enable.status, enable.json?.message, afterEnable.status]));
    const roleOnly = await owner("PATCH", `/api/v1/team/members/${supMember?.id}/role`, { role: "manager" });
    assert(roleOnly.status === 200 && roleOnly.json?.data?.role === "manager", "the role-only route still works");
    await executeQuery(`UPDATE team_members SET access_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [supMember?.id]);
    const expiredRead = await signInSuspended("GET", "/api/v1/products");
    assert(expiredRead.status === 403 && /expired/.test(expiredRead.json?.message || ""), "a member past the access end date is refused", JSON.stringify([expiredRead.status, expiredRead.json?.message]));
    await runJobsOnce();
    await runJobsOnce();
    const expiryAlerts = await executeQuery(`SELECT data FROM notifications WHERE type = 'team_access_expired' AND data->>'memberId' = $1`, [supMember?.id]);
    assert(expiryAlerts.rows.length === 1 && expiryAlerts.rows[0].data.name === "Sara Supervisor", "the owner gets one alert when a member's access ends", JSON.stringify(expiryAlerts.rows));
    const extend = await owner("PATCH", `/api/v1/team/members/${supMember?.id}`, { accessExpiresAt: null });
    const afterExtend = await signInSuspended("GET", "/api/v1/products");
    assert(extend.status === 200 && extend.json?.data?.accessExpiresAt === null && afterExtend.status === 200, "clearing the end date gives access again", JSON.stringify([extend.status, afterExtend.status]));
    // ---------- Administrators manage the team, but not other administrators ----------
    const invAda = await owner("POST", "/api/v1/team/invitations", { email: `team_ad_${stamp}@example.test`, name: "Ada Admin", role: "administrator" });
    await anon("POST", "/api/v1/team/invitations/accept", { token: tokenOf(invAda.json.data.devLink), name: "Ada Admin", password: "Admin#Pass2026" });
    const adaLogin = await signIn(`team_ad_${stamp}@example.test`, "Admin#Pass2026");
    const ada = client(adaLogin.cookie);
    const adaTeam = await ada("GET", "/api/v1/team");
    assert(adaTeam.status === 200 && adaTeam.json?.data?.members?.some((m) => m.role === "administrator"), "an administrator opens Team & Access", JSON.stringify(adaTeam.status));
    const adaInvite = await ada("POST", "/api/v1/team/invitations", { email: `team_by_ada_${stamp}@example.test`, name: "Mikkel Medarbejder", role: "accountant" });
    assert(adaInvite.status === 201, "an administrator invites a team member", JSON.stringify(adaInvite.json?.message));
    const adaInvRow = (await executeQuery(`SELECT invited_by_user_id FROM team_invitations WHERE id = $1`, [adaInvite.json?.data?.id])).rows[0];
    assert(adaInvRow?.invited_by_user_id === adaLogin.userId, "the invitation records the administrator as the inviter");
    const adaInviteAdmin = await ada("POST", "/api/v1/team/invitations", { email: `team_ad2_${stamp}@example.test`, name: "Anden Admin", role: "administrator" });
    assert(adaInviteAdmin.status === 403 && /Only the account owner/.test(adaInviteAdmin.json?.message || ""), "an administrator cannot invite another administrator", JSON.stringify([adaInviteAdmin.status, adaInviteAdmin.json?.message]));
    const adaRevoke = await ada("POST", `/api/v1/team/invitations/${adaInvite.json?.data?.id}/revoke`);
    assert(adaRevoke.status === 200, "an administrator withdraws an invitation");
    const members = (await owner("GET", "/api/v1/team")).json.data.members;
    const adaMember = members.find((m) => m.email === `team_ad_${stamp}@example.test`);
    const supRow = members.find((m) => m.email === `team_s_${stamp}@example.test`);
    const adaEdit = await ada("PATCH", `/api/v1/team/members/${supRow?.id}`, { role: "supervisor", accessExpiresAt: null });
    assert(adaEdit.status === 200 && adaEdit.json?.data?.role === "supervisor", "an administrator changes another member's role", JSON.stringify(adaEdit.json?.message));
    const adaPromote = await ada("PATCH", `/api/v1/team/members/${supRow?.id}`, { role: "administrator" });
    const adaPromoteRole = await ada("PATCH", `/api/v1/team/members/${supRow?.id}/role`, { role: "administrator" });
    const adaSelf = await ada("PATCH", `/api/v1/team/members/${adaMember?.id}`, { accessExpiresAt: null });
    const adaSelfRemove = await ada("POST", `/api/v1/team/members/${adaMember?.id}/remove`);
    assert(
      [adaPromote, adaPromoteRole, adaSelf, adaSelfRemove].every((r) => r.status === 403),
      "an administrator cannot make anyone an administrator or change or remove an administrator",
      JSON.stringify([adaPromote, adaPromoteRole, adaSelf, adaSelfRemove].map((r) => r.status))
    );
    const ownerDemote = await owner("PATCH", `/api/v1/team/members/${adaMember?.id}`, { role: "manager" });
    const adaAfter = await ada("GET", "/api/v1/team");
    assert(ownerDemote.status === 200 && adaAfter.status === 403, "the owner can change an administrator, who then loses Team & Access", JSON.stringify([ownerDemote.status, adaAfter.status]));

    const supAudit = await executeQuery(`SELECT action, old_values, new_values FROM config_audit_logs WHERE entity_type = 'team_member' AND entity_id = $1 ORDER BY id`, [supLogin.userId]);
    const supActions = supAudit.rows.map((r) => r.action);
    assert(["join", "suspend", "enable", "update"].every((a) => supActions.includes(a)), "suspend, enable and edits are audit-logged", JSON.stringify(supActions));
    const audits = await executeQuery(
      `SELECT entity_type, action FROM config_audit_logs WHERE merchant_id = (SELECT merchant_id FROM team_members WHERE id = $1) AND entity_type IN ('team_member','team_invitation')`,
      [mgrMember?.id]
    );
    const kinds = audits.rows.map((r) => `${r.entity_type}:${r.action}`);
    assert(["team_invitation:create", "team_member:join", "team_member:update", "team_member:remove", "team_invitation:revoke"].every((k) => kinds.includes(k)), "team changes are audit-logged", JSON.stringify(kinds));
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== TEAM SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
