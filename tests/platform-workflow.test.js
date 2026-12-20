/**
 * Platform administration end to end, over HTTP on a real PostgreSQL database: one merchant from
 * pairing to activation, support access, suspension and an announcement, with the audit trail it leaves.
 * Rules per role and edge cases are covered in platform.test.js.
 */
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import app from "../src/app.js";
import { auth } from "../src/config/auth.js";
import { provisionTestStaff } from "./helpers/platform.js";

const PORT = 5081;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = "http://localhost:3000";
const stamp = Date.now();
let passed = 0;
let failed = 0;

function check(condition, name, details) {
  if (condition) passed++;
  else failed++;
  console.log(`${condition ? "✅ PASS" : "❌ FAIL"}: ${name}${condition || details === undefined ? "" : ` -> ${JSON.stringify(details).slice(0, 300)}`}`);
}

const client = ({ cookie, token } = {}) => async (method, path, body) => {
  const res = await fetch(`${BASE}/api/v1/${path}`, {
    method,
    headers: {
      Accept: "application/json",
      Origin: ORIGIN,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, data: json?.data, message: json?.message };
};

async function account(name, email, prepare) {
  const password = "Workflow#2026";
  const { user } = await auth.api.signUpEmail({ body: { email, password, name } });
  await prepare(user.id);
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ email, password }) });
  return { id: user.id, email, api: client({ cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") }) };
}
/** A colleague without two-factor sign-in, which is optional (signing in with it is covered in twofactor.test.js). */
async function staff(role) {
  const email = `${role}_${stamp}@workflow.test`;
  const person = await account(role, email, (id) => executeQuery(`UPDATE "user" SET role='admin',"emailVerified"=true WHERE id=$1`, [id]));
  await provisionTestStaff(email, role);
  return person;
}

async function run() {
  await initializeDatabase();
  const server = app.listen(PORT);
  try {
    const superAdmin = await staff("super_admin");
    const agent = await staff("support");
    const finance = await staff("finance");
    const admin = await staff("admin");
    const compliance = await staff("compliance");
    const owner = await account("Mette", `owner_${stamp}@workflow.test`, (id) =>
      executeQuery(
        `UPDATE "user" SET cvr=$2,"companyName"='Workflow ApS',"addressStreet"='Algade',"addressNumber"='9',"postCode"='4000',city='Roskilde',"emailVerified"=true,"cvrVerifiedAt"=now(),"cvrVerificationMethod"='test' WHERE id=$1`,
        [id, String(stamp + 31).slice(-8)]
      )
    );
    const adminMerchant = `admin/merchants/${owner.id}`;

    // ---- Where each role starts: the overview is for Super Admins, the merchant list is for everyone
    for (const [role, person] of Object.entries({ super_admin: superAdmin, admin, support: agent, finance, compliance })) {
      const me = await person.api("GET", "auth/me");
      const [console_, overview, list] = await Promise.all(["admin/me", "admin/dashboard", "admin/merchants"].map((path) => person.api("GET", path)));
      check(me.data?.user?.platformRole === role && console_.status === 200, `${role} signs in with a password only, and the portal knows the role`, { me: me.data?.user?.platformRole, status: console_.status });
      check(overview.status === (role === "super_admin" ? 200 : 403) && list.status === 200, `${role}: ${role === "super_admin" ? "overview and merchant list" : "merchant list, not the overview"}`, { overview: overview.status, list: list.status });
    }
    const ownerMe = await owner.api("GET", "auth/me");
    check(ownerMe.status === 200 && !("platformRole" in ownerMe.data.user) && (await owner.api("GET", "admin/merchants")).status === 403, "a merchant has no platform role and no way into the console", ownerMe.status);

    // ---- Onboarding: the checklist follows what the merchant really did
    const early = await superAdmin.api("POST", `${adminMerchant}/activate`, { reason: "Too early" });
    check(early.status === 409, "a merchant without a paired register cannot be activated", early);
    const branch = await owner.api("POST", "branches", { name: "Roskilde", code: `R${String(stamp).slice(-6)}`, address: { street: "Algade 9", postalCode: "4000", city: "Roskilde" } });
    check(branch.status === 201, "the owner creates a branch", branch);
    const code = await owner.api("POST", "devices/pairing-codes", { name: "Kasse 1", branchId: branch.data?.id });
    const paired = await client()("POST", "devices/pair", { code: code.data?.code, terminalId: `WF-${stamp}`, model: "Sunmi T2" });
    const registerId = paired.data?.register?.id;
    const till = client({ token: paired.data?.token });
    check(paired.status === 201 && registerId, "the register pairs with the code", paired);
    await till("POST", "registers/heartbeat", { terminalId: `WF-${stamp}`, status: "online", pendingQueueCount: 0 });

    const roles = await owner.api("GET", "staff/roles");
    await owner.api("POST", "staff", { username: `wf${stamp}`, password: "1357", roleId: roles.data?.find((r) => r.name === "manager")?.id });
    const login = await till("POST", "staff/sessions/login", { username: `wf${stamp}`, password: "1357" });
    const staffSessionId = login.data?.session?.id;
    // Cash goes into a drawer: the till opens its shift first.
    const shift = await till("POST", "shifts/open", { openingFloat: 0, staffSessionId });
    check(shift.status === 201, "the till opens its shift", shift);
    const sell = (amount) =>
      till("POST", "transactions", {
        staffSessionId,
        lines: [{ productName: "Kaffe", quantity: 1, unitPrice: amount, vatRate: 25, isTaxInclusive: true }],
        payments: [{ paymentMethodCode: "CASH", amount }],
      });
    const sale = await sell(40);
    check(sale.status === 201, "the register sells", sale);

    const readiness = await superAdmin.api("GET", `${adminMerchant}/readiness`);
    const done = Object.fromEntries((readiness.data?.checks ?? []).map((c) => [c.key, c.done]));
    check(done.email_verified && done.cvr_verified && done.branch && done.register_paired && done.staff, "the checklist shows the finished steps", done);
    check((await finance.api("POST", `${adminMerchant}/activate`, { reason: "Not my job" })).status === 403, "finance cannot activate a merchant");
    const activated = await superAdmin.api("POST", `${adminMerchant}/activate`, { reason: "Documents checked" });
    check(activated.status === 200 && (await superAdmin.api("GET", adminMerchant)).data?.lifecycle === "active", "the Super Admin activates the merchant", activated);

    // ---- Device overview
    const device = await agent.api("GET", `admin/devices/${registerId}`);
    check(device.data?.connection === "online" && device.data?.payment_provider === "not_connected", "support sees the register online and the card provider not connected", device);
    check((await agent.api("POST", `admin/devices/${registerId}/revoke`, { reason: "Try" })).status === 403, "support cannot disconnect a register");

    // ---- Ticket, approved read-only access, and its end
    const ticket = await owner.api("POST", "support/tickets", { subject: "Printer stops", message: "Since today", category: "device", registerId });
    const path = `admin/support/tickets/${ticket.data?.id}`;
    await agent.api("POST", `${path}/assign`, { agent: agent.id });
    await agent.api("POST", `${path}/messages`, { message: "Checking the model", internal: true });
    await agent.api("POST", `${path}/messages`, { message: "We are looking at it" });
    const thread = await owner.api("GET", `support/tickets/${ticket.data?.id}`);
    check(thread.data?.status === "in_progress" && thread.data.messages.length === 2 && thread.data.messages.every((m) => !m.internal), "the owner sees the reply but not the internal note", thread.data?.messages);
    const request = await agent.api("POST", `${path}/access-request`, { reason: "Check the printer setup" });
    const session = `admin/support/access-sessions/${request.data?.id}`;
    check((await agent.api("GET", `${session}/overview`)).status === 404, "nothing is visible before the owner approves");
    const approved = await owner.api("POST", `support/access-requests/${request.data?.id}/approve`, {});
    const minutes = (new Date(approved.data?.expires_at) - Date.now()) / 60_000;
    check(approved.status === 200 && minutes > 29 && minutes <= 30.1, "approval opens the access for 30 minutes", approved);
    const viewed = await agent.api("GET", `${session}/transactions`);
    check(viewed.status === 200 && viewed.data.data.length === 1, "the agent reads the receipts", viewed);
    check((await superAdmin.api("GET", `${session}/overview`)).status === 404, "nobody else can use the agent's session");
    check((await agent.api("GET", "products")).status === 403, "support access never opens the merchant's own API");
    await owner.api("POST", `support/access-sessions/${request.data?.id}/revoke`, {});
    check((await agent.api("GET", `${session}/overview`)).status === 404, "the owner's withdrawal works at once");

    // ---- Suspension: no new sales, but refunds and closing go on
    const suspended = await superAdmin.api("POST", `${adminMerchant}/suspend`, { reason: "Unpaid invoices" });
    check(suspended.status === 200, "the Super Admin suspends the merchant", suspended);
    const me = await owner.api("GET", "auth/me");
    check(me.data?.restriction?.reason === "Unpaid invoices", "the portal tells the owner why", me.data?.restriction);
    check((await sell(10)).status === 403, "a new sale is refused");
    check((await owner.api("POST", "devices/pairing-codes", { name: "Kasse 2", branchId: branch.data?.id })).status === 403, "a new register cannot be paired");
    const line = (await till("GET", `transactions/${sale.data?.id}`)).data?.lines?.[0];
    const refund = await till("POST", `transactions/${sale.data?.id}/refund`, { staffSessionId, reason: "Returned", lines: [{ lineId: line?.id, quantity: 1 }], payments: [{ paymentMethodCode: "CASH", amount: 40 }] });
    check(refund.status === 201, "a refund still works", refund);
    const closing = await till("POST", "reports/z", { deviceId: null, staffSessionId });
    check(closing.status === 201, "the day can still be closed", closing);
    check((await owner.api("GET", "transactions")).status === 200, "the history stays readable");
    await superAdmin.api("POST", `${adminMerchant}/reactivate`, { reason: "Paid" });
    check((await sell(15)).status === 201, "sales start again after reactivation");

    // ---- Announcement: seen on the register and confirmed
    const message = { title: "Planned maintenance", body: "Sunday 02:00", audience: { type: "merchants", ids: [owner.id] }, email: false, device: true };
    const preview = await superAdmin.api("POST", "admin/notifications/preview", { audience: message.audience });
    check(preview.data?.merchants === 1 && preview.data.devices === 1, "the preview counts one merchant and one register", preview);
    const campaign = await superAdmin.api("POST", "admin/notifications/campaigns", message);
    await superAdmin.api("POST", `admin/notifications/campaigns/${campaign.data?.id}/send`, {});
    const inbox = await till("GET", "devices/announcements");
    check(inbox.data?.some((a) => a.id === campaign.data?.id), "the register fetches the announcement", inbox);
    await till("POST", "devices/announcements/ack", { announcementIds: [campaign.data?.id] });
    const recipients = await superAdmin.api("GET", `admin/notifications/campaigns/${campaign.data?.id}/recipients`);
    check(recipients.data?.totals?.recipients === 1 && recipients.data.totals.devices_shown === 1, "the delivery page shows it was displayed", recipients.data?.totals);

    // ---- Everything above is in the audit log, within each role's own area
    const log = await superAdmin.api("GET", `admin/audit-logs?merchant=${owner.id}&limit=100`);
    const actions = new Set(log.data?.items.map((a) => a.action));
    for (const action of ["merchant_activate", "ticket_created", "ticket_assigned", "support_access_requested", "support_access_approved", "support_session_started", "support_view", "support_access_revoked", "merchant_suspend", "merchant_reactivate"]) {
      check(actions.has(action), `the audit log has ${action}`);
    }
    const financeLog = await finance.api("GET", `admin/audit-logs?merchant=${owner.id}`);
    check(financeLog.data?.total === 0, "finance does not see support or operations entries", financeLog.data?.items);
    await executeQuery("UPDATE platform_audit_logs SET reason='changed' WHERE merchant_id=$1", [owner.id]).then(
      () => check(false, "audit entries cannot be changed"),
      () => check(true, "audit entries cannot be changed")
    );
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`\nPlatform workflow: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
