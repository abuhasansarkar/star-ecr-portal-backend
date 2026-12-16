// Super Admin portal API against a throwaway in-memory PostgreSQL (PGlite) with every migration applied.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import express from "express";

const db = new PGlite({ extensions: { pgcrypto } });
for (const { tag } of JSON.parse(fs.readFileSync("drizzle/meta/_journal.json")).entries) {
  try {
    await db.exec(fs.readFileSync(`drizzle/${tag}.sql`, "utf8"));
  } catch (error) {
    console.error(tag, error.message);
    throw error;
  }
}

const { pool } = await import("../src/config/db.js");
const { auth } = await import("../src/config/auth.js");
const query = async (sql, params = []) => {
  const result = typeof sql === "string" ? await db.query(sql, params) : await db.query(sql.text, sql.values ?? params, { rowMode: sql.rowMode || "object" });
  return { ...result, rowCount: result.affectedRows || result.rows.length };
};
pool.query = query;
pool.connect = async () => ({ query, release() {} });
auth.api.getSession = async ({ headers }) => {
  const { rows: [user] } = await db.query('SELECT id,name,email,role,cvr,"twoFactorEnabled" FROM "user" WHERE id=$1', [headers.actor ?? ""]);
  return user ? { user, session: {} } : null;
};

const { adminRouter, supportRouter } = await import("../src/routes/platform.routes.js");
const { checkOperations, ensureOperational } = await import("../src/services/platformPolicy.js");
const { sendDueCampaigns } = await import("../src/services/announcement.service.js");
const { deviceSyncRoutes } = await import("../src/services/pushRoutes.js");
const { planCatalog } = await import("../src/services/billing.service.js");

// --- People and one merchant with a branch, a register and a pairing -------------------------------
const ROLES = ["super_admin", "admin", "support", "finance", "compliance"];
for (const role of [...ROLES, "second_super"]) {
  await query(`INSERT INTO "user"(id,email,name,role,"twoFactorEnabled","emailVerified") VALUES($1,$2,$1,'admin',true,true)`, [role, `${role}@staff.test`]);
  await query("INSERT INTO platform_members(user_id,role) VALUES($1,$2)", [role, role === "second_super" ? "super_admin" : role]);
}
for (const [id, cvr, verified] of [["owner", "11111111", true], ["other", "22222222", true], ["pending", "33333333", false], ["plain", null, false]]) {
  await query(
    `INSERT INTO "user"(id,email,name,role,"emailVerified","companyName",cvr,"countryCode","mobileNo","cvrVerifiedAt") VALUES($1,$2,$3,'merchant',true,$4,$5,'DK','+4512345678',CASE WHEN $6 THEN now() END)`,
    [id, `${id}@shop.test`, `Owner of ${id}`, cvr && `Shop ${id}`, cvr, verified]
  );
}
await query(`INSERT INTO "user"(id,email,name,role,"emailVerified") VALUES('member','member@shop.test','Member','team',true)`);
await query("INSERT INTO team_members(merchant_id,user_id,role) VALUES('owner','member','administrator')");
const insert = async (sql, params) => (await query(`${sql} RETURNING id`, params)).rows[0].id;
async function register(merchant, name, { minutes = 0, version = "1.4.0" } = {}) {
  const branch = await insert("INSERT INTO branches(merchant_id,name) VALUES($1,$2)", [merchant, `Branch ${name}`]);
  const id = await insert(
    "INSERT INTO pos_registers(merchant_id,branch_id,name,terminal_id,serial_number,app_version,last_heartbeat_at) VALUES($1,$2,$3,$4,$5,$6,now()-make_interval(mins=>$7::int))",
    [merchant, branch, name, `T-${name}`, `S-${name}`, version, minutes]
  );
  const token = await insert("INSERT INTO pos_device_tokens(merchant_id,register_id,token_hash,token_prefix) VALUES($1,$2,$3,'spd_')", [merchant, id, crypto.randomBytes(32).toString("hex")]);
  return { id, branch, token };
}
const till = await register("owner", "A");
const till2 = await register("owner", "B", { minutes: 600, version: "1.3.0" });
const otherTill = await register("other", "C");

