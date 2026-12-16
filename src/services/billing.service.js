import { and, desc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { env } from "../config/env.js";
import { billingInvoices, branches, posDeviceTokens, posRegisters, posStaffAccounts, subscriptions, teamInvitations, teamMembers, user } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { recordConfigAudit } from "../utils/audit.js";
import { escapeHtml, formatDateTimeDa, formatOreDa } from "../utils/html.js";
import { oreToDkk } from "../utils/pricing.js";
import { getBillingProvider } from "./billing/index.js";
import { createNotification } from "./notification.service.js";

/**
 * StarPay plans. Prices are monthly, in øre, excluding Danish VAT. `null` = unlimited.
 * Business decision: adjust prices and limits here (they are not merchant-editable).
 */
export const PLANS = {
  starter: { code: "starter", name: "Starter", priceOre: env.BILLING_PRICE_STARTER_ORE, limits: { registers: 1, branches: 1, staff: 5, teamMembers: 1 } },
  business: { code: "business", name: "Business", priceOre: env.BILLING_PRICE_BUSINESS_ORE, limits: { registers: 3, branches: 3, staff: 25, teamMembers: 5 } },
  pro: { code: "pro", name: "Pro", priceOre: env.BILLING_PRICE_PRO_ORE, limits: { registers: null, branches: null, staff: null, teamMembers: null } },
};
export const PLAN_CODES = Object.keys(PLANS);

// Optional parts of a plan. They are set per price revision in the platform console.
const PLAN_EXTRAS = { yearlyPriceOre: null, extraRegisterOre: null, trialDays: null, features: [], archived: false };

/** Every price revision, oldest first. There are only ever a handful per plan. */
async function loadRevisions(executor) {
  const { rows } = await executor.execute(sql`
    SELECT code, name, price_ore, limits, archived, yearly_price_ore, extra_register_ore, trial_days, features, effective_at
    FROM platform_plan_versions ORDER BY effective_at, id`);
  return rows.map((r) => ({
    effectiveAt: new Date(r.effective_at),
    plan: {
      code: r.code, name: r.name, priceOre: r.price_ore, limits: r.limits, archived: r.archived,
      yearlyPriceOre: r.yearly_price_ore, extraRegisterOre: r.extra_register_ore, trialDays: r.trial_days, features: r.features ?? [],
    },
  }));
}

function buildCatalog(revisions, asOf = null) {
  const plans = Object.create(null);
  for (const plan of Object.values(PLANS)) plans[plan.code] = { ...PLAN_EXTRAS, ...plan };
  for (const { plan, effectiveAt } of revisions) {
    if (!asOf || effectiveAt <= asOf || !(plan.code in plans)) plans[plan.code] = plan;
  }
  return plans;
}

/**
 * The plan catalog: the built-in plans overlaid with the newest revision of each plan made in the
 * platform console. With `asOf`, plans keep the price they had then (a paid period never changes price);
 * a plan first created after that date is included at its first price.
 */
export const planCatalog = async (executor = db, asOf = null) => buildCatalog(await loadRevisions(executor), asOf);

/** Registers beyond the plan's included number, when the plan sells them. */
function extraRegisterCount(plan, registers) {
  return plan.extraRegisterOre && plan.limits.registers !== null ? Math.max(0, registers - plan.limits.registers) : 0;
}

/** What one billing period costs excl. VAT, with its invoice text. A yearly period has 12 months of extra registers. */
function periodCharge(plan, interval, registers) {
  const yearly = interval === "year" && Boolean(plan.yearlyPriceOre);
  const extra = extraRegisterCount(plan, registers);
  const months = yearly ? 12 : 1;
  return {
    interval: yearly ? "year" : "month",
    months,
    netOre: (yearly ? plan.yearlyPriceOre : plan.priceOre) + extra * (plan.extraRegisterOre ?? 0) * months,
    description: `StarPay ${plan.name}, ${yearly ? "yearly" : "monthly"} subscription${extra ? ` incl. ${extra} additional register${extra > 1 ? "s" : ""}` : ""}`,
  };
}

const VAT_RATE_BPS = 2500;
const TRIAL_PLAN = "pro"; // the trial includes everything
const INACTIVE = new Set(["expired", "canceled", "past_due"]);
const RESOURCE_LABELS = { registers: "registers", branches: "branches", staff: "staff accounts", teamMembers: "team members" };
const DAY_MS = 24 * 60 * 60 * 1000;

function addMonths(date, months) {
  const d = new Date(date.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

const invoiceLabel = (n) => `SP-${String(n).padStart(6, "0")}`;

function serializePlan(p) {
  const inclVat = (ore) => oreToDkk(ore + Math.round((ore * VAT_RATE_BPS) / 10000));
  return {
    code: p.code,
    name: p.name,
    price: oreToDkk(p.priceOre),
    priceInclVat: inclVat(p.priceOre),
    yearlyPrice: p.yearlyPriceOre ? oreToDkk(p.yearlyPriceOre) : null,
    yearlyPriceInclVat: p.yearlyPriceOre ? inclVat(p.yearlyPriceOre) : null,
    extraRegisterPrice: p.extraRegisterOre ? oreToDkk(p.extraRegisterOre) : null,
    features: p.features ?? [],
    limits: p.limits,
  };
}

function serializeSubscription(s,plans=PLANS) {
  return {
    plan: s.plan,
    planName: plans[s.plan]?.name ?? s.plan,
    status: s.status,
    billingInterval: s.billingInterval,
    provider: s.provider,
    trialEndsAt: s.trialEndsAt,
    currentPeriodStart: s.currentPeriodStart,
    currentPeriodEnd: s.currentPeriodEnd,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    canceledAt: s.canceledAt,
  };
}

function serializeInvoice(i) {
  return {
    id: i.id,
    invoiceNumber: invoiceLabel(i.invoiceNumber),
    plan: i.plan,
    description: i.description,
    periodStart: i.periodStart,
    periodEnd: i.periodEnd,
    net: oreToDkk(i.netOre),
    vatRate: i.vatRateBps / 100,
    vat: oreToDkk(i.vatOre),
    gross: oreToDkk(i.grossOre),
    currency: i.currency,
    status: i.status,
    issuedAt: i.issuedAt,
    dueAt: i.dueAt,
    paidAt: i.paidAt,
    overdue: i.status === "open" && i.dueAt.getTime() < Date.now(),
  };
}

const trialDaysOf = (plans) => plans[TRIAL_PLAN].trialDays ?? env.BILLING_TRIAL_DAYS;

async function ensureSubscriptionRow(tx, merchantId) {
  const load = async () => (await tx.select().from(subscriptions).where(eq(subscriptions.merchantId, merchantId)).for("update").limit(1))[0];
  const existing = await load();
  if (existing) return existing;
  const trialEndsAt = new Date(Date.now() + trialDaysOf(await planCatalog(tx)) * DAY_MS);
  await tx
    .insert(subscriptions)
    .values({ merchantId, plan: TRIAL_PLAN, status: "trialing", provider: getBillingProvider().name, trialEndsAt })
    .onConflictDoNothing();
  return load();
}

async function hasOverdueInvoice(tx, merchantId, now) {
  const [row] = await tx
    .select({ id: billingInvoices.id, invoiceNumber: billingInvoices.invoiceNumber, dueAt: billingInvoices.dueAt })
    .from(billingInvoices)
    .where(and(eq(billingInvoices.merchantId, merchantId), eq(billingInvoices.status, "open"), lte(billingInvoices.dueAt, now)))
    .orderBy(billingInvoices.dueAt)
    .limit(1);
  return row ?? null;
}

/** Creates an invoice, asks the billing provider to collect it, and tells the merchant. */
async function issueInvoice(tx, merchantId, { plan, description, periodStart, periodEnd, netOre }) {
  const provider = getBillingProvider();
  const [merchant] = await tx.select().from(user).where(eq(user.id, merchantId)).limit(1);
  const buyer = {
    companyName: merchant?.companyName || merchant?.name || "",
    cvr: merchant?.cvr || "",
    address: [merchant?.addressStreet, merchant?.addressNumber].filter(Boolean).join(" "),
    postCodeCity: [merchant?.postCode, merchant?.city].filter(Boolean).join(" "),
    email: merchant?.email || "",
  };
  const vatOre = Math.round((netOre * VAT_RATE_BPS) / 10000);
  const issuedAt = new Date();
  const [draft] = await tx
    .insert(billingInvoices)
    .values({
      merchantId,
      plan,
      description,
      periodStart,
      periodEnd,
      netOre,
      vatRateBps: VAT_RATE_BPS,
      vatOre,
      grossOre: netOre + vatOre,
      status: "open",
      provider: provider.name,
      buyer,
      issuedAt,
      dueAt: new Date(issuedAt.getTime() + env.BILLING_PAYMENT_TERMS_DAYS * DAY_MS),
    })
    .returning();
  const result = await provider.chargeInvoice({ invoice: draft, merchant });
  const [invoice] = await tx
    .update(billingInvoices)
    .set({ status: result.status === "paid" ? "paid" : "open", providerReference: result.providerReference ?? null, paidAt: result.status === "paid" ? new Date() : null })
    .where(eq(billingInvoices.id, draft.id))
    .returning();
  await createNotification(tx, {
    merchantId,
    type: "invoice_issued",
    severity: "info",
    title: `Invoice ${invoiceLabel(invoice.invoiceNumber)} issued`,
    body: `${formatOreDa(invoice.grossOre)} DKK incl. VAT${invoice.status === "paid" ? ", paid" : ""}.`,
    link: "/dashboard/billing",
    data: { invoiceId: invoice.id, invoiceNumber: invoiceLabel(invoice.invoiceNumber), amount: oreToDkk(invoice.grossOre), status: invoice.status, dueAt: invoice.dueAt.toISOString() },
    dedupeKey: `invoice:${invoice.id}`,
  });
  return invoice;
}

/**
 * Brings the subscription up to date: ends trials, renews periods (one invoice per month that has
 * started), applies scheduled cancellations, and flags overdue invoices. Runs lazily on read.
 */
async function syncSubscription(tx, merchantId) {
  const sub = await ensureSubscriptionRow(tx, merchantId);
  const now = new Date();
  const patch = {};

  if (sub.status === "trialing" && sub.trialEndsAt && sub.trialEndsAt <= now) {
    patch.status = "expired";
    await createNotification(tx, {
      merchantId,
      type: "trial_expired",
      severity: "critical",
      title: "Your free trial has ended",
      body: "Sales keep working. Choose a plan to add registers, branches, staff or team members again.",
      link: "/dashboard/billing",
      data: { trialEndsAt: sub.trialEndsAt.toISOString() },
      dedupeKey: `trial_expired:${sub.trialEndsAt.toISOString()}`,
    });
  }

  if (sub.status === "past_due") {
    if (!(await hasOverdueInvoice(tx, merchantId, now))) patch.status = "active";
    // Canceled while an invoice was overdue: it still ends with the period (the invoice stays due).
    else if (sub.cancelAtPeriodEnd && sub.currentPeriodEnd && sub.currentPeriodEnd <= now) {
      Object.assign(patch, { status: "canceled", canceledAt: sub.currentPeriodEnd });
    }
  }
  const status = patch.status ?? sub.status;

  if (status === "active") {
    let periodStart = sub.currentPeriodStart;
    let periodEnd = sub.currentPeriodEnd;
    for (let i = 0; i < 24 && periodEnd && periodEnd <= now; i++) {
      if (sub.cancelAtPeriodEnd) {
        Object.assign(patch, { status: "canceled", canceledAt: periodEnd });
        break;
      }
      if (await hasOverdueInvoice(tx, merchantId, now)) break;
      const plan = (await planCatalog(tx,periodEnd))[sub.plan];
      // Falls back to monthly when the plan no longer has a yearly price.
      const charge = periodCharge(plan, sub.billingInterval, plan.extraRegisterOre ? (await getUsage(tx, merchantId)).registers : 0);
      periodStart = periodEnd;
      periodEnd = addMonths(periodStart, charge.months);
      await issueInvoice(tx, merchantId, { plan: plan.code, description: charge.description, periodStart, periodEnd, netOre: charge.netOre });
      Object.assign(patch, { currentPeriodStart: periodStart, currentPeriodEnd: periodEnd, billingInterval: charge.interval });
    }
    const overdue = (patch.status ?? status) === "active" ? await hasOverdueInvoice(tx, merchantId, now) : null;
    if (overdue) {
      patch.status = "past_due";
      await createNotification(tx, {
        merchantId,
        type: "invoice_overdue",
        severity: "critical",
        title: `Invoice ${invoiceLabel(overdue.invoiceNumber)} is overdue`,
        body: "Pay the invoice to keep adding registers, branches, staff and team members.",
        link: "/dashboard/billing",
        data: { invoiceId: overdue.id, invoiceNumber: invoiceLabel(overdue.invoiceNumber), dueAt: overdue.dueAt.toISOString() },
        dedupeKey: `invoice_overdue:${overdue.id}`,
      });
    }
  }

  if (!Object.keys(patch).length) return sub;
  const [updated] = await tx
    .update(subscriptions)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(subscriptions.merchantId, merchantId))
    .returning();
  return updated;
}

export async function getUsage(executor, merchantId) {
  const since = new Date(Date.now() - 30 * DAY_MS);
  const now = new Date();
  // Sequential on purpose: this also runs inside a transaction, where one connection must not be
  // given parallel queries.
  const count = async (query) => (await query)[0].n;
  const n = sql`COUNT(*)::int`;
  // A register counts while it is in use: heard from (or added) in the last 30 days. Once its device is
  // revoked it makes room for the replacement.
  const registers = await count(
    executor
      .select({ n })
      .from(posRegisters)
      .where(
        and(
          eq(posRegisters.merchantId, merchantId),
          or(gt(posRegisters.lastHeartbeatAt, since), gt(posRegisters.createdAt, since)),
          sql`NOT (EXISTS (SELECT 1 FROM ${posDeviceTokens} WHERE ${posDeviceTokens.registerId} = ${posRegisters.id})
            AND NOT EXISTS (SELECT 1 FROM ${posDeviceTokens} WHERE ${posDeviceTokens.registerId} = ${posRegisters.id} AND ${posDeviceTokens.revokedAt} IS NULL))`
        )
      )
  );
  const branchCount = await count(executor.select({ n }).from(branches).where(and(eq(branches.merchantId, merchantId), eq(branches.active, true))));
  const staff = await count(executor.select({ n }).from(posStaffAccounts).where(and(eq(posStaffAccounts.merchantId, merchantId), eq(posStaffAccounts.active, true))));
  const members = await count(executor.select({ n }).from(teamMembers).where(and(eq(teamMembers.merchantId, merchantId), isNull(teamMembers.disabledAt))));
  const invites = await count(
    executor
      .select({ n })
      .from(teamInvitations)
      .where(and(eq(teamInvitations.merchantId, merchantId), isNull(teamInvitations.acceptedAt), isNull(teamInvitations.revokedAt), gt(teamInvitations.expiresAt, now)))
  );
  return { registers, branches: branchCount, staff, teamMembers: members + invites };
}

function effectiveLimits(sub,plans) {
  return plans[sub.status === "trialing" ? TRIAL_PLAN : sub.plan]?.limits ?? PLANS.starter.limits;
}

export async function getBillingOverview(merchantId) {
  const sub = await db.transaction((tx) => syncSubscription(tx, merchantId));
  const [usage, invoices, plans, current] = await Promise.all([
    getUsage(db, merchantId),
    db.select().from(billingInvoices).where(eq(billingInvoices.merchantId, merchantId)).orderBy(desc(billingInvoices.issuedAt), desc(billingInvoices.invoiceNumber)).limit(24),
    planCatalog(),planCatalog(db,sub.currentPeriodStart),
  ]);
  const provider = getBillingProvider();
  return {
    subscription: serializeSubscription(sub,current),
    active: !INACTIVE.has(sub.status),
    limits: effectiveLimits(sub,current),
    usage,
    plans: Object.values(plans).filter(p=>!p.archived).map(serializePlan),
    invoices: invoices.map(serializeInvoice),
    provider: { name: provider.name, label: provider.label, simulated: provider.simulated },
    trialDays: trialDaysOf(plans),
  };
}

/**
 * Guard used before adding a register, branch, staff account or team member. Sales, refunds and
 * reports are never blocked by billing: a till must keep working even when an invoice is late.
 * `replacing`: how many counted items the new one takes the place of.
 */
export async function assertWithinPlanLimit(merchantId, resource, { replacing = 0 } = {}) {
  const sub = await db.transaction((tx) => syncSubscription(tx, merchantId));
  const label = RESOURCE_LABELS[resource] || resource;
  if (INACTIVE.has(sub.status)) {
    const why = sub.status === "past_due" ? "an invoice is overdue" : sub.status === "expired" ? "your free trial has ended" : "your subscription is canceled";
    throw new ApiError(402, `You cannot add more ${label} because ${why}. Open Billing to choose a plan or pay the invoice.`);
  }
  const current=await planCatalog(db,sub.currentPeriodStart);
  const limit = effectiveLimits(sub,current)[resource];
  if (limit === null || limit === undefined) return;
  const usage = await getUsage(db, merchantId);
  // Plans that sell additional registers have no hard limit on them: the extra ones are invoiced.
  if (resource === "registers" && sub.status === "active" && current[sub.plan]?.extraRegisterOre) return;
  if (usage[resource] - replacing >= limit) {
    throw new ApiError(403, `Your ${current[sub.plan].name} plan includes ${limit} ${label}. Upgrade your plan on the Billing page to add more.`);
  }
}

/**
 * Starts a paid plan (from a trial, after expiry/cancellation) or changes plan mid-period.
 * `interval` ("month" or "year") keeps the current one when left out.
 */
export async function choosePlan(merchantId, planCode, actorUserId = merchantId, { interval: wanted } = {}) {
  const plan = (await planCatalog())[planCode];
  if (!plan || plan.archived) throw new ApiError(400, "Choose a valid plan.");
  if (wanted === "year" && !plan.yearlyPriceOre) throw new ApiError(400, `The ${plan.name} plan has no yearly price.`);
  return db.transaction(async (tx) => {
    const sub = await syncSubscription(tx, merchantId);
    // Also after cancelling: an unpaid invoice cannot be left behind by starting over.
    if (sub.status === "past_due" || (await hasOverdueInvoice(tx, merchantId, new Date()))) {
      throw new ApiError(409, "Pay the overdue invoice before changing plan.");
    }
    const running = sub.status === "active";
    const interval = wanted ?? (running ? sub.billingInterval : "month");
    if (running && sub.billingInterval === "year") {
      if (interval === "month") throw new ApiError(409, "A yearly subscription cannot change to monthly before the paid period ends.");
      if (!plan.yearlyPriceOre) throw new ApiError(409, `The ${plan.name} plan has no yearly price, so it can be chosen when the paid year ends.`);
    }
    if (running && sub.plan === plan.code && sub.billingInterval === interval) {
      if (sub.cancelAtPeriodEnd) throw new ApiError(409, "You are already on this plan. Use “Keep subscription” to undo the cancellation.");
      throw new ApiError(409, `You are already on the ${plan.name} plan.`);
    }

    const usage = await getUsage(tx, merchantId);
    const over = Object.entries(plan.limits).filter(([k, limit]) => limit !== null && usage[k] > limit && !(k === "registers" && plan.extraRegisterOre));
    if (over.length) {
      const list = over.map(([k, limit]) => `${usage[k]} ${RESOURCE_LABELS[k]} (plan allows ${limit})`).join(", ");
      throw new ApiError(409, `The ${plan.name} plan is too small for your current setup: ${list}. Remove some first or pick a larger plan.`);
    }

    const now = new Date();
    let patch;
    if (running) {
      const oldPlan = (await planCatalog(tx,sub.currentPeriodStart))[sub.plan];
      const total = sub.currentPeriodEnd - sub.currentPeriodStart;
      const left = Math.max(0, sub.currentPeriodEnd - now);
      if (interval !== sub.billingInterval) {
        // Monthly to yearly: the year starts today and the unused part of the paid month is deducted.
        const charge = periodCharge(plan, interval, usage.registers);
        const unusedOre = Math.round((oldPlan.priceOre * left) / (total || 1));
        const periodEnd = addMonths(now, charge.months);
        await issueInvoice(tx, merchantId, { plan: plan.code, description: `${charge.description}, less unused monthly payment`, periodStart: now, periodEnd, netOre: Math.max(0, charge.netOre - unusedOre) });
        const [updated] = await tx
          .update(subscriptions)
          .set({ plan: plan.code, billingInterval: interval, currentPeriodStart: now, currentPeriodEnd: periodEnd, cancelAtPeriodEnd: false, updatedAt: now })
          .where(eq(subscriptions.merchantId, merchantId))
          .returning();
        await recordConfigAudit(tx, { merchantId, actorUserId, entityType: "subscription", entityId: merchantId, action: "change_plan", oldValues: serializeSubscription(sub), newValues: serializeSubscription(updated) });
        return serializeSubscription(updated, await planCatalog(tx));
      }
      // Mid-period change: upgrades pay the price difference for the days left; downgrades apply
      // at once without a credit (stated in the portal).
      const priceOre = (p) => (interval === "year" ? p.yearlyPriceOre ?? p.priceOre * 12 : p.priceOre);
      const diffOre = Math.round(((priceOre(plan) - priceOre(oldPlan)) * left) / (total || 1));
      if (diffOre >= 100) {
        await issueInvoice(tx, merchantId, {
          plan: plan.code,
          description: `Upgrade from ${oldPlan.name} to ${plan.name} for the rest of the period (${Math.ceil(left / DAY_MS)} days)`,
          periodStart: now,
          periodEnd: sub.currentPeriodEnd,
          netOre: diffOre,
        });
      }
      patch = { plan: plan.code, cancelAtPeriodEnd: false };
    } else {
      const charge = periodCharge(plan, interval, usage.registers);
      const periodEnd = addMonths(now, charge.months);
      await issueInvoice(tx, merchantId, { plan: plan.code, description: charge.description, periodStart: now, periodEnd, netOre: charge.netOre });
      patch = { plan: plan.code, status: "active", billingInterval: charge.interval, currentPeriodStart: now, currentPeriodEnd: periodEnd, cancelAtPeriodEnd: false, canceledAt: null, trialEndsAt: sub.status === "trialing" ? now : sub.trialEndsAt };
    }
    const [updated] = await tx.update(subscriptions).set({ ...patch, provider: getBillingProvider().name, updatedAt: now }).where(eq(subscriptions.merchantId, merchantId)).returning();
    await recordConfigAudit(tx, { merchantId, actorUserId, entityType: "subscription", entityId: merchantId, action: "change_plan", oldValues: serializeSubscription(sub), newValues: serializeSubscription(updated) });
    return serializeSubscription(updated,await planCatalog(tx));
  });
}

/** Active plan: ends at the end of the paid period. Trial: ends now. */
export async function cancelSubscription(merchantId, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    const sub = await syncSubscription(tx, merchantId);
    let patch;
    if (sub.status === "active" || (sub.status === "past_due" && !sub.cancelAtPeriodEnd)) patch = { cancelAtPeriodEnd: true };
    else if (sub.status === "trialing") patch = { status: "canceled", canceledAt: new Date() };
    else throw new ApiError(409, "There is no active subscription to cancel.");
    const [updated] = await tx.update(subscriptions).set({ ...patch, updatedAt: new Date() }).where(eq(subscriptions.merchantId, merchantId)).returning();
    await recordConfigAudit(tx, { merchantId, actorUserId, entityType: "subscription", entityId: merchantId, action: "cancel", oldValues: serializeSubscription(sub), newValues: serializeSubscription(updated) });
    return serializeSubscription(updated,await planCatalog(tx));
  });
}

