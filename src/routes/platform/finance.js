import { pool } from "../../config/db.js";
import { env } from "../../config/env.js";
import { cancelSubscription, choosePlan, planCatalog, recurringRevenue, resumeSubscription } from "../../services/billing.service.js";
import { audit, transaction } from "../../services/platformPolicy.js";
import { fail, filter, filterOption, has, like, maybeOne, one, option, paged, period, reason, rows, text } from "./shared.js";

const LIMIT_KEYS = ["registers", "branches", "staff", "teamMembers"];
const MAX_PRICE_ORE = 100_000_000;

export const INVOICES = `SELECT i.id,'SP-'||lpad(i.invoice_number::text,6,'0') AS number,i.merchant_id,u."companyName" AS company,i.plan,i.description,
  i.period_start,i.period_end,i.net_ore::int,i.vat_ore::int,i.gross_ore::int,i.currency,i.status,i.provider_reference AS reference,
  i.issued_at,i.due_at,i.paid_at,(i.status='open' AND i.due_at<now()) AS overdue
  FROM billing_invoices i JOIN "user" u ON u.id=i.merchant_id`;

/** StarPay's own invoices by day or month. Merchants' customer sales are never part of these figures. */
export const revenueSeries = (db, range) =>
  rows(
    db,
    `SELECT to_char(b,CASE WHEN $3='month' THEN 'YYYY-MM' ELSE 'YYYY-MM-DD' END) AS bucket,
     coalesce((SELECT sum(i.net_ore) FROM billing_invoices i WHERE i.status='paid' AND i.paid_at>=$1 AND i.paid_at<$2
       AND date_trunc($3,i.paid_at AT TIME ZONE 'Europe/Copenhagen')=b),0)::bigint AS net_ore
     FROM generate_series(date_trunc($3,$1::timestamptz AT TIME ZONE 'Europe/Copenhagen'),
       ($2::timestamptz AT TIME ZONE 'Europe/Copenhagen')-interval '1 second',('1 '||$3)::interval) b ORDER BY b`,
    [range.start, range.end, range.bucket]
  ).then((items) => items.map((r) => ({ bucket: r.bucket, value: Number(r.net_ore) })));

const EXCEPTION_KINDS = {
  failed: "p.kind<>'refund' AND p.status IN ('failed','declined')",
  pending: "p.status='pending'",
  unreceipted: "p.kind<>'refund' AND p.status='approved' AND p.transaction_id IS NULL AND p.created_at<now()-interval '5 minutes'",
  refund: "p.kind='refund' AND p.status<>'approved'",
};
export const EXCEPTION_FILTER = `NOT p.is_training AND (${Object.values(EXCEPTION_KINDS).map((sql) => `(${sql})`).join(" OR ")})`;

/** Nothing is called connected or settled unless a real provider has confirmed it. */
export const paymentProviderStatus = () => ({
  provider: env.PAYMENT_PROVIDER,
  connection: env.PAYMENT_PROVIDER === "simulated" ? "not_connected" : "unverified",
  settlement: "not_connected",
});

const ore = (raw, { optional = false } = {}) => {
  if (optional && (raw === null || raw === undefined)) return null;
  if (!Number.isSafeInteger(raw) || raw <= 0 || raw > MAX_PRICE_ORE) fail("Enter a valid price in øre.");
  return raw;
};
const whole = (raw, max, message) => {
  if (raw === null || raw === undefined) return null;
  if (!Number.isInteger(raw) || raw < 0 || raw > max) fail(message);
  return raw;
};

/** Validates a new plan, or a revision where everything left out keeps its current value. */
function planInput(body, before) {
  const pick = (key) => (body[key] === undefined ? before?.[key] : body[key]);
  const features = pick("features") ?? [];
  if (!Array.isArray(features) || features.length > 20) fail("A plan can list up to 20 features.");
  const archived = pick("archived") ?? false;
  if (typeof archived !== "boolean") fail("Invalid selection.");
  const limits = pick("limits") ?? {};
  return {
    name: text(pick("name"), 80, "Enter the plan name."),
    priceOre: ore(pick("priceOre")),
    yearlyPriceOre: ore(pick("yearlyPriceOre"), { optional: true }),
    extraRegisterOre: ore(pick("extraRegisterOre"), { optional: true }),
    trialDays: whole(pick("trialDays"), 365, "Trial days must be 0 to 365."),
    features: features.map((f) => text(f, 80, "Enter the feature name.")),
    limits: Object.fromEntries(LIMIT_KEYS.map((key) => [key, whole(limits[key], 1_000_000, "Invalid plan limits.")])),
    archived,
  };
}

