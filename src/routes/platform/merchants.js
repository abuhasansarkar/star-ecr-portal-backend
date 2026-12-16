import { auth } from "../../config/auth.js";
import { pool } from "../../config/db.js";
import { env } from "../../config/env.js";
import { isMailerConfigured, sendMail } from "../../config/mailer.js";
import { audit, platformOnly, transaction } from "../../services/platformPolicy.js";
import { sendCvrOwnershipCode } from "../../services/cvrVerification.service.js";
import { isSaftSigningConfigured } from "../../utils/saftSignature.js";
import { fail, filter, filterOption, has, like, lockMerchant, maybeOne, notifyMerchant, one, optionalText, paged, reason, rows, text } from "./shared.js";

/**
 * One row per merchant. Account status, CVR verification and subscription are three separate fields;
 * `lifecycle` is worked out from them, so it can never disagree with the records behind it.
 */
const BASE = `SELECT u.id, u."companyName" AS company, u.cvr, u.name AS owner, u.email, u."mobileNo" AS phone, u."countryCode" AS country,
  coalesce(u."isCryptoOnly",false) AS international, u."createdAt" AS created_at, u."emailVerified" AS email_verified,
  u."cvrVerifiedAt" AS cvr_verified_at, u."cvrVerificationMethod" AS cvr_method,
  CASE WHEN u."cvrVerifiedAt" IS NOT NULL THEN 'verified' WHEN u.cvr IS NULL THEN 'missing' ELSE 'pending' END AS verification,
  coalesce(s.status,'active') AS account_status, s.status IS NOT NULL AS reviewed, s.reason AS status_reason, s.updated_at AS status_since,
  b.plan, b.status AS subscription, b.trial_ends_at, b.billing_interval, b.current_period_end, b.cancel_at_period_end,
  (SELECT count(*) FROM branches x WHERE x.merchant_id=u.id AND x.active)::int AS branches,
  (SELECT count(*) FROM pos_device_tokens x WHERE x.merchant_id=u.id AND x.revoked_at IS NULL)::int AS devices,
  EXISTS(SELECT 1 FROM pos_staff_accounts x WHERE x.merchant_id=u.id AND x.active) AS has_staff,
  EXISTS(SELECT 1 FROM taxes x WHERE x.merchant_id=u.id AND x.is_active) AS has_tax,
  EXISTS(SELECT 1 FROM pos_transactions x WHERE x.merchant_id=u.id) AS has_sales,
  greatest(u."lastLoginAt",(SELECT max(x.last_heartbeat_at) FROM pos_registers x WHERE x.merchant_id=u.id)) AS last_activity
  FROM "user" u LEFT JOIN merchant_account_status s ON s.merchant_id=u.id LEFT JOIN subscriptions b ON b.merchant_id=u.id
  WHERE u.role='merchant'`;
export const DIRECTORY = `SELECT m.*, CASE
  WHEN account_status IN ('suspended','closed') THEN account_status
  WHEN reviewed THEN 'active'
  WHEN cvr IS NULL OR NOT email_verified THEN 'registered'
  WHEN cvr_verified_at IS NULL THEN 'pending_verification'
  WHEN branches=0 OR devices=0 THEN 'onboarding'
  WHEN NOT has_staff OR NOT has_tax OR NOT has_sales THEN 'training'
  ELSE 'ready_for_review' END AS lifecycle FROM (${BASE}) m`;

const SORTS = { created_at: "created_at", company: "lower(company)", last_activity: "last_activity", devices: "devices", branches: "branches" };
export const LIFECYCLES = ["registered", "pending_verification", "onboarding", "training", "ready_for_review", "active", "suspended", "closed"];