export async function resumeSubscription(merchantId, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    const sub = await syncSubscription(tx, merchantId);
    if (!["active", "past_due"].includes(sub.status) || !sub.cancelAtPeriodEnd) throw new ApiError(409, "The subscription is not scheduled to end.");
    const [updated] = await tx.update(subscriptions).set({ cancelAtPeriodEnd: false, updatedAt: new Date() }).where(eq(subscriptions.merchantId, merchantId)).returning();
    await recordConfigAudit(tx, { merchantId, actorUserId, entityType: "subscription", entityId: merchantId, action: "resume", oldValues: serializeSubscription(sub), newValues: serializeSubscription(updated) });
    return serializeSubscription(updated,await planCatalog(tx));
  });
}

/** Printable Danish invoice (faktura) with the legally required fields. */
export async function getInvoiceHtml(merchantId, invoiceId) {
  const [inv] = await db
    .select()
    .from(billingInvoices)
    .where(and(eq(billingInvoices.id, invoiceId), eq(billingInvoices.merchantId, merchantId)))
    .limit(1);
  if (!inv) throw new ApiError(404, "Invoice not found.");
  const b = inv.buyer || {};
  const date = (d) => formatDateTimeDa(d).slice(0, 10);
  const statusText = inv.status === "paid" ? `Betalt ${date(inv.paidAt)}` : inv.status === "void" ? "Annulleret" : `Forfalder ${date(inv.dueAt)}`;
  const e = escapeHtml;
  return `<!DOCTYPE html>
<html lang="da"><head><meta charset="utf-8"><title>Faktura ${e(invoiceLabel(inv.invoiceNumber))}</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#111;max-width:760px;margin:32px auto;padding:0 24px;font-size:14px}
h1{font-size:24px;margin:0 0 4px} .muted{color:#555} table{width:100%;border-collapse:collapse;margin-top:24px}
th,td{padding:8px;border-bottom:1px solid #ddd;text-align:left} td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.grid{display:flex;justify-content:space-between;gap:24px;margin-top:24px} .total td{font-weight:700;border-top:2px solid #111}
.status{display:inline-block;margin-top:8px;padding:2px 10px;border-radius:999px;background:#eef;font-weight:600}
</style></head><body>
<h1>Faktura ${e(invoiceLabel(inv.invoiceNumber))}</h1>
<div class="muted">Fakturadato ${e(date(inv.issuedAt))}</div>
<div class="status">${e(statusText)}</div>
<div class="grid">
  <div><strong>${e(env.BILLING_SELLER_NAME)}</strong><br>${env.BILLING_SELLER_ADDRESS ? `${e(env.BILLING_SELLER_ADDRESS)}<br>` : ""}${env.BILLING_SELLER_CVR ? `CVR ${e(env.BILLING_SELLER_CVR)}<br>` : ""}${e(env.BILLING_SELLER_EMAIL)}</div>
  <div style="text-align:right"><strong>${e(b.companyName)}</strong><br>${b.address ? `${e(b.address)}<br>` : ""}${b.postCodeCity ? `${e(b.postCodeCity)}<br>` : ""}${b.cvr ? `CVR ${e(b.cvr)}<br>` : ""}${e(b.email)}</div>
</div>
<table>
  <thead><tr><th>Beskrivelse</th><th>Periode</th><th class="num">Beløb (DKK)</th></tr></thead>
  <tbody>
    <tr><td>${e(inv.description)}</td><td>${e(date(inv.periodStart))} – ${e(date(inv.periodEnd))}</td><td class="num">${formatOreDa(inv.netOre)}</td></tr>
    <tr><td colspan="2">Moms ${inv.vatRateBps / 100} %</td><td class="num">${formatOreDa(inv.vatOre)}</td></tr>
    <tr class="total"><td colspan="2">I alt inkl. moms</td><td class="num">${formatOreDa(inv.grossOre)}</td></tr>
  </tbody>
</table>
${inv.status === "open" && env.BILLING_BANK_ACCOUNT ? `<p>Betales til ${e(env.BILLING_BANK_ACCOUNT)} senest ${e(date(inv.dueAt))}. Angiv fakturanummer ${e(invoiceLabel(inv.invoiceNumber))}.</p>` : ""}
</body></html>`;
}

