import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { env } from "../config/env.js";
import { isMailerConfigured, sendMail } from "../config/mailer.js";
import { notifications, posRegisters, posDeviceTokens, shifts, subscriptions, user, products } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { escapeHtml } from "../utils/html.js";
import { getNotificationDelivery, notificationGroupOf } from "./settings.service.js";
import { calculateProductMetrics } from "../utils/pricing.js";
import { errorFields, log } from "../utils/logger.js";

export const NOTIFICATION_TYPES = [
  "low_stock",
  "critical_stock",
  "out_of_stock",
  "shift_difference",
  "register_offline",
  "trial_ending",
  "trial_expired",
  "invoice_issued",
  "invoice_overdue",
  "low_margin",
  "team_access_expired",
  "device_inactive",
  "accounting_failed",
  "accounting_disconnected",
];

function serialize(row) {
  return {
    id: row.id,
    type: row.type,
    severity: row.severity,
    title: row.title,
    body: row.body,
    link: row.link,
    data: row.data ?? {},
    readAt: row.readAt,
    createdAt: row.createdAt,
  };
}

/**
 * Records a notification. With a dedupeKey the call is idempotent: the same event (one stock drop,
 * one outage, one invoice) never produces two alerts. Safe inside a sale's DB transaction.
 * `title`/`body` are English fallbacks; the portal renders `type` + `data` in the user's language.
 */
export async function createNotification(executor, { merchantId, type, severity = "info", title, body = "", link = null, data = {}, dedupeKey = null }) {
  const [row] = await (executor || db)
    .insert(notifications)
    .values({ merchantId, type, severity, title: String(title).slice(0, 200), body, link, data, dedupeKey })
    .onConflictDoNothing()
    .returning();
  return row ? serialize(row) : null;
}

/** A paired device that has not called the API for this many days is reported to the owner. */
export const DEVICE_INACTIVE_DAYS = 30;

// The checks run from the background job (src/jobs/scheduler.js) and also when the portal asks for
// notifications, at most once a minute per merchant, so alerts appear even if jobs are switched off.
const lastCheck = new Map();
const CHECK_INTERVAL_MS = 60 * 1000;