export function financeRoutes(_admin, { get, post, patch }) {
  get("/finance/summary", "revenue", async (req) => {
    const range = await period(req);
    const recurring = await recurringRevenue();
    const totals = await one(
      pool,
      `SELECT coalesce(sum(net_ore) FILTER (WHERE status='paid' AND paid_at>=$1 AND paid_at<$2),0)::bigint AS collected_net,
       coalesce(sum(gross_ore) FILTER (WHERE status='paid' AND paid_at>=$1 AND paid_at<$2),0)::bigint AS collected_gross,
       coalesce(sum(gross_ore) FILTER (WHERE status='open'),0)::bigint AS outstanding,
       coalesce(sum(gross_ore) FILTER (WHERE status='open' AND due_at<now()),0)::bigint AS overdue,
       count(*) FILTER (WHERE status='open' AND due_at<now())::int AS overdue_count FROM billing_invoices`,
      [range.start, range.end]
    );
    // Churn: of the merchants inside a paid period on the first day, how many had cancelled by the last.
    const churn = await one(
      pool,
      `WITH paying AS (SELECT DISTINCT merchant_id FROM billing_invoices WHERE period_start<=$1 AND period_end>$1 AND status<>'void')
       SELECT count(*)::int AS at_start, count(*) FILTER (WHERE s.canceled_at>=$1 AND s.canceled_at<$2)::int AS canceled
       FROM paying p LEFT JOIN subscriptions s ON s.merchant_id=p.merchant_id`,
      [range.start, range.end]
    );
    const { trials } = await one(pool, "SELECT count(*)::int AS trials FROM subscriptions WHERE status='trialing'", []);
    return {
      period: { from: range.from, to: range.to },
      ...recurring,
      collectedNetOre: Number(totals.collected_net),
      collectedGrossOre: Number(totals.collected_gross),
      outstandingOre: Number(totals.outstanding),
      overdueOre: Number(totals.overdue),
      overdueCount: totals.overdue_count,
      trialMerchants: trials,
      churn: { atStart: churn.at_start, canceled: churn.canceled, pct: churn.at_start ? Math.round((churn.canceled / churn.at_start) * 1000) / 10 : null },
      series: await revenueSeries(pool, range),
    };
  });

  get("/finance/overdue", "invoices", (req) =>
    paged(
      pool,
      req,
      `SELECT i.merchant_id AS id,u."companyName" AS company,u.email,count(*)::int AS invoices,sum(i.gross_ore)::int AS gross_ore,min(i.due_at) AS oldest_due,s.status AS subscription
       FROM billing_invoices i JOIN "user" u ON u.id=i.merchant_id LEFT JOIN subscriptions s ON s.merchant_id=i.merchant_id
       WHERE i.status='open' AND i.due_at<now() AND concat_ws(' ',u."companyName",u.email) ILIKE $1 GROUP BY i.merchant_id,u."companyName",u.email,s.status`,
      [like(filter(req, "q"))],
      "oldest_due, id"
    )
  );

  get("/invoices", "invoices", (req) =>
    paged(
      pool,
      req,
      `${INVOICES} WHERE ($1='' OR i.merchant_id=$1) AND ($2='' OR i.status=$2 OR ($2='overdue' AND i.status='open' AND i.due_at<now()))`,
      [filter(req, "merchant"), filterOption(req, "status", ["open", "paid", "void", "overdue"])],
      "issued_at DESC, id"
    )
  );

  get("/plans", "subscriptions", async () => {
    const used = Object.fromEntries((await rows(pool, "SELECT plan,count(*)::int AS n FROM subscriptions WHERE status<>'trialing' GROUP BY plan")).map((r) => [r.plan, r.n]));
    return Object.values(await planCatalog()).map((p) => ({ ...p, merchants: used[p.code] ?? 0 }));
  });

  const savePlan = (create) => async (req) => {
    const code = text(create ? req.body.code : req.params.code, 20);
    if (!/^[a-z][a-z0-9_-]{1,19}$/.test(code)) fail("Use a short lowercase plan code.");
    const why = reason(req);
    return transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('plan-catalog'))");
      const before = (await planCatalog())[code];
      if (create === Boolean(before)) fail(create ? "A plan with this code already exists." : "Record not found.", create ? 409 : 404);
      const plan = planInput(req.body, before);
      if (plan.archived && code === "pro") fail("The trial uses this plan, so it cannot be archived.", 409);
      // A revision, never an edit: issued invoices and running periods keep the price they were sold at.
      const saved = await one(
        db,
        `INSERT INTO platform_plan_versions(code,name,price_ore,limits,archived,yearly_price_ore,extra_register_ore,trial_days,features)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,code`,
        [code, plan.name, plan.priceOre, JSON.stringify(plan.limits), plan.archived, plan.yearlyPriceOre, plan.extraRegisterOre, plan.trialDays, JSON.stringify(plan.features)]
      );
      await audit(db, req, "plan_revision", { target: code, reason: why, before: before ?? null, after: plan });
      return saved;
    });
  };
  post("/plans", "billing", savePlan(true));
  patch("/plans/:code", "billing", savePlan(false));

  const SUBSCRIPTIONS = `SELECT s.merchant_id AS id,u."companyName" AS company,s.plan,s.status,s.billing_interval,s.trial_ends_at,s.current_period_start,s.current_period_end,
    s.cancel_at_period_end,s.canceled_at,s.updated_at,
    (SELECT coalesce(sum(i.gross_ore),0) FROM billing_invoices i WHERE i.merchant_id=s.merchant_id AND i.status='open')::int AS unpaid_ore
    FROM subscriptions s JOIN "user" u ON u.id=s.merchant_id`;
  get("/subscriptions", "subscriptions", (req) =>
    paged(
      pool,
      req,
      `${SUBSCRIPTIONS} WHERE u."companyName" ILIKE $1 AND ($2='' OR s.status=$2) AND ($3='' OR s.plan=$3)`,
      [like(filter(req, "q")), filterOption(req, "status", ["trialing", "active", "past_due", "canceled", "expired"]), filter(req, "plan", 20)],
      "updated_at DESC, id"
    )
  );
  get("/subscriptions/:id", "subscriptions", async (req) => ({ subscription: await maybeOne(pool, `${SUBSCRIPTIONS} WHERE s.merchant_id=$1`, [req.params.id]) }));

  patch("/subscriptions/:id", "billing", async (req) => {
    const id = req.params.id;
    const why = reason(req);
    const action = option(req.body.action, ["plan", "cancel", "resume", "extend"]);
    const merchant = await one(pool, `SELECT u.id,s.plan,s.status,s.billing_interval,s.cancel_at_period_end FROM "user" u LEFT JOIN subscriptions s ON s.merchant_id=u.id WHERE u.role='merchant' AND u.id=$1`, [id]);
    const before = { plan: merchant.plan, status: merchant.status, interval: merchant.billing_interval, cancelAtPeriodEnd: merchant.cancel_at_period_end };
    if (action === "extend") {
      const days = req.body.days;
      if (!Number.isInteger(days) || days < 1 || days > 90) fail("Choose 1 to 90 days.");
      return transaction(async (db) => {
        // Also revives a trial that just ran out, so a late extension does not force a purchase.
        const row = await maybeOne(
          db,
          `UPDATE subscriptions SET status='trialing',trial_ends_at=greatest(now(),trial_ends_at)+make_interval(days=>$2::int),updated_at=now()
           WHERE merchant_id=$1 AND status IN ('trialing','expired') RETURNING trial_ends_at`,
          [id, days]
        );
        if (!row) fail("Only a trial can be extended.", 409);
        await audit(db, req, "trial_extended", { merchant: id, target: id, reason: why, before, after: { trialEndsAt: row.trial_ends_at }, details: { days } });
        return row;
      });
    }
    let after;
    if (action === "plan") {
      const interval = req.body.interval === undefined ? undefined : option(req.body.interval, ["month", "year"]);
      after = await choosePlan(id, text(req.body.plan, 20), req.user.id, { interval });
    } else after = await (action === "cancel" ? cancelSubscription : resumeSubscription)(id, req.user.id);
    await audit(pool, req, `subscription_${action}`, {
      merchant: id, target: id, reason: why, before,
      after: { plan: after.plan, status: after.status, interval: after.billingInterval, cancelAtPeriodEnd: after.cancelAtPeriodEnd },
    });
    return after;
  });

  get("/payment-exceptions", "exceptions", async (req) => {
    const kind = filterOption(req, "kind", Object.keys(EXCEPTION_KINDS));
    const detail = has(req, "payments");
    const page = await paged(
      pool,
      req,
      `SELECT p.id,p.merchant_id,u."companyName" AS company,r.name AS register,p.kind,p.status,p.created_at,
       CASE WHEN p.kind='refund' THEN 'refund' WHEN p.status='pending' THEN 'pending' WHEN p.status='approved' THEN 'unreceipted' ELSE 'failed' END AS issue
       ${detail ? ",p.amount_ore::int AS amount_ore,p.currency,p.failure_reason,p.provider_reference" : ""}
       FROM payment_intents p JOIN "user" u ON u.id=p.merchant_id LEFT JOIN pos_registers r ON r.id=p.register_id
       WHERE ($1='' OR p.merchant_id=$1) AND ${kind ? `NOT p.is_training AND ${EXCEPTION_KINDS[kind]}` : EXCEPTION_FILTER}`,
      [filter(req, "merchant")],
      "created_at DESC, id"
    );
    return { ...page, ...paymentProviderStatus() };
  });

  /** Payment health per merchant for the last 30 days (counts only). */
  get("/payments/health", "exceptions", async (req) => ({
    ...paymentProviderStatus(),
    ...(await paged(
      pool,
      req,
      `SELECT p.merchant_id AS id,u."companyName" AS company,count(*)::int AS payments,count(*) FILTER (WHERE p.status='approved')::int AS approved,
       ${Object.entries(EXCEPTION_KINDS).map(([name, sql]) => `count(*) FILTER (WHERE ${sql})::int AS ${name}`).join(",")}
       FROM payment_intents p JOIN "user" u ON u.id=p.merchant_id WHERE NOT p.is_training AND p.created_at>now()-interval '30 days' AND ($1='' OR p.merchant_id=$1)
       GROUP BY p.merchant_id,u."companyName"`,
      [filter(req, "merchant")],
      "unreceipted DESC, failed DESC, company, id"
    )),
  }));
}