// ---------------------------------------------------------------------------
// Administration (StarPay staff)
// ---------------------------------------------------------------------------

export async function listInvoicesForAdmin({ status = "open" } = {}) {
  const rows = await db
    .select({ invoice: billingInvoices, email: user.email, companyName: user.companyName })
    .from(billingInvoices)
    .innerJoin(user, eq(user.id, billingInvoices.merchantId))
    .where(status === "all" ? undefined : eq(billingInvoices.status, status))
    .orderBy(desc(billingInvoices.issuedAt))
    .limit(200);
  return rows.map((r) => ({ ...serializeInvoice(r.invoice), merchantEmail: r.email, companyName: r.companyName }));
}

/** Records a bank transfer. `reference` is the payment's own text or id; `paidAt` the day it arrived. */
export async function markInvoicePaid(invoiceId, adminUserId, { reference = null, paidAt = null } = {}) {
  return db.transaction(async (tx) => {
    const [inv] = await tx.select().from(billingInvoices).where(eq(billingInvoices.id, invoiceId)).for("update").limit(1);
    if (!inv) throw new ApiError(404, "Invoice not found.");
    if (inv.status !== "open") throw new ApiError(409, `The invoice is already ${inv.status}.`);
    const paidOn = paidAt ? new Date(paidAt) : new Date();
    if (paidOn.getTime() > Date.now() || paidOn.getTime() < inv.issuedAt.getTime() - DAY_MS) throw new ApiError(400, "The payment date must be between the invoice date and today.");
    const [paid] = await tx.update(billingInvoices).set({ status: "paid", paidAt: paidOn, ...(reference && { providerReference: reference }) }).where(eq(billingInvoices.id, inv.id)).returning();
    await recordConfigAudit(tx, { merchantId: inv.merchantId, actorUserId: adminUserId, entityType: "billing_invoice", entityId: inv.id, action: "mark_paid", newValues: { invoiceNumber: invoiceLabel(inv.invoiceNumber), reference, paidAt: paidOn } });
    await syncSubscription(tx, inv.merchantId);
    return { ...serializeInvoice(paid), merchantId: inv.merchantId };
  });
}