/** Search, filters and sorting shared by the directory page and its CSV export. */
function directoryQuery(req) {
  const day = (name) => {
    const value = filter(req, name);
    if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)))) fail("Use dates as YYYY-MM-DD.");
    return value || null;
  };
  // Owner and email are searched only for roles that may see them.
  const searched = has(req, "contacts") ? "id,company,cvr,owner,email,phone" : "id,company,cvr";
  const params = [
    like(filter(req, "q")),
    filterOption(req, "status", ["active", "suspended", "closed"]),
    filterOption(req, "lifecycle", LIFECYCLES),
    filterOption(req, "subscription", ["trialing", "active", "past_due", "canceled", "expired", "none"]),
    filterOption(req, "verification", ["verified", "pending", "missing"]),
    filter(req, "country", 2).toUpperCase(),
    day("from"),
    day("to"),
    filter(req, "international") === "true",
  ];
  const select = `SELECT * FROM (${DIRECTORY}) d WHERE concat_ws(' ',${searched}) ILIKE $1
    AND ($2='' OR account_status=$2) AND ($3='' OR lifecycle=$3)
    AND ($4='' OR coalesce(subscription,'none')=$4) AND ($5='' OR verification=$5) AND ($6='' OR country=$6)
    AND ($7::date IS NULL OR created_at >= $7::date::timestamp AT TIME ZONE 'Europe/Copenhagen')
    AND ($8::date IS NULL OR created_at < ($8::date+1)::timestamp AT TIME ZONE 'Europe/Copenhagen')
    AND (NOT $9 OR international)`;
  const column = SORTS[filter(req, "sort")] ?? SORTS.created_at;
  const order = `${column} ${filter(req, "dir") === "asc" ? "ASC" : "DESC"} NULLS LAST, id`;
  return { select, params, order };
}

const INTERNAL_FIELDS = ["has_staff", "has_tax", "has_sales"];
/** Leaves out what the role does not need: contact details, and billing for roles without subscriptions. */
function visible(req, merchant) {
  const hidden = [...INTERNAL_FIELDS];
  if (!has(req, "contacts")) hidden.push("email", "phone");
  if (!has(req, "contacts") && !has(req, "assist")) hidden.push("owner");
  if (!has(req, "subscriptions")) hidden.push("plan", "subscription", "trial_ends_at", "billing_interval", "current_period_end", "cancel_at_period_end");
  return Object.fromEntries(Object.entries(merchant).filter(([key]) => !hidden.includes(key)));
}

export const loadMerchant = (db, id) => one(db, `SELECT * FROM (${DIRECTORY}) d WHERE id=$1`, [id]);

async function readiness(db, merchant) {
  const [config] = await rows(
    db,
    `SELECT EXISTS(SELECT 1 FROM pos_registers p JOIN pos_device_tokens d ON d.register_id=p.id
       WHERE p.merchant_id=$1 AND p.branch_id IS NOT NULL AND d.revoked_at IS NULL) AS paired,
     EXISTS(SELECT 1 FROM pos_transactions WHERE merchant_id=$1 AND is_training) AS training,
     EXISTS(SELECT 1 FROM z_reports WHERE merchant_id=$1) AS closing`,
    [merchant.id]
  );
  const check = (key, done, required) => ({ key, done: Boolean(done), required });
  return {
    checks: [
      check("email_verified", merchant.email_verified, true),
      check("cvr_verified", merchant.cvr_verified_at, true),
      check("branch", merchant.branches, true),
      check("register_paired", config.paired, true),
      check("staff", merchant.has_staff, false),
      check("taxes", merchant.has_tax, false),
      check("training_sale", config.training, false),
      check("daily_closing", config.closing, false),
      check("fiscal_signing", isSaftSigningConfigured(), false),
      // The simulator never moves money, so it does not count as a connected provider.
      check("payment_provider", env.PAYMENT_PROVIDER !== "simulated", false),
    ],
  };
}