/** Looks for offline registers and an ending trial. `force` skips the once-a-minute throttle. */
export async function runNotificationChecks(merchantId, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - (lastCheck.get(merchantId) || 0) < CHECK_INTERVAL_MS) return;
  lastCheck.set(merchantId, now);
  if (lastCheck.size > 10000) lastCheck.clear();

  // Registers that stopped sending heartbeats (one alert per outage: keyed by the last heartbeat).
  const cutoff = new Date(now - env.REGISTER_OFFLINE_AFTER_MINUTES * 60 * 1000);
  const silent = await db
    .select({ id: posRegisters.id, name: posRegisters.name, terminalId: posRegisters.terminalId, lastHeartbeatAt: posRegisters.lastHeartbeatAt })
    .from(posRegisters)
    .where(and(eq(posRegisters.merchantId, merchantId), isNotNull(posRegisters.lastHeartbeatAt), lt(posRegisters.lastHeartbeatAt, cutoff)));
  const openShifts = silent.length
    ? await db.select({ deviceId: shifts.deviceId }).from(shifts).where(and(eq(shifts.merchantId, merchantId), isNull(shifts.endTime), isNotNull(shifts.deviceId)))
    : [];
  const inUse = new Set(openShifts.map((s) => s.deviceId));
  for (const r of silent) {
    // Ignore registers that have been silent for over a week: they are stored away, not failing.
    if (now - r.lastHeartbeatAt.getTime() > 7 * 24 * 60 * 60 * 1000) continue;
    await createNotification(db, {
      merchantId,
      type: "register_offline",
      severity: "warning",
      title: `Register ${r.name} is offline`,
      body: `No heartbeat from ${r.terminalId} since ${r.lastHeartbeatAt.toISOString()}.`,
      link: "/dashboard/operations",
      // A till switched off at closing time is normal: only one with an open shift is worth an email.
      data: { registerId: r.id, name: r.name, terminalId: r.terminalId, lastHeartbeatAt: r.lastHeartbeatAt.toISOString(), openShift: inUse.has(r.id) },
      dedupeKey: `register_offline:${r.id}:${r.lastHeartbeatAt.toISOString()}`,
    });
  }

  // Paired devices whose token has not been used for 30 days: forgotten or lost tills keep a valid
  // token until it is revoked, so tell the owner (one alert per quiet period).
  const quietSince = new Date(now - DEVICE_INACTIVE_DAYS * 24 * 60 * 60 * 1000);
  const quietDevices = await db
    .select({ id: posDeviceTokens.id, lastUsedAt: posDeviceTokens.lastUsedAt, createdAt: posDeviceTokens.createdAt, name: posRegisters.name, terminalId: posRegisters.terminalId })
    .from(posDeviceTokens)
    .innerJoin(posRegisters, eq(posDeviceTokens.registerId, posRegisters.id))
    .where(
      and(
        eq(posDeviceTokens.merchantId, merchantId),
        isNull(posDeviceTokens.revokedAt),
        sql`COALESCE(${posDeviceTokens.lastUsedAt}, ${posDeviceTokens.createdAt}) < ${quietSince}`
      )
    );
  for (const d of quietDevices) {
    const since = (d.lastUsedAt ?? d.createdAt).toISOString();
    await createNotification(db, {
      merchantId,
      type: "device_inactive",
      severity: "warning",
      title: `Device on ${d.name} has not been used for ${DEVICE_INACTIVE_DAYS} days`,
      body: `The paired device (${d.terminalId}) last connected ${since}. If it is no longer in use, revoke it under Devices.`,
      link: "/dashboard/devices",
      data: { tokenId: d.id, name: d.name, terminalId: d.terminalId, lastUsedAt: since },
      dedupeKey: `device_inactive:${d.id}:${since}`,
    });
  }

  // Trial ending within 3 days.
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.merchantId, merchantId)).limit(1);
  if (sub?.status === "trialing" && sub.trialEndsAt) {
    const msLeft = sub.trialEndsAt.getTime() - now;
    if (msLeft > 0 && msLeft <= 3 * 24 * 60 * 60 * 1000) {
      await createNotification(db, {
        merchantId,
        type: "trial_ending",
        severity: "warning",
        title: "Your free trial ends soon",
        body: "Choose a plan to keep adding registers, staff and team members.",
        link: "/dashboard/billing",
        data: { trialEndsAt: sub.trialEndsAt.toISOString() },
        dedupeKey: `trial_ending:${sub.trialEndsAt.toISOString()}`,
      });
    }
  }

  // Low margin products check.
  const { getLowMarginPct } = await import("./settings.service.js");
  const lowMarginPct = await getLowMarginPct(merchantId);
  // Only products that may be low and have no alert yet, so the limit never hides the rest of a large catalog.
  const netPriceOre = sql`(${products.salePriceOre} / CASE WHEN ${products.isTaxInclusive} THEN 1 + ${products.taxRateBps} / 10000.0 ELSE 1 END)`;
  const lowMarginProducts = await db
    .select({ id: products.id, name: products.name, salePriceOre: products.salePriceOre, purchasePriceOre: products.purchasePriceOre, taxRateBps: products.taxRateBps, isTaxInclusive: products.isTaxInclusive })
    .from(products)
    .where(and(eq(products.merchantId, merchantId), eq(products.isActive, true), isNull(products.deletedAt), eq(products.trackStock, true),
      gt(products.purchasePriceOre, 0), gt(products.salePriceOre, 0),
      sql`(${netPriceOre} - ${products.purchasePriceOre}) * 100 < ${netPriceOre} * ${lowMarginPct}::numeric`,
      sql`NOT EXISTS (SELECT 1 FROM ${notifications} n WHERE n.merchant_id = ${merchantId} AND n.dedupe_key = 'low_margin:' || ${products.id} || ':' || ${String(lowMarginPct)}::text)`
    ))
    .orderBy(asc(products.sequence), asc(products.id))
    .limit(200);
  for (const p of lowMarginProducts) {
    const metrics = calculateProductMetrics({
      salePriceOre: p.salePriceOre,
      purchasePriceOre: p.purchasePriceOre,
      taxRateBps: p.taxRateBps,
      isTaxInclusive: p.isTaxInclusive,
    });
    if (metrics.grossMarginPct < lowMarginPct) {
      await createNotification(db, {
        merchantId,
        type: "low_margin",
        severity: "warning",
        title: `Low margin: ${p.name}`,
        body: `Gross margin is ${metrics.grossMarginPct.toFixed(1)}% (threshold: ${lowMarginPct}%).`,
        link: `/dashboard/products`,
        data: { productId: p.id, name: p.name, margin: metrics.grossMarginPct, threshold: lowMarginPct },
        dedupeKey: `low_margin:${p.id}:${lowMarginPct}`,
      });
    }
  }
}