/** Invoice as printable HTML for StarPay admins (any merchant). */
export async function getInvoiceHtmlForAdmin(invoiceId) {
  const [inv] = await db.select({ merchantId: billingInvoices.merchantId }).from(billingInvoices).where(eq(billingInvoices.id, invoiceId)).limit(1);
  if (!inv) throw new ApiError(404, "Invoice not found.");
  return getInvoiceHtml(inv.merchantId, invoiceId);
}

/**
 * Recurring revenue from paying subscriptions, excl. VAT: each at the price of its running period,
 * yearly prices divided by 12, additional registers included. Trials and ended subscriptions count as 0.
 */
export async function recurringRevenue() {
  const subs = await db
    .select({ merchantId: subscriptions.merchantId, plan: subscriptions.plan, interval: subscriptions.billingInterval, start: subscriptions.currentPeriodStart })
    .from(subscriptions)
    .where(sql`${subscriptions.status} IN ('active', 'past_due')`);
  const revisions = await loadRevisions(db);
  const byPlan = new Map();
  let mrrOre = 0;
  for (const s of subs) {
    const plan = buildCatalog(revisions, s.start)[s.plan];
    if (!plan) continue;
    const charge = periodCharge(plan, s.interval, plan.extraRegisterOre ? (await getUsage(db, s.merchantId)).registers : 0);
    const monthlyOre = Math.round(charge.netOre / charge.months);
    mrrOre += monthlyOre;
    const row = byPlan.get(s.plan) ?? { plan: s.plan, name: plan.name, merchants: 0, mrrOre: 0 };
    byPlan.set(s.plan, { ...row, merchants: row.merchants + 1, mrrOre: row.mrrOre + monthlyOre });
  }
  const merchants = subs.length;
  return { mrrOre, arrOre: mrrOre * 12, payingMerchants: merchants, arpuOre: merchants ? Math.round(mrrOre / merchants) : 0, byPlan: [...byPlan.values()].sort((a, b) => b.mrrOre - a.mrrOre) };
}