const csvCell = (value) => {
  let cell = value instanceof Date ? value.toISOString() : String(value ?? "");
  if (/^[=+\-@\t\r]/.test(cell) && !/^[-+]?[\d .,]+$/.test(cell)) cell = `'${cell}`;
  return /[",;\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
};
const EXPORT_COLUMNS = ["id", "company", "cvr", "owner", "email", "phone", "country", "branches", "devices", "plan", "subscription", "verification", "account_status", "lifecycle", "created_at", "last_activity"];
const EXPORT_LIMIT = 10_000;

const requireMailer = () => {
  if (!isMailerConfigured()) fail("Configure email delivery first.", 503);
};
export function emailAddress(raw) {
  const email = text(raw, 254, "Enter a valid email.").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("Enter a valid email.");
  return email;
}

/** Allowed account changes: action -> [statuses it starts from, resulting status]. */
const TRANSITIONS = {
  activate: { permission: "activate", from: ["unreviewed"], to: "active" },
  suspend: { permission: "suspend", from: ["unreviewed", "active"], to: "suspended" },
  reactivate: { permission: "suspend", from: ["suspended"], to: "active" },
  close: { permission: "suspend", from: ["suspended"], to: "closed" },
};

export function merchantRoutes(admin, { get, post }) {
  get("/merchants", "directory", async (req) => {
    const { select, params, order } = directoryQuery(req);
    const page = await paged(pool, req, select, params, order);
    return { ...page, items: page.items.map((m) => visible(req, m)) };
  });

  admin.get("/merchants/export", platformOnly("export"), async (req, res) => {
    const { select, params, order } = directoryQuery(req);
    const items = await rows(pool, `${select} ORDER BY ${order} LIMIT ${EXPORT_LIMIT}`, params);
    await audit(pool, req, "merchant_export", { details: { rows: items.length } });
    const csv = [EXPORT_COLUMNS, ...items.map((m) => EXPORT_COLUMNS.map((c) => m[c]))].map((line) => line.map(csvCell).join(";")).join("\r\n");
    res.set({ "Content-Disposition": 'attachment; filename="starpay-merchants.csv"', "Cache-Control": "no-store" }).type("text/csv; charset=utf-8").send(`﻿${csv}`);
  });

  post("/merchants/invite", "invite", async (req) => {
    const email = emailAddress(req.body.email);
    const company = optionalText(req.body.company, 120);
    requireMailer();
    if (await maybeOne(pool, 'SELECT 1 FROM "user" WHERE lower(email)=$1', [email])) fail("This email already has a StarPay account.", 409);
    const url = `${env.CLIENT_URL}/signup`;
    const body = `${company ? `${company} er inviteret til StarPay` : "Du er inviteret til StarPay"}. Opret virksomheden her: ${url}`;
    const { delivered } = await sendMail({ to: email, subject: "Invitation til StarPay", text: body, html: body.replace(/&/g, "&amp;").replace(/</g, "&lt;") });
    if (!delivered) fail("The invitation email could not be sent. Please try again shortly.", 502);
    await audit(pool, req, "merchant_invited", { target: email });
    return { sent: true };
  });

  get("/merchants/:id", "directory", async (req) => visible(req, await loadMerchant(pool, req.params.id)));

  get("/merchants/:id/business", "directory", async (req) => {
    const info = await one(
      pool,
      `SELECT "companyName" AS company,cvr,"addressStreet" AS street,"addressNumber" AS number,"postCode" AS postcode,city,"countryCode" AS country,
       coalesce("isCryptoOnly",false) AS international,"cvrVerifiedAt" AS cvr_verified_at,"cvrVerificationMethod" AS cvr_method,
       "termsAcceptedAt" AS terms_accepted_at,"termsVersion" AS terms_version FROM "user" WHERE id=$1 AND role='merchant'`,
      [req.params.id]
    );
    return info;
  });

  get("/merchants/:id/team", "team", (req) =>
    rows(
      pool,
      `SELECT m.id,u.name,m.role,coalesce(u."twoFactorEnabled",false) AS two_factor,u."lastLoginAt" AS last_login,m.suspended_at,m.access_expires_at,m.created_at
       FROM team_members m JOIN "user" u ON u.id=m.user_id WHERE m.merchant_id=$1 AND m.disabled_at IS NULL ORDER BY u.name`,
      [req.params.id]
    )
  );

  get("/merchants/:id/branches", "directory", (req) =>
    rows(
      pool,
      `SELECT b.id,b.name,b.address_street,b.address_postal,b.address_city,b.active,
       (SELECT count(*) FROM pos_registers r JOIN pos_device_tokens d ON d.register_id=r.id AND d.revoked_at IS NULL WHERE r.branch_id=b.id)::int AS devices
       FROM branches b WHERE b.merchant_id=$1 ORDER BY b.active DESC,b.name`,
      [req.params.id]
    )
  );

  get("/merchants/:id/readiness", "activate", async (req) => readiness(pool, await loadMerchant(pool, req.params.id)));

  /** Account status changes, plus the audit records this role may read. */
  get("/merchants/:id/history", "directory", async (req) => {
    const statuses = await rows(pool, "SELECT id,previous_status,status,reason,actor_role,created_at FROM merchant_status_history WHERE merchant_id=$1 ORDER BY id DESC LIMIT 50", [req.params.id]);
    const activity = has(req, "activate")
      ? await rows(
          pool,
          `SELECT a.id,a.action,a.actor_role,u.name AS actor,a.reason,a.result,a.created_at FROM platform_audit_logs a LEFT JOIN "user" u ON u.id=a.actor_id
           WHERE a.merchant_id=$1 AND ($2 OR a.category IN ('operations','support')) ORDER BY a.id DESC LIMIT 100`,
          [req.params.id, has(req, "audit_all")]
        )
      : [];
    return { statuses, activity };
  });

  /** Messages StarPay sent this merchant. The merchant's own stock and cash alerts are not shown. */
  get("/merchants/:id/notifications", "tickets_all", (req) =>
    rows(
      pool,
      `SELECT id,type,severity,title,read_at,emailed_at,created_at FROM notifications WHERE merchant_id=$1
       AND type IN ('platform_notice','support_notice','trial_ending','trial_expired','invoice_issued','invoice_overdue') ORDER BY created_at DESC LIMIT 50`,
      [req.params.id]
    )
  );

  for (const [action, { permission, from, to }] of Object.entries(TRANSITIONS)) {
    post(`/merchants/:id/${action}`, permission, (req) =>
      transaction(async (db) => {
        const id = req.params.id;
        const why = reason(req);
        // Same lock as a sale and a pairing, so a suspension never lands in the middle of one.
        await lockMerchant(db, id);
        const merchant = await loadMerchant(db, id);
        const current = merchant.reviewed ? merchant.account_status : "unreviewed";
        if (!from.includes(current)) fail(`This account is ${current === "unreviewed" ? "not activated yet" : current}, so it cannot be changed this way.`, 409);
        if (action === "activate") {
          const missing = (await readiness(db, merchant)).checks.filter((c) => c.required && !c.done).map((c) => c.key.replaceAll("_", " "));
          if (missing.length) fail(`Not ready for activation. Missing: ${missing.join(", ")}.`, 409);
        }
        // Pairing is blocked during a suspension, so only the CVR is required to lift it.
        if (action === "reactivate" && !merchant.cvr_verified_at) fail("Verify the CVR before reactivating this account.", 409);
        if (action === "close") {
          if (["active", "past_due"].includes(merchant.subscription) && !merchant.cancel_at_period_end) fail("Cancel the subscription before closing the account.", 409);
          if (await maybeOne(db, "SELECT 1 FROM payment_intents WHERE merchant_id=$1 AND status='pending' AND NOT is_training LIMIT 1", [id])) fail("A card payment is still pending. Wait until it is settled.", 409);
        }
        await db.query(
          `INSERT INTO merchant_account_status(merchant_id,status,reason) VALUES($1,$2,$3)
           ON CONFLICT(merchant_id) DO UPDATE SET status=excluded.status,reason=excluded.reason,updated_at=now()`,
          [id, to, why]
        );
        await db.query(
          "INSERT INTO merchant_status_history(merchant_id,previous_status,status,reason,actor_id,actor_role) VALUES($1,$2,$3,$4,$5,$6)",
          [id, merchant.reviewed ? merchant.account_status : null, to, why, req.user.id, req.platform.role]
        );
        await audit(db, req, `merchant_${action}`, { merchant: id, target: id, reason: why, before: { status: current }, after: { status: to } });
        await notifyMerchant(db, id, `Your StarPay account is ${to}`, why);
        return { status: to };
      })
    );
  }

  /** Sends the merchant what is missing: the email code first, then the CVR ownership code. */
  post("/merchants/:id/resend-verification", "verify", async (req) => {
    const merchant = await loadMerchant(pool, req.params.id);
    requireMailer();
    let sent;
    if (!merchant.email_verified) {
      await auth.api.sendVerificationOTP({ body: { email: merchant.email, type: "email-verification" } });
      sent = "email";
    } else if (merchant.verification === "pending") {
      await sendCvrOwnershipCode(merchant.id);
      sent = "cvr";
    } else fail("Nothing is waiting for verification on this account.", 409);
    await audit(pool, req, "verification_resent", { merchant: merchant.id, target: merchant.id, details: { sent } });
    return { sent };
  });

  /** Sends a password reset code to the owner's own registered email. Staff never see or set it. */
  post("/merchants/:id/recovery", "activate", async (req) => {
    const merchant = await loadMerchant(pool, req.params.id);
    const why = reason(req);
    requireMailer();
    if (!merchant.email_verified) fail("The owner's email is not verified, so the account cannot be recovered by email.", 409);
    await auth.api.sendVerificationOTP({ body: { email: merchant.email, type: "forget-password" } });
    await audit(pool, req, "account_recovery_sent", { merchant: merchant.id, target: merchant.id, reason: why });
    return { sent: true };
  });
}
