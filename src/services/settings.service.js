import { eq } from "drizzle-orm";
import { db } from "../config/db.js";
import { merchantSettings, user } from "../db/schema.js";
import { recordConfigAudit } from "../utils/audit.js";
import { LOW_MARGIN_THRESHOLD_PCT } from "../utils/pricing.js";

/** Alert groups the owner can switch email on/off for, and the notification types in each. */
export const NOTIFICATION_GROUPS = {
  stock: ["low_stock", "critical_stock", "out_of_stock"],
  cash: ["shift_difference"],
  registers: ["register_offline", "device_inactive"],
  billing: ["trial_ending", "trial_expired", "invoice_issued", "invoice_overdue"],
  margin: ["low_margin"],
};
export const NOTIFICATION_GROUP_KEYS = Object.keys(NOTIFICATION_GROUPS);
/** Every group is emailed until the owner switches it off. */
const DEFAULT_MUTED = [];
export const MAX_NOTIFICATION_EMAILS = 5;

export function notificationGroupOf(type) {
  return NOTIFICATION_GROUP_KEYS.find((g) => NOTIFICATION_GROUPS[g].includes(type)) ?? null;
}

function serialize(row, ownerEmail) {
  // null = never chosen: alerts go to the owner's login email. A saved list is used as is,
  // so an empty list means "send no alert emails" (other settings never change this).
  const chosen = Array.isArray(row?.notificationEmails) ? row.notificationEmails : null;
  const muted = Array.isArray(row?.mutedNotificationTypes) ? row.mutedNotificationTypes : DEFAULT_MUTED;
  return {
    lowMarginPct: row?.lowMarginPct ?? LOW_MARGIN_THRESHOLD_PCT,
    notificationEmails: chosen ?? (ownerEmail ? [ownerEmail] : []),
    usesOwnerEmail: chosen === null && Boolean(ownerEmail),
    emailGroups: Object.fromEntries(NOTIFICATION_GROUP_KEYS.map((g) => [g, !muted.includes(g)])),
    requireTeam2fa: row?.requireTeam2fa ?? false,
    blockOtherBranchLogin: row?.blockOtherBranchLogin ?? false,
    updatedAt: row?.updatedAt ?? null,
  };
}

const auditView = (v) => ({
  lowMarginPct: v.lowMarginPct,
  notificationEmails: v.notificationEmails,
  emailGroups: v.emailGroups,
  requireTeam2fa: v.requireTeam2fa,
  blockOtherBranchLogin: v.blockOtherBranchLogin,
});

/** Security switches read on every request / cashier login. Cheap: one primary-key lookup. */
export async function getSecuritySettings(merchantId, executor = db) {
  const [row] = await executor
    .select({ requireTeam2fa: merchantSettings.requireTeam2fa, blockOtherBranchLogin: merchantSettings.blockOtherBranchLogin })
    .from(merchantSettings)
    .where(eq(merchantSettings.merchantId, merchantId))
    .limit(1);
  return { requireTeam2fa: row?.requireTeam2fa ?? false, blockOtherBranchLogin: row?.blockOtherBranchLogin ?? false };
}

async function loadRow(executor, merchantId) {
  const [row] = await executor.select().from(merchantSettings).where(eq(merchantSettings.merchantId, merchantId)).limit(1);
  return row ?? null;
}

async function ownerEmailOf(executor, merchantId) {
  const [owner] = await executor.select({ email: user.email }).from(user).where(eq(user.id, merchantId)).limit(1);
  return owner?.email ?? null;
}

export async function getMerchantSettings(merchantId, executor = db) {
  const [row, ownerEmail] = await Promise.all([loadRow(executor, merchantId), ownerEmailOf(executor, merchantId)]);
  return serialize(row, ownerEmail);
}

/** Low-margin alert level in percent (default 60). Cheap: one primary-key lookup. */
export async function getLowMarginPct(merchantId, executor = db) {
  const [row] = await executor
    .select({ pct: merchantSettings.lowMarginPct })
    .from(merchantSettings)
    .where(eq(merchantSettings.merchantId, merchantId))
    .limit(1);
  return row?.pct ?? LOW_MARGIN_THRESHOLD_PCT;
}

/** Email recipients and muted groups for the alert email job (null row = defaults). */
export async function getNotificationDelivery(merchantId, ownerEmail, executor = db) {
  const s = serialize(await loadRow(executor, merchantId), ownerEmail);
  return { recipients: s.notificationEmails, emailGroups: s.emailGroups };
}

/** Partial update; `notificationEmails: []` turns alert emails off (the bell still shows them). */
export async function updateMerchantSettings(merchantId, patch, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    const before = await loadRow(tx, merchantId);
    const ownerEmail = await ownerEmailOf(tx, merchantId);
    const values = {};
    if (patch.lowMarginPct !== undefined) values.lowMarginPct = patch.lowMarginPct;
    if (patch.requireTeam2fa !== undefined) values.requireTeam2fa = patch.requireTeam2fa;
    if (patch.blockOtherBranchLogin !== undefined) values.blockOtherBranchLogin = patch.blockOtherBranchLogin;
    if (patch.notificationEmails !== undefined) {
      const unique = [...new Set(patch.notificationEmails.map((e) => e.trim().toLowerCase()))];
      values.notificationEmails = unique;
    }
    if (patch.emailGroups !== undefined) {
      const current = serialize(before, ownerEmail).emailGroups;
      const next = { ...current, ...patch.emailGroups };
      values.mutedNotificationTypes = NOTIFICATION_GROUP_KEYS.filter((g) => !next[g]);
    }
    const now = new Date();
    const [row] = await tx
      .insert(merchantSettings)
      .values({ merchantId, mutedNotificationTypes: DEFAULT_MUTED, ...values, updatedAt: now })
      .onConflictDoUpdate({ target: merchantSettings.merchantId, set: { ...values, updatedAt: now } })
      .returning();
    const oldView = serialize(before, ownerEmail);
    const newView = serialize(row, ownerEmail);
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "merchant_settings",
      entityId: merchantId,
      action: before ? "update" : "create",
      oldValues: auditView(oldView),
      newValues: auditView(newView),
    });
    return newView;
  });
}

/** Sends a test alert to the configured recipients so the owner can check delivery. */
export async function sendTestNotificationEmail(merchantId) {
  const { sendMail, isMailerConfigured } = await import("../config/mailer.js");
  const settings = await getMerchantSettings(merchantId);
  if (!settings.notificationEmails.length) {
    return { delivered: false, recipients: [], message: "No email recipients configured. Add at least one email address first." };
  }
  if (!isMailerConfigured()) {
    return { delivered: false, recipients: settings.notificationEmails, message: "Email is not configured on the server yet, so nothing was sent." };
  }
  await sendMail({
    to: settings.notificationEmails.join(", "),
    subject: "StarPay: Testbesked / test notification",
    text: "Dette er en test af StarPay-notifikationer. Du modtager advarsler her.\n\nThis is a StarPay test notification. Alerts will arrive at this address.",
    html: "<p>Dette er en test af StarPay-notifikationer. Du modtager advarsler her.</p><p style=\"color:#666\">This is a StarPay test notification. Alerts will arrive at this address.</p>",
  });
  return { delivered: true, recipients: settings.notificationEmails };
}