// ---------------------------------------------------------------------------
// Background job
// ---------------------------------------------------------------------------

/**
 * Brings every live subscription up to date (trial ends, monthly renewals and invoices, overdue
 * status, cancellations at period end) without waiting for the merchant to open the portal.
 * Each merchant runs in its own transaction, so one failure never blocks the others.
 */
export async function syncAllSubscriptions({ pageSize = 1000 } = {}) {
  let checked = 0;
  let synced = 0;
  let failed = 0;
  let after = "";
  // Page through all of them by id, so no merchant is left out however many there are.
  for (;;) {
    const due = await db
      .select({ merchantId: subscriptions.merchantId })
      .from(subscriptions)
      .where(and(sql`${subscriptions.status} IN ('trialing', 'active', 'past_due')`, gt(subscriptions.merchantId, after)))
      .orderBy(subscriptions.merchantId)
      .limit(pageSize);
    for (const { merchantId } of due) {
      try {
        await db.transaction((tx) => syncSubscription(tx, merchantId));
        synced++;
      } catch (error) {
        failed++;
        console.error(`Subscription sync failed for merchant ${merchantId}:`, error.message);
      }
    }
    checked += due.length;
    if (due.length < pageSize) break;
    after = due[due.length - 1].merchantId;
  }
  return { checked, synced, failed };
}