export async function listNotifications(merchantId, { unreadOnly = false, limit = 30 } = {}) {
  await runNotificationChecks(merchantId).catch((error) => console.error("Notification checks failed:", error.message));
  const where = unreadOnly
    ? and(eq(notifications.merchantId, merchantId), isNull(notifications.readAt))
    : eq(notifications.merchantId, merchantId);
  const [rows, [{ unread }]] = await Promise.all([
    db.select().from(notifications).where(where).orderBy(desc(notifications.createdAt)).limit(Math.min(Math.max(limit, 1), 100)),
    db
      .select({ unread: sql`COUNT(*)::int` })
      .from(notifications)
      .where(and(eq(notifications.merchantId, merchantId), isNull(notifications.readAt))),
  ]);
  return { items: rows.map(serialize), unreadCount: unread };
}

export async function markNotificationRead(merchantId, id) {
  const [row] = await db
    .update(notifications)
    .set({ readAt: sql`COALESCE(${notifications.readAt}, NOW())` })
    .where(and(eq(notifications.id, id), eq(notifications.merchantId, merchantId)))
    .returning();
  if (!row) throw new ApiError(404, "Notification not found.");
  return serialize(row);
}

export async function markAllNotificationsRead(merchantId) {
  const rows = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.merchantId, merchantId), isNull(notifications.readAt)))
    .returning({ id: notifications.id });
  return { updated: rows.length };
}

// ---------------------------------------------------------------------------
// Email delivery of important alerts (run by the background job)
// ---------------------------------------------------------------------------

/**
 * Alerts in a group (stock, cash, registers, billing) are emailed when the owner has that group
 * switched on in Portal Settings; anything outside the groups only when it is critical.
 */
function isEmailWorthy(n, emailGroups) {
  if (n.type === "platform_notice") return n.data?.mail===true;
  if (n.type === "support_notice") return true;
  if (n.type === "team_access_expired") return true; // who can reach the account is always worth an email
  if (n.type === "register_offline" && n.data?.openShift === false) return false; // closed for the day
  const group = notificationGroupOf(n.type);
  if (group) return Boolean(emailGroups?.[group]);
  return n.severity === "critical";
}
const EMAIL_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/** Danish subject line per alert type; the English title is the fallback. */
function danishSubject(n) {
  const d = n.data || {};
  switch (n.type) {
    case "low_stock": return `Lav beholdning: ${d.name ?? ""}`;
    case "critical_stock": return `Kritisk lav beholdning: ${d.name ?? ""}`;
    case "out_of_stock": return `Udsolgt: ${d.name ?? ""}`;
    case "shift_difference": return `Kassedifference ved vagtafslutning: ${String(d.difference ?? "").replace(".", ",")} kr.`;
    case "register_offline": return `Kasse ${d.name ?? ""} er offline`;
    case "trial_ending": return "Din gratis prøveperiode slutter snart";
    case "trial_expired": return "Din gratis prøveperiode er slut";
    case "invoice_issued": return `Faktura ${d.invoiceNumber ?? ""}: ${String(d.amount ?? "").replace(".", ",")} kr. inkl. moms`;
    case "invoice_overdue": return `Faktura ${d.invoiceNumber ?? ""} er forfalden`;
    case "low_margin": return `Lav avance: ${d.name ?? ""} (${String(Number(d.margin ?? 0).toFixed(1)).replace(".", ",")} %)`;
    case "team_access_expired": return `Adgangen for ${d.name ?? ""} er udløbet`;
    case "device_inactive": return `Enheden på ${d.name ?? ""} har ikke været brugt i ${DEVICE_INACTIVE_DAYS} dage`;
    default: return n.title;
  }
}

/** Danish subject of one email that covers several alerts of the same kind. */
const DIGEST_SUBJECTS = {
  low_stock: "varer har lav beholdning",
  critical_stock: "varer har kritisk lav beholdning",
  out_of_stock: "varer er udsolgt",
  low_margin: "varer har lav avance",
};

function digestEmail(group, companyName) {
  const title = `${group.length} ${DIGEST_SUBJECTS[group[0].type]}`;
  const lines = group.slice(0, 50).map(danishSubject);
  if (group.length > lines.length) lines.push(`… og ${group.length - lines.length} mere`);
  const url = `${env.CLIENT_URL}${group[0].link || ""}`;
  return {
    subject: `StarPay: ${title}`,
    text: [title, "", ...lines.map((l) => `- ${l}`), "", `Åbn StarPay: ${url}`, "", `(${companyName})`].join("\n"),
    html: `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
      <h2 style="color:#1a1a1a;margin-top:0;">${escapeHtml(title)}</h2>
      <ul style="color:#444;">${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
      <p><a href="${escapeHtml(url)}" style="display:inline-block;background:#2563eb;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;">Åbn StarPay</a></p>
      <p style="color:#888;font-size:12px;">${escapeHtml(companyName)} · Denne mail er sendt automatisk af StarPay.</p>
    </div>`,
  };
}

