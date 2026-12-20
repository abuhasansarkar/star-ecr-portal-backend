import { pool } from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";

/**
 * What each Platform Role may do. This is the only place permissions are defined: the API checks them
 * on every request and the console hides what they do not include.
 *
 * "overview" is the dashboard at /admin; only Super Admins have it, the other roles start at /admin/merchants.
 * Some areas are visible to a role in reduced form ("Limited" in the permission matrix):
 *   contacts  owner email/phone in the merchant directory
 *   payments  amounts and card details on payment exceptions
 *   evidence  export, signature and journal evidence in compliance
 */
const ALL = [
  "overview", "directory", "contacts", "export", "invite", "activate", "suspend", "verify", "whitelist", "team",
  "devices", "sync", "revoke",
  "revenue", "subscriptions", "billing", "invoices", "invoice", "exceptions", "payments",
  "compliance", "evidence",
  "tickets", "tickets_all", "assist",
  "announce", "broadcast",
  "staff", "audit", "audit_all", "system", "settings",
];

export const permissions = {
  super_admin: ALL,
  admin: [
    "directory", "contacts", "export", "invite", "activate", "verify", "whitelist", "team",
    "devices", "sync", "revoke", "subscriptions", "invoices", "exceptions", "payments",
    "compliance", "evidence", "tickets", "tickets_all", "assist", "announce", "audit",
  ],
  support: ["directory", "devices", "sync", "subscriptions", "exceptions", "compliance", "tickets", "tickets_all", "assist", "audit"],
  finance: ["directory", "contacts", "revenue", "subscriptions", "billing", "invoices", "invoice", "exceptions", "payments", "tickets", "audit"],
  compliance: ["directory", "verify", "devices", "exceptions", "payments", "compliance", "evidence", "tickets", "audit"],
};
export const PLATFORM_ROLES = Object.keys(permissions);

/** Which audit records a role reads. Support reads its own records only; Super Admin reads everything. */
export const AUDIT_SCOPE = {
  admin: { categories: ["operations", "support"] },
  finance: { categories: ["finance"] },
  compliance: { categories: ["compliance"] },
  support: { own: true },
};

const AUDIT_CATEGORIES = {
  support: [
    "ticket_created", "ticket_updated", "ticket_assigned", "ticket_escalated", "ticket_reply", "internal_note", "support_attachment",
    "support_access_requested", "support_access_approved", "support_access_rejected", "support_access_revoked",
    "support_session_started", "support_session_ended", "support_view",
  ],
  finance: ["plan_revision", "trial_extended", "subscription_plan", "subscription_cancel", "subscription_resume", "invoice_paid"],
  compliance: ["cvr_verified", "verification_resent", "cvr_released", "whitelist_added", "whitelist_updated", "whitelist_removed", "journal_verified"],
  administration: [
    "first_super_admin", "staff_invited", "staff_role", "staff_suspend", "staff_reactivate", "staff_deactivate",
    "invitation_accepted", "invitation_revoked", "setting_changed", "permission_denied",
  ],
};
const CATEGORY_BY_ACTION = Object.fromEntries(Object.entries(AUDIT_CATEGORIES).flatMap(([category, actions]) => actions.map((a) => [a, category])));

/** The signed-in person's active platform membership, read from the database on every request. */
export async function platformIdentity(user, db = pool) {
  if (!user || user.role !== "admin") return null;
  const { rows: [member] } = await db.query(
    `SELECT p.role FROM platform_members p JOIN "user" u ON u.id=p.user_id
     WHERE u.id=$1 AND u.role='admin' AND u."emailVerified" AND p.active`,
    [user.id]
  );
  return member ? { role: member.role, permissions: permissions[member.role] } : null;
}

/**
 * Express guard: active Platform Staff and, when given, `permission`. Two-factor sign-in is each person's own
 * choice; once it is on, every sign-in asks for the code (see twoFactorSignIn.js).
 * A refused change by a staff member is written to the audit log.
 */
export const platformOnly = (permission) => async (req, res, next) => {
  if (req.device || req.actor) throw new ApiError(403, "Platform staff required.");
  const staff = await platformIdentity(req.user);
  if (!staff) throw new ApiError(403, "Active platform access required.");
  req.platform = staff;
  if (permission && !staff.permissions.includes(permission)) {
    if (req.method !== "GET") {
      await audit(pool, req, "permission_denied", { target: `${req.method} ${req.originalUrl.split("?")[0]}`, result: "denied", details: { permission } });
    }
    throw new ApiError(403, "Your platform role does not include this action.");
  }
  next();
};

export async function transaction(fn, db = pool) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Writes one append-only audit record. Never pass credentials, message texts or customer data:
 * `before`/`after` are for the changed fields only.
 */
export async function audit(db, req, action, { merchant = null, target = null, reason = null, details = {}, before = null, after = null, result = "success" } = {}) {
  await db.query(
    `INSERT INTO platform_audit_logs(actor_id,actor_role,merchant_id,action,category,target,reason,details,previous_values,updated_values,request_id,result)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      req.user.id, req.platform?.role || "merchant_owner", merchant, action, CATEGORY_BY_ACTION[action] || "operations", target, reason,
      JSON.stringify(details), before && JSON.stringify(before), after && JSON.stringify(after), req.id ?? null, result,
    ]
  );
}

export const lockedMessage = "This merchant account is restricted. Contact StarPay support.";

export async function ensureOperational(id, db = pool) {
  const { rowCount } = await db.query("SELECT 1 FROM merchant_account_status WHERE merchant_id=$1 AND status IN ('suspended','closed')", [id]);
  if (rowCount) throw new ApiError(403, lockedMessage);
}

/** Status shown to the merchant while their account is restricted, otherwise null. */
export async function accountRestriction(id, db = pool) {
  const { rows: [row] } = await db.query(
    "SELECT status,reason,updated_at AS since FROM merchant_account_status WHERE merchant_id=$1 AND status IN ('suspended','closed')",
    [id]
  );
  return row ?? null;
}

// What a suspended merchant may still change. New sales, pairing and new card payments are refused;
// the /transactions service itself only lets a payment approved before the suspension be finished.
const OPEN_WHEN_RESTRICTED = [
  /^\/(support|notifications|billing)(\/|$)/,
  /^\/(staff\/sessions\/(login|logout)|shifts\/[^/]+\/close|reports\/z|registers\/heartbeat)$/,
  /^\/transactions(\/[^/]+\/(refund|receipt\/email))?$/,
  /^\/payments\/intents\/[^/]+\/cancel$/,
  /^\/compliance\/saft-exports$/,
  /^\/devices\/(sync-events\/ack|announcements\/ack|push-token)$/,
];
const STAFF_PATHS = /^\/(admin|auth\/admin|auth\/crypto-whitelist|billing\/admin)(\/|$)/;

/** Runs after sign-in on every request: keeps staff out of merchant APIs and restricted merchants read-mostly. */
export async function checkOperations(req, res, next) {
  const path = req.originalUrl.split("?")[0].toLowerCase().replace(/\/{2,}/g, "/").replace(/^\/api\/v1/, "").replace(/\/$/, "");
  if (req.user.role === "admin") {
    if (STAFF_PATHS.test(path) || (path === "/auth/me" && req.method === "GET")) return next();
    throw new ApiError(403, "Use the platform workspace.");
  }
  if (req.method === "GET" || OPEN_WHEN_RESTRICTED.some((re) => re.test(path))) return next();
  await ensureOperational(req.user.id);
  next();
}