// --- HTTP server ----------------------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use("/api/v1/admin", adminRouter);
app.use("/api/v1/support", supportRouter);
const deviceRouter = express.Router();
deviceRouter.use((req, _res, next) => {
  req.user = { id: req.get("merchant") };
  req.device = { tokenId: req.get("token") };
  next();
});
deviceSyncRoutes(deviceRouter);
app.use("/device", deviceRouter);
app.use((error, _req, res, _next) => {
  if (!error.statusCode) console.error(error);
  res.status(error.statusCode || 500).json({ message: error.message });
});
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

let checks = 0;
async function call(actor, path, body, status = 200, method = body ? "POST" : "GET") {
  const response = await fetch(`${origin}/api/v1/${path}`, { method, headers: { ...(actor && { actor }), "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  const json = await response.json();
  assert.equal(response.status, status, `${actor} ${method} ${path}: ${response.status} ${json.message}`);
  checks++;
  return status === 200 ? json.data : json.message;
}
const patch = (actor, path, body, status) => call(actor, path, body, status, "PATCH");
const root = "super_admin";
const reason = "Automated test";
const latestAudit = async (action) => (await query("SELECT * FROM platform_audit_logs WHERE action=$1 ORDER BY id DESC LIMIT 1", [action])).rows[0];

try {
  // --- Access: only active staff with two-factor sign-in, and only what the role allows -------------
  for (const role of ROLES) assert.equal((await call(role, "admin/me")).role, role);
  await call(null, "admin/me", undefined, 401);
  for (const outsider of ["owner", "member"]) {
    for (const path of ["me", "dashboard", "merchants", "audit-logs"]) await call(outsider, `admin/${path}`, undefined, 403);
  }
  await call("member", "support/tickets", undefined, 403);

  const MATRIX = {
    "merchants/owner/team": ["super_admin", "admin"],
    "merchants/export": null,
    devices: ["super_admin", "admin", "support", "compliance"],
    "finance/summary": ["super_admin", "finance"],
    subscriptions: ["super_admin", "admin", "support", "finance"],
    invoices: ["super_admin", "admin", "finance"],
    "payment-exceptions": ROLES,
    "compliance/summary": ["super_admin", "admin", "support", "compliance"],
    "support/tickets": ROLES,
    "support/access-sessions": ["super_admin", "admin", "support"],
    "notifications/campaigns": ["super_admin", "admin"],
    "platform-users": ["super_admin"],
    permissions: ["super_admin"],
    "system/health": ["super_admin"],
    settings: ["super_admin"],
    "audit-logs": ROLES,
    dashboard: ROLES,
  };
  for (const [path, allowed] of Object.entries(MATRIX)) {
    if (allowed) for (const role of ROLES) await call(role, `admin/${path}`, undefined, allowed.includes(role) ? 200 : 403);
  }
  for (const path of [
    "merchants/owner", "merchants/owner/business", "merchants/owner/branches", "merchants/owner/readiness", "merchants/owner/history", "merchants/owner/notifications",
    "devices/pairings", `devices/${till.id}`, `devices/${till.id}/history`, `devices/${till.id}/sync-status`, "finance/overdue", "subscriptions/owner", "plans", "payments/health",
    "compliance/merchants", "compliance/alerts", "compliance/merchants/owner", "support/counts", "support/agents", "notifications/options", "notifications/deliveries",
    `notifications/targets?type=devices&merchant=owner`, "platform-users/admin", "invitations", "system/jobs", "system/integrations",
  ]) await call(root, `admin/${path}`);

  // A refused change is recorded.
  await call("admin", "admin/merchants/owner/suspend", { reason }, 403);
  const denied = await latestAudit("permission_denied");
  assert.equal(denied.actor_id, "admin");
  assert.equal(denied.result, "denied");

  // Reduced views: support sees no contact details, finance no operational fields it was not given.
  const limited = await call("support", "admin/merchants/owner");
  assert.ok(!("email" in limited) && !("phone" in limited));
  assert.ok("email" in (await call("admin", "admin/merchants/owner")));
  assert.ok(!("plan" in (await call("compliance", "admin/merchants/owner"))));
  assert.ok(!("revenue" in (await call("admin", "admin/dashboard"))));
  assert.ok("revenue" in (await call("finance", "admin/dashboard")));
  assert.ok(!("devices" in (await call("finance", "admin/dashboard"))));
  assert.deepEqual((await call("support", "admin/compliance/merchants/owner")).exports, []);
  await call("support", "admin/compliance/merchants?issue=signature_failed", undefined, 400);

  // --- Merchant directory: server-side search, filters, sorting and pages ---------------------------
  assert.equal((await call(root, "admin/merchants")).total, 4);
  assert.deepEqual((await call(root, "admin/merchants?q=11111111")).items.map((m) => m.id), ["owner"]);
  assert.deepEqual((await call(root, "admin/merchants?verification=pending")).items.map((m) => m.id), ["pending"]);
  assert.equal((await call("support", "admin/merchants?q=owner@shop.test")).total, 0, "support cannot look people up by email");
  assert.equal((await call(root, "admin/merchants?q=%25")).total, 0, "wildcards are taken literally");
  assert.equal((await call(root, "admin/merchants?sort=company&dir=asc&limit=10")).items[0].id, "other");
  assert.equal((await call(root, "admin/merchants?page=2&limit=10")).items.length, 0);
  await call(root, "admin/merchants?status=nonsense", undefined, 400);
  const csv = await fetch(`${origin}/api/v1/admin/merchants/export`, { headers: { actor: "admin" } });
  assert.equal(csv.status, 200);
  assert.ok((await csv.text()).includes("Shop owner"));
  assert.equal((await fetch(`${origin}/api/v1/admin/merchants/export`, { headers: { actor: "support" } })).status, 403);

  // --- Lifecycle ------------------------------------------------------------------------------------
  assert.equal((await call(root, "admin/merchants/plain")).lifecycle, "registered");
  assert.equal((await call(root, "admin/merchants/pending")).lifecycle, "pending_verification");
  assert.equal((await call(root, "admin/merchants/owner")).lifecycle, "training");
  await call("admin", "admin/merchants/pending/activate", { reason }, 409);
  await call("admin", "admin/merchants/owner/activate", {}, 400);
  await call("admin", "admin/merchants/owner/activate", { reason });
  await call("admin", "admin/merchants/owner/activate", { reason }, 409);
  await call(root, "admin/merchants/owner/close", { reason }, 409);
  await call(root, "admin/merchants/owner/suspend", { reason });
  await assert.rejects(() => ensureOperational("owner"), { statusCode: 403 });
  await ensureOperational("other");

  // Suspended: new sales and pairing stop; closing, refunds, history, support and billing stay open.
  const gate = async (method, path, user = { id: "owner", role: "merchant" }) => {
    let passed = false;
    try {
      await checkOperations({ method, originalUrl: `/api/v1${path}`, user }, {}, () => { passed = true; });
    } catch (error) {
      assert.equal(error.statusCode, 403);
    }
    return passed;
  };
  for (const [method, path] of [["POST", "/devices/pairing-codes"], ["POST", "/products"], ["POST", "/payments/intents"], ["POST", "/shifts/open"], ["PATCH", "/settings/merchant"]]) {
    assert.equal(await gate(method, path), false, `${path} must be refused`);
    assert.equal(await gate(method, path, { id: "other", role: "merchant" }), true, `${path} must stay open for others`);
  }
  for (const [method, path] of [
    ["GET", "/transactions"], ["POST", "/reports/z"], ["POST", "/transactions"], ["POST", "/transactions/1/refund"], ["POST", "/payments/intents/1/cancel"],
    ["POST", "/support/tickets"], ["POST", "/billing/invoices/1/pay"], ["POST", "/compliance/saft-exports"], ["POST", "/shifts/1/close"],
  ]) assert.equal(await gate(method, path), true, `${path} must stay open`);
  // Staff never reach merchant APIs with their own login.
  assert.equal(await gate("GET", "/transactions", { id: root, role: "admin" }), false);

  await call(root, "admin/merchants/owner/reactivate", { reason });
  await ensureOperational("owner");
  assert.deepEqual((await call(root, "admin/merchants/owner/history")).statuses.map((s) => s.status), ["active", "suspended", "active"]);
  await assert.rejects(() => query("UPDATE merchant_status_history SET reason='x'"), /append-only/);
  await assert.rejects(() => query("DELETE FROM platform_audit_logs"), /append-only/);
  const suspended = await latestAudit("merchant_suspend");
  assert.deepEqual([suspended.previous_values.status, suspended.updated_values.status, suspended.reason, suspended.merchant_id], ["active", "suspended", reason, "owner"]);

  // --- Devices --------------------------------------------------------------------------------------
  assert.deepEqual((await call("support", "admin/devices?connection=offline")).items.map((d) => d.id), [till2.id]);
  assert.equal((await call("support", "admin/devices?version=1.4.0&merchant=owner")).total, 1);
  await call("compliance", `admin/devices/${till.id}/sync`, {}, 403);
  await call("support", `admin/devices/${till.id}/sync`, {});
  assert.equal((await call("support", `admin/devices/${till.id}/sync-status`)).sync, "pending");
  await call("support", `admin/devices/${till.id}/revoke`, { reason }, 403);

  // --- Support: tickets, isolation, consent, time limit ----------------------------------------------
  const ticket = await call("owner", "support/tickets", { category: "device", subject: "Sync problem", message: "The till is offline", registerId: till.id, branchId: till.branch });
  await call("owner", "support/tickets", { category: "device", subject: "x", message: "x", registerId: otherTill.id }, 404);
  const path = `support/tickets/${ticket.id}`;
  await call("other", path, undefined, 404);
  await call("finance", `admin/${path}`, undefined, 404);
  assert.equal((await call("support", `admin/${path}`)).register, "A");
  await call("finance", `admin/${path}/assign`, { agent: "finance" }, 403);
  await call("admin", `admin/${path}/assign`, { agent: "support" });
  assert.equal((await call("support", "admin/support/tickets?view=mine")).total, 1);
  await call("support", `admin/${path}/messages`, { internal: true, message: "Private note" });
  await call("support", `admin/${path}/messages`, { message: "We are looking into it" });
  assert.equal((await call("owner", path)).messages.length, 2, "internal notes stay internal");
  assert.equal((await call("support", `admin/${path}`)).messages.length, 3);
  assert.equal((await call("owner", path)).status, "in_progress");
  await call("support", `admin/${path}/escalate`, { team: "finance", note: "Check the invoice" });
  assert.equal((await call("finance", `admin/${path}`)).status, "escalated");
  await call("compliance", `admin/${path}`, undefined, 404);
  await patch("support", `admin/${path}`, { status: "in_progress" });

  const request = await call("support", `admin/${path}/access-request`, { reason: "Check the sync state" });
  const view = `admin/support/access-sessions/${request.id}`;
  await call("support", `${view}/overview`, undefined, 404);
  await call("other", `support/access-requests/${request.id}/approve`, {}, 404);
  await call("admin", `${view}/end`, {}, 404);
  const approved = await call("owner", `support/access-requests/${request.id}/approve`, {});
  const minutes = (new Date(approved.expires_at) - Date.now()) / 60_000;
  assert.ok(minutes > 29 && minutes <= 30.1, "a session lasts 30 minutes");
  for (const module of ["overview", "products", "inventory", "devices", "transactions", "customers", "settings"]) assert.equal((await call("support", `${view}/${module}`)).company, "Shop owner");
  await call("support", `${view}/credentials`, undefined, 404);
  await call(root, `${view}/overview`, undefined, 404);
  await query("INSERT INTO customers(merchant_id,customer_number,name,email,phone) VALUES('owner','1','Kirsten Jensen','kirsten@example.test','+4587654321')");
  const [customer] = (await call("support", `${view}/customers`)).data;
  assert.ok(!JSON.stringify(customer).includes("Kirsten") && !JSON.stringify(customer).includes("kirsten@") && !JSON.stringify(customer).includes("8765"), "customers are masked");
  assert.equal((await latestAudit("support_view")).details.module, "customers");
  await call("owner", `support/access-sessions/${request.id}/revoke`, {});
  await call("support", `${view}/overview`, undefined, 404);
  // Expiry works without the background job.
  const second = await call("support", `admin/${path}/access-request`, { reason: "Second look" });
  await call("owner", `support/access-requests/${second.id}/approve`, {});
  await query("UPDATE support_access_requests SET expires_at=now()-interval '1 second' WHERE id=$1", [second.id]);
  await call("support", `admin/support/access-sessions/${second.id}/overview`, undefined, 404);
  // Closing the ticket ends a running session.
  const third = await call("support", `admin/${path}/access-request`, { reason: "Third look" });
  await call("owner", `support/access-requests/${third.id}/approve`, {});
  await patch("owner", path, { status: "closed" });
  await call("support", `admin/support/access-sessions/${third.id}/overview`, undefined, 404);
  await call("owner", `${path}/messages`, { message: "More" }, 409);
  await patch("owner", path, { status: "open" });
  assert.equal((await call("owner", path)).status, "assigned", "a reopened ticket returns to its agent");

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7S8AAAAASUVORK5CYII=", "base64");
  const upload = (type, body) => fetch(`${origin}/api/v1/${path}/attachments`, { method: "POST", headers: { actor: "owner", "Content-Type": type }, body });
  const stored = await upload("image/png", png);
  assert.equal(stored.status, 200);
  assert.equal((await upload("image/jpeg", png)).status, 400, "the content decides the type");
  const file = `${origin}/api/v1/${path}/attachments/${(await stored.json()).data.id}`;
  assert.deepEqual(Buffer.from(await (await fetch(file, { headers: { actor: "owner" } })).arrayBuffer()), png);
  assert.equal((await fetch(file, { headers: { actor: "other" } })).status, 404);

  // --- Finance: integer øre, price revisions, recurring revenue --------------------------------------
  const plan = { code: "pilot", name: "Pilot", priceOre: 10_000, yearlyPriceOre: 96_000, extraRegisterOre: 2_500, trialDays: 14, features: ["Support"], reason, limits: { registers: 1, staff: 3, branches: 2, teamMembers: null } };
  await call("admin", "admin/plans", plan, 403);
  await call("finance", "admin/plans", { ...plan, priceOre: 99.5 }, 400);
  await call("finance", "admin/plans", plan);
  await call("finance", "admin/plans", plan, 409);
  await patch("admin", "admin/subscriptions/other", { action: "plan", plan: "pilot", reason }, 403);
  await patch("finance", "admin/subscriptions/other", { action: "plan", plan: "pilot" }, 400);
  await patch("finance", "admin/subscriptions/other", { action: "plan", plan: "pilot", reason });
  await patch("finance", "admin/plans/pilot", { priceOre: 11_000, reason });
  assert.equal((await call("finance", "admin/plans")).find((p) => p.code === "pilot").priceOre, 11_000);
  assert.equal((await planCatalog()).pilot.yearlyPriceOre, 96_000, "a revision keeps what was not changed");
  const [invoice] = (await call("finance", "admin/invoices?merchant=other")).items;
  assert.deepEqual([invoice.net_ore, invoice.vat_ore, invoice.gross_ore], [10_000, 2_500, 12_500]);
  const summary = await call("finance", "admin/finance/summary");
  assert.equal(summary.mrrOre, 10_000, "a running period keeps the price it was sold at");
  assert.equal(summary.arrOre, 120_000);
  assert.equal(summary.outstandingOre, 12_500);
  assert.equal(summary.collectedNetOre, 0);
  await query("UPDATE billing_invoices SET issued_at=now()-interval '60 days',due_at=now()-interval '30 days' WHERE merchant_id='other'");
  assert.equal((await call("finance", "admin/finance/overdue")).items[0].id, "other");
  assert.equal((await call("finance", "admin/finance/summary")).overdueOre, 12_500);
  await patch("finance", "admin/subscriptions/other", { action: "cancel", reason });
  await patch("finance", "admin/subscriptions/other", { action: "resume", reason });
  const health = await call("finance", "admin/payments/health");
  assert.deepEqual([health.connection, health.settlement], ["not_connected", "not_connected"]);

  // Payment exceptions: support sees that something is wrong, not the amounts.
  await query("INSERT INTO payment_intents(merchant_id,register_id,provider,amount_ore,status,expires_at,created_at) VALUES('owner',$1,'simulated',5000,'approved',now(),now()-interval '1 hour')", [till.id]);
  const exception = (role) => call(role, "admin/payment-exceptions?kind=unreceipted").then((p) => p.items[0]);
  assert.equal((await exception("finance")).amount_ore, 5000);
  assert.ok(!("amount_ore" in (await exception("support"))));

  // --- Compliance -----------------------------------------------------------------------------------
  const unchecked = (await call("compliance", "admin/compliance/merchants?merchant=owner")).items[0];
  assert.deepEqual([unchecked.journal, unchecked.xml], ["unverified", "none"], "never checked is not shown as passed");
  await call("admin", "admin/compliance/merchants/owner/verify", {});
  await call("support", "admin/compliance/merchants/owner/verify", {}, 403);
  assert.equal((await call("compliance", "admin/compliance/merchants?merchant=owner")).items[0].journal, "passed");
  assert.ok((await call("compliance", "admin/compliance/alerts")).some((a) => a.type === "cvr_pending" && a.merchant === "pending"));

  // --- Announcements: audience, confirmation, register inbox, acknowledgement -------------------------
  const draft = (audience, extra = {}) => ({ title: "Update", body: "A new version is ready", audience, device: true, ...extra });
  await call("admin", "admin/notifications/campaigns", draft({ type: "active" }), 400);
  await call("admin", "admin/notifications/campaigns", draft({ type: "merchants", ids: [] }), 400);
  assert.deepEqual(await call(root, "admin/notifications/preview", { audience: { type: "active" } }), { merchants: 2, devices: 3, sample: ["Shop other", "Shop owner"] });
  for (const [audience, merchants, devices] of [
    [{ type: "merchants", ids: ["owner"] }, 1, 2], [{ type: "branches", ids: [till.branch] }, 1, 1], [{ type: "devices", ids: [till.id, otherTill.id] }, 2, 2],
    [{ type: "offline" }, 1, 1], [{ type: "app_version", version: "1.3.0" }, 1, 1], [{ type: "trial" }, 0, 0], [{ type: "expiring" }, 0, 0],
  ]) {
    const preview = await call(root, "admin/notifications/preview", { audience });
    assert.deepEqual([preview.merchants, preview.devices], [merchants, devices], JSON.stringify(audience));
  }
  const campaign = await call(root, "admin/notifications/campaigns", draft({ type: "devices", ids: [till2.id] }));
  const endpoint = `admin/notifications/campaigns/${campaign.id}`;
  await call("admin", `${endpoint}/send`, {}, 403);
  await call("admin", `${endpoint}/recipients`, undefined, 404);
  await patch(root, endpoint, draft({ type: "devices", ids: [till.id] }, { title: "Changed" }));
  assert.deepEqual(await call(root, `${endpoint}/send`, {}), { recipients: 1, devices: 1 });
  await call(root, `${endpoint}/send`, {}, 404);
  const device = async (merchant, token, method = "GET", body, suffix = "") =>
    (await (await fetch(`${origin}/device/announcements${suffix}`, { method, headers: { merchant, token, "Content-Type": "application/json" }, body: body && JSON.stringify(body) })).json()).data;
  assert.equal((await device("owner", till.token))[0].title, "Changed");
  assert.equal((await device("owner", till2.token)).length, 0, "registers that were not chosen do not see it");
  assert.equal((await device("owner", till2.token, "POST", { announcementIds: [campaign.id] }, "/ack")).updated, 0);
  assert.equal((await device("owner", till.token, "POST", { announcementIds: [campaign.id] }, "/ack")).updated, 1);
  assert.equal((await device("owner", till.token, "POST", { announcementIds: [campaign.id] }, "/ack")).updated, 0);
  assert.equal((await call(root, `${endpoint}/recipients`)).totals.devices_shown, 1);

  const later = await call(root, "admin/notifications/campaigns", draft({ type: "active" }));
  await call(root, `admin/notifications/campaigns/${later.id}/schedule`, { when: new Date(Date.now() - 1000) }, 400);
  await call(root, `admin/notifications/campaigns/${later.id}/schedule`, { when: new Date(Date.now() + 86_400_000) });
  await sendDueCampaigns();
  assert.equal((await call(root, "admin/notifications/campaigns?status=scheduled")).total, 1);
  await query("UPDATE announcement_campaigns SET scheduled_at=now() WHERE id=$1", [later.id]);
  assert.deepEqual(await sendDueCampaigns(), { due: 1, failed: 0 });
  assert.equal((await call(root, `admin/notifications/campaigns/${later.id}/recipients`)).total, 2);
  const cancelled = await call("admin", "admin/notifications/campaigns", draft({ type: "merchants", ids: ["owner"] }));
  await call("admin", `admin/notifications/campaigns/${cancelled.id}/cancel`, {});
  await call("admin", `admin/notifications/campaigns/${cancelled.id}/send`, {}, 404);
  await query("UPDATE push_deliveries SET last_error='delivery_failed',next_attempt=NULL,attempts=6 WHERE topic='ANNOUNCEMENTS' AND target_id=(SELECT id FROM push_targets WHERE device_token_id=$1)", [till2.token]);
  const [failed] = (await call("admin", "admin/notifications/deliveries?status=failed")).items;
  assert.equal(failed.channel, "device");
  await call("admin", `admin/notifications/deliveries/${failed.id}/retry`, {});
  await call("admin", `admin/notifications/deliveries/${failed.id}/retry`, {}, 409);

  // --- Device revocation keeps the register -----------------------------------------------------------
  await call("admin", `admin/devices/${till2.id}/replace`, {}, 400);
  assert.equal((await call("admin", `admin/devices/${till2.id}/replace`, { reason })).nextStep, "owner_pairs_replacement");
  assert.equal((await call("admin", `admin/devices/${till2.id}`)).connection, "unpaired");
  await call("admin", `admin/devices/${till2.id}/revoke`, { reason }, 409);

  // --- Settings and system health ---------------------------------------------------------------------
  await patch("admin", "admin/settings", { settings: { support_access_minutes: 10 }, reason }, 403);
  await patch(root, "admin/settings", { settings: { support_access_minutes: 1000 }, reason }, 400);
  await patch(root, "admin/settings", { settings: { unknown: 1 }, reason }, 404);
  await patch(root, "admin/settings", { settings: { support_access_minutes: 10 }, reason });
  assert.equal((await call(root, "admin/settings")).find((s) => s.key === "support_access_minutes").value, 10);
  assert.deepEqual((await latestAudit("setting_changed")).previous_values, { support_access_minutes: 30 });
  const components = Object.fromEntries((await call(root, "admin/system/health")).components.map((c) => [c.key, c.status]));
  assert.equal(components.database, "ok");
  for (const key of ["backup", "saft_validator", "websocket"]) assert.equal(components[key], "unknown", `${key} was never checked`);
  assert.ok(!JSON.stringify(await call(root, "admin/system/integrations")).includes("@"));

  // --- Platform staff ---------------------------------------------------------------------------------
  const invitation = async (email, role) => {
    const token = crypto.randomBytes(32).toString("base64url");
    await query("INSERT INTO platform_invitations(email,role,invited_by,token_hash) VALUES($1,$2,$3,$4)", [email, role, root, crypto.createHash("sha256").update(token).digest("hex")]);
    return token;
  };
  await call("admin", "admin/platform-users/invite", { email: "new@staff.test", role: "support" }, 403);
  const fresh = await invitation("new@staff.test", "support");
  assert.deepEqual(await call(null, `admin/invitations/lookup?token=${fresh}`).then(({ email, role, hasAccount }) => [email, role, hasAccount]), ["new@staff.test", "support", false]);
  await call(null, `admin/invitations/lookup?token=${"x".repeat(43)}`, undefined, 404);
  await call(null, "admin/invitations/accept", { token: fresh, name: "New Agent", password: "short" }, 400);
  await call(null, "admin/invitations/accept", { token: fresh, name: "New Agent", password: "long-enough-1" });
  await call(null, "admin/invitations/accept", { token: fresh, name: "New Agent", password: "long-enough-1" }, 410);
  const [agent] = (await call(root, "admin/platform-users?q=new@staff.test")).items;
  assert.equal(agent.status, "pending_setup");
  await call(agent.id, "admin/me", undefined, 403);
  await query('UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1', [agent.id]);
  assert.equal((await call(agent.id, "admin/me")).role, "support");
  // A signed-in account accepts only its own invitation, and only without a company.
  const forPlain = await invitation("plain@shop.test", "finance");
  await call("owner", "admin/accept-invitation", { token: forPlain }, 403);
  assert.equal((await call("plain", "admin/accept-invitation", { token: forPlain })).role, "finance");
  await query("UPDATE platform_invitations SET expires_at=now() WHERE id=(SELECT id FROM platform_invitations ORDER BY created_at DESC LIMIT 1)");
  const revoked = await invitation("late@staff.test", "admin");
  const [open] = (await call(root, "admin/invitations?status=invited")).items;
  await call(root, `admin/invitations/${open.id}/revoke`, {});
  await call(null, `admin/invitations/lookup?token=${revoked}`, undefined, 410);

  await patch(root, `admin/platform-users/${root}/role`, { role: "admin", reason }, 403);
  await patch("admin", "admin/platform-users/admin/role", { role: "super_admin", reason }, 403);
  await patch(root, "admin/platform-users/compliance/role", { role: "finance", reason });
  await call("compliance", "admin/devices", undefined, 403);
  await call(root, "admin/platform-users/support/suspend", { reason });
  await call("support", "admin/me", undefined, 403);
  await call(root, "admin/platform-users/support/reactivate", { reason });
  await call("support", "admin/me");
  await call(root, "admin/platform-users/support/deactivate", { reason });
  await call("support", "admin/me", undefined, 403);
  assert.equal((await call("owner", path)).assigned_to, null, "open tickets of someone who left return to the queue");
  await call(root, "admin/platform-users/second_super/suspend", { reason });
  await call("second_super", "admin/platform-users/super_admin/suspend", { reason }, 403);
  await query(`UPDATE "user" SET "twoFactorEnabled"=false WHERE id='finance'`);
  await call("finance", "admin/me", undefined, 403);

  // --- Audit log: each role reads its own part ----------------------------------------------------------
  const categories = async (role, suffix = "") => new Set((await call(role, `admin/audit-logs?limit=100${suffix}`)).items.map((a) => a.category));
  assert.deepEqual([...(await categories("admin"))].sort(), ["operations", "support"]);
  assert.equal((await call("admin", "admin/audit-logs?category=finance")).total, 0);
  assert.ok((await categories(root)).has("administration"));
  assert.ok((await call(agent.id, "admin/audit-logs")).items.every((a) => a.actor_id === agent.id));
  const all = JSON.stringify((await query("SELECT * FROM platform_audit_logs")).rows);
  for (const secret of ["Private note", "The till is offline", "long-enough-1", fresh]) assert.ok(!all.includes(secret), "messages and secrets are never audited");

  console.log(`${checks} platform API checks passed`);
} finally {
  server.close();
  await db.close();
}
process.exit();