function alertEmail(n, companyName) {
  const subject = `StarPay: ${danishSubject(n)}`;
  const url = n.link ? `${env.CLIENT_URL}${n.link}` : env.CLIENT_URL;
  const text = [danishSubject(n), "", n.title, n.body, "", `Åbn StarPay: ${url}`, "", `(${companyName})`].join("\n");
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
      <h2 style="color:#1a1a1a;margin-top:0;">${escapeHtml(danishSubject(n))}</h2>
      <p style="color:#444;">${escapeHtml(n.title)}${n.body ? `<br>${escapeHtml(n.body)}` : ""}</p>
      <p><a href="${escapeHtml(url)}" style="display:inline-block;background:#2563eb;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;">Åbn StarPay</a></p>
      <p style="color:#888;font-size:12px;">${escapeHtml(companyName)} · Denne mail er sendt automatisk af StarPay.</p>
    </div>`;
  return { subject, text, html };
}

/**
 * Emails the account owner about new important alerts. Each alert is claimed once (emailed_at is
 * set before sending, FOR UPDATE SKIP LOCKED), so several API instances never send duplicates.
 * A failed send is released for the next run; alerts older than 48 hours are never emailed.
 */
export async function dispatchNotificationEmails({ limit = 300 } = {}) {
  const cutoff = new Date(Date.now() - EMAIL_MAX_AGE_MS);
  const enabled = env.NOTIFICATION_EMAILS && isMailerConfigured();

  const claimed = await db.execute(sql`
    UPDATE notifications SET emailed_at = NOW()
    WHERE id IN (
      SELECT id FROM notifications
      WHERE emailed_at IS NULL
      ORDER BY created_at
      LIMIT ${Math.min(Math.max(limit, 1), 500)}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, merchant_id, type, severity, title, body, link, data, created_at`);

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  const outcome = { sent: [], not_sent: [], failed: [] }; // shown per recipient in the platform console
  const owners = new Map();
  const batches = new Map(); // merchant + type (for product alerts) -> alerts sent in one email
  for (const row of claimed.rows) {
    const n = { ...row, merchantId: row.merchant_id, createdAt: new Date(row.created_at) };
    if (!enabled || (n.createdAt < cutoff && !n.data?.mailRetry)) {
      outcome.not_sent.push(n.id);
      skipped++;
      continue;
    }
    if (!owners.has(n.merchantId)) {
      const [owner] = await db.select({ email: user.email, companyName: user.companyName, name: user.name }).from(user).where(eq(user.id, n.merchantId)).limit(1);
      const delivery = owner ? await getNotificationDelivery(n.merchantId, owner.email) : null;
      owners.set(n.merchantId, owner ? { ...owner, ...delivery } : null);
    }
    const owner = owners.get(n.merchantId);
    if (!owner?.recipients?.length || !isEmailWorthy(n, owner.emailGroups)) {
      outcome.not_sent.push(n.id);
      skipped++;
      continue;
    }
    const key = DIGEST_SUBJECTS[n.type] ? `${n.merchantId}:${n.type}` : n.id;
    if (!batches.has(key)) batches.set(key, { owner, group: [] });
    batches.get(key).group.push(n);
  }
  for (const { owner, group } of batches.values()) {
    const company = owner.companyName || owner.name || "";
    const ids = group.map((n) => n.id);
    try {
      const result = await sendMail({ to: owner.recipients.join(", "), ...(group.length > 1 ? digestEmail(group, company) : alertEmail(group[0], company)) });
      outcome[result?.delivered === false ? "not_sent" : "sent"].push(...ids);
      if (result?.delivered === false) skipped += group.length;
      else sent += group.length;
    } catch (error) {
      failed += group.length;
      outcome.failed.push(...ids);
      log("warn", "Alert email failed; will retry on the next run", { notificationIds: ids, ...errorFields(error) });
      await db.update(notifications).set({ emailedAt: null }).where(inArray(notifications.id, ids));
    }
  }
  for (const [status, ids] of Object.entries(outcome)) {
    if (ids.length) {
      await db
        .update(notifications)
        .set({ data: sql`${notifications.data} || ${JSON.stringify({ mailStatus: status })}::jsonb` })
        .where(and(inArray(notifications.id, ids), eq(notifications.type, "platform_notice")));
    }
  }
  return { claimed: claimed.rows.length, sent, skipped, failed };
}

/** Test hook: forget the once-a-minute throttle. */
export function resetNotificationChecks() {
  lastCheck.clear();
}
