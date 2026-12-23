import crypto from "crypto";
import { and, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { assertWithinPlanLimit } from "./billing.service.js";
import { env } from "../config/env.js";
import { auth } from "../config/auth.js";
import { isMailerConfigured, sendMail } from "../config/mailer.js";
import { account, session as sessionTable, teamInvitations, teamMembers, user } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { recordConfigAudit } from "../utils/audit.js";
import { escapeHtml } from "../utils/html.js";
import { errorFields, log } from "../utils/logger.js";

export const TEAM_ROLES = ["administrator", "manager", "supervisor", "accountant"];
const INVITE_TTL_DAYS = 7;

const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const normalizeEmail = (e) => String(e || "").trim().toLowerCase();

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

/** Never available to team members, whatever their role (owner-only account matters). */
const OWNER_ONLY = [
  [null, /^\/auth\/cvr-verification(\/|$)/],
  [null, /^\/auth\/complete-google-onboarding$/],
  [null, /^\/auth\/admin(\/|$)/],
  [null, /^\/auth\/crypto-whitelist(\/|$)/],
  ["PATCH", /^\/auth\/me$/],
  // Subscription and payment of StarPay itself is the account owner's decision.
  ["POST", /^\/billing(\/|$)/],
];

/**
 * Exceptions to "all reads", per role. The customer data file holds everything known about a person
 * (contact details and every purchase), so only roles that handle GDPR requests can download it.
 */
const ROLE_DENIED = {
  supervisor: [[null, /^\/customers\/[^/]+\/(export|anonymize)$/]],
  accountant: [[null, /^\/customers\/[^/]+\/(export|anonymize)$/]],
};

/** Per-role permission rules: each role has a list of (method, path-regex) it MAY call.
 *  Order: first match wins. Owner-only routes are checked first and always denied.
 *  The owner (merchant) bypasses this function entirely.
 */
const ROLE_RULES = {
  administrator: [
    // Administrator: everything except OWNER_ONLY (billing, team, company identity, CVR, other admins)
    [null, /./], // allow all other routes
  ],
  manager: [
    // Manager: runs the shop - catalog, sales, refunds, shifts, staff, devices, reports
    ["GET", /./], // all reads
    ["POST", /^\/products/],
    ["PUT", /^\/products/], // linked products (deposit / bottle)
    ["PATCH", /^\/products/],
    ["DELETE", /^\/products/],
    ["POST", /^\/categories/],
    ["PATCH", /^\/categories/],
    ["DELETE", /^\/categories/],
    ["POST", /^\/transactions/],
    ["POST", /^\/inventory/],
    ["PATCH", /^\/inventory/],
    ["POST", /^\/staff/],
    ["PATCH", /^\/staff/],
    ["POST", /^\/devices/],
    ["PATCH", /^\/devices/],
    ["GET", /^\/reports/],
    ["POST", /^\/reports/],
    ["GET", /^\/analytics/],
    ["GET", /^\/customers/],
    ["PATCH", /^\/customers/],
    ["POST", /^\/customers/],
    ["POST", /^\/settings/],
    ["PATCH", /^\/settings/],
    ["GET", /^\/compliance/],
    // Day-to-day operations and shop set-up.
    ["POST", /^\/shifts/],
    ["POST", /^\/payments/],
    ["POST", /^\/notifications/],
    [null, /^\/payment-methods/],
    [null, /^\/branches/],
    [null, /^\/registers/],
    [null, /^\/taxes/],
    [null, /^\/revenue-accounts/],
    ["PUT", /^\/loyalty/],
  ],
  supervisor: [
    // Supervisor: operations - sales, shifts, refunds, stock movements, customers & points, X/Z, notifications, all reads
    ["GET", /./], // all reads
    ["POST", /^\/transactions/],
    // Stock movements only. Stock settings (PATCH /inventory) and changing a product's purchase
    // price on goods received are for managers and up (see handleAdjustStock).
    ["POST", /^\/inventory\/[^/]+\/movements$/],
    ["GET", /^\/customers/],
    ["PATCH", /^\/customers/],
    ["POST", /^\/customers/], // new customers and points
    ["GET", /^\/reports/],
    ["POST", /^\/reports/],
    ["GET", /^\/analytics/],
    ["POST", /^\/notifications/], // mark read, etc.
    ["POST", /^\/shifts/], // open / close shifts
    ["POST", /^\/payments/], // card terminal payments
  ],
  accountant: [
    // Accountant: read-only + SAF-T export + bookkeeping (account mapping, sending Z-reports)
    ["GET", /./],
    ["HEAD", /./],
    ["POST", /^\/compliance\/saft-exports$/],
    // Bookkeeping: choose accounts and send Z-reports (Dinero: also mark one found in Dinero as sent).
    // Connecting, choosing the company and disconnecting is for owner/administrator.
    ["PUT", /^\/accounting\/(e-conomic|dinero)\/mapping$/],
    ["POST", /^\/accounting\/(e-conomic|dinero)\/z-reports\/[^/]+\/send$/],
    ["POST", /^\/accounting\/dinero\/z-reports\/[^/]+\/confirm$/],
    // e-conomic: automatic sending and booking, closed periods, stock days and corrections (reverse, delete a draft).
    ["PUT", /^\/accounting\/(e-conomic|dinero)\/settings$/],
    ["POST", /^\/accounting\/(e-conomic|dinero)\/z-reports\/[^/]+\/resolve-period$/],
    ["POST", /^\/accounting\/(e-conomic|dinero)\/inventory-days\/[^/]+\/(send|resolve-period)$/],
    ["POST", /^\/accounting\/(e-conomic|dinero)\/deliveries\/[^/]+\/(reverse|delete-draft)$/],
    ["POST", /^\/accounting\/dinero\/deliveries\/[^/]+\/confirm$/],
  ],
};

/**
 * The path as Express routes it: case-insensitively, so "/TEAM" reaches the /team router. The deny
 * rules (OWNER_ONLY, /team) must see the same spelling, or "/BILLING/cancel" slips past them.
 */
export function normalizePermissionPath(path) {
  const p = String(path || "/").toLowerCase().replace(/\/{2,}/g, "/");
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

/** Decides whether a team member with `role` may call `method path` (path relative to /api/v1). */
export function isAllowedForTeamRole(role, method, path) {
  const p = normalizePermissionPath(path);
  if (OWNER_ONLY.some(([m, re]) => (!m || m === method) && re.test(p))) return false;
  // Team & Access: the owner and administrators only (administrators within assertMayManage's limits),
  // checked before the "all reads" rules so other roles cannot even list the team.
  if (/^\/team(\/|$)/.test(p)) return role === "administrator";
  if (ROLE_DENIED[role]?.some(([m, re]) => (!m || m === method) && re.test(p))) return false;
  const rules = ROLE_RULES[role];
  if (!rules) return false;
  return rules.some(([m, re]) => (!m || m === method) && re.test(p));
}

/** Active membership for a signed-in team user, with the merchant (owner) account row. */
export async function resolveTeamMembership(userId) {
  const [row] = await db
    .select({ role: teamMembers.role, merchantId: teamMembers.merchantId, suspendedAt: teamMembers.suspendedAt, accessExpiresAt: teamMembers.accessExpiresAt })
    .from(teamMembers)
    .where(and(eq(teamMembers.userId, userId), isNull(teamMembers.disabledAt)))
    .limit(1);
  if (!row) return null;
  const [owner] = await db.select().from(user).where(eq(user.id, row.merchantId)).limit(1);
  if (!owner) return null;
  return { role: row.role, owner, suspendedAt: row.suspendedAt, accessExpiresAt: row.accessExpiresAt };
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

async function sendInviteEmail({ email, link, companyName, role, inviterName, accessExpiresAt }) {
  const roleLabels = {
    administrator: "administrator",
    manager: "leder (manager)",
    supervisor: "supervisor",
    accountant: "bogholder (accountant)",
  };
  const roleText = roleLabels[role] || role;
  const company = companyName || "en virksomhed";
  const accessText = accessExpiresAt
    ? `\n\nDin adgang udløber: ${new Date(accessExpiresAt).toLocaleDateString("da-DK")}.`
    : "";
  return sendMail({
    to: email,
    subject: `Invitation til StarPay fra ${company}`,
    text: `${inviterName || "Ejeren"} har inviteret dig til ${company} på StarPay som ${roleText}.${accessText}\n\nOpret din adgang her (gyldig i ${INVITE_TTL_DAYS} dage):\n${link}\n\nHvis du ikke forventede denne mail, kan du ignorere den.`,
    html: `<p>${escapeHtml(inviterName || "Ejeren")} har inviteret dig til <strong>${escapeHtml(company)}</strong> på StarPay som ${escapeHtml(roleText)}.</p>
${accessExpiresAt ? `<p>Din adgang udløber: ${new Date(accessExpiresAt).toLocaleDateString("da-DK")}.</p>` : ""}
<p><a href="${escapeHtml(link)}">Opret din adgang</a> (linket er gyldigt i ${INVITE_TTL_DAYS} dage).</p>
<p style="color:#666">Hvis du ikke forventede denne mail, kan du ignorere den.</p>`,
  });
}

export async function createInvitation(merchantId, { email, name, role, accessExpiresAt }, inviter, { actorRole = null } = {}) {
  assertMayManage(actorRole, { newRole: role });
  const normalized = normalizeEmail(email);
  if (!TEAM_ROLES.includes(role)) throw new ApiError(400, "Choose a valid role.");
  // Sending an invitation again replaces the pending one, so it takes no extra place in the plan.
  const pending = await db
    .select({ id: teamInvitations.id })
    .from(teamInvitations)
    .where(
      and(
        eq(teamInvitations.merchantId, merchantId),
        eq(teamInvitations.email, normalized),
        isNull(teamInvitations.acceptedAt),
        isNull(teamInvitations.revokedAt),
        gt(teamInvitations.expiresAt, new Date())
      )
    );
  await assertWithinPlanLimit(merchantId, "teamMembers", { replacing: pending.length });
  const [existing] = await db.select({ id: user.id }).from(user).where(sql`LOWER(${user.email}) = ${normalized}`).limit(1);
  // Someone who was removed from this team can be invited back; they keep their login.
  if (existing && !(await findRemovedMembership(db, merchantId, existing.id))) {
    throw new ApiError(409, "This email already has a StarPay account. Invite a different email address.");
  }
  const [owner] = await db.select({ companyName: user.companyName, name: user.name }).from(user).where(eq(user.id, merchantId)).limit(1);

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000);
  const row = await db.transaction(async (tx) => {
    // A newer invitation to the same address replaces older pending ones.
    await tx
      .update(teamInvitations)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(teamInvitations.merchantId, merchantId),
          eq(teamInvitations.email, normalized),
          isNull(teamInvitations.acceptedAt),
          isNull(teamInvitations.revokedAt)
        )
      );
    const [inserted] = await tx
      .insert(teamInvitations)
      .values({ merchantId, email: normalized, name: name?.trim() || null, role, tokenHash: sha256(token), expiresAt, invitedByUserId: inviter?.id ?? merchantId, accessExpiresAt: accessExpiresAt ? new Date(accessExpiresAt) : null })
      .returning();
    await recordConfigAudit(tx, {
      merchantId,
      entityType: "team_invitation",
      entityId: inserted.id,
      action: "create",
      newValues: { email: normalized, name: inserted.name, role, accessExpiresAt: inserted.accessExpiresAt },
    });
    return inserted;
  });

  const link = `${env.CLIENT_URL.replace(/\/+$/, "")}/accept-invite?token=${encodeURIComponent(token)}`;
  let delivered;
  try {
    ({ delivered } = await sendInviteEmail({ email: normalized, link, companyName: owner?.companyName, role, inviterName: inviter?.name || owner?.name, accessExpiresAt: row.accessExpiresAt }));
  } catch (error) {
    // The link exists only in that email: without it the invitation is useless, so withdraw it.
    await db.update(teamInvitations).set({ revokedAt: new Date() }).where(eq(teamInvitations.id, row.id));
    log("warn", "Invitation email failed", { invitationId: row.id, ...errorFields(error) });
    throw new ApiError(502, "The invitation email could not be sent, so no invitation was created. Please try again shortly.");
  }
  return {
    id: row.id,
    email: normalized,
    name: row.name,
    role,
    expiresAt,
    accessExpiresAt: row.accessExpiresAt,
    delivered,
    // Only outside production without a mail server (local development and tests).
    ...(env.NODE_ENV !== "production" && !isMailerConfigured() ? { devLink: link } : {}),
  };
}

/** The membership of a login that was removed from this merchant's team, if any. */
async function findRemovedMembership(executor, merchantId, userId) {
  const [row] = await executor
    .select({ id: teamMembers.id })
    .from(teamMembers)
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .where(and(eq(teamMembers.userId, userId), eq(teamMembers.merchantId, merchantId), isNotNull(teamMembers.disabledAt), eq(user.role, "team")))
    .limit(1);
  return row ?? null;
}

async function findUsableInvitation(executor, token) {
  if (!token || typeof token !== "string" || token.length > 200) throw new ApiError(400, "Invalid invitation link.");
  const [row] = await executor
    .select()
    .from(teamInvitations)
    .where(eq(teamInvitations.tokenHash, sha256(token)))
    .limit(1);
  if (!row) throw new ApiError(404, "This invitation link is not valid.");
  if (row.acceptedAt) throw new ApiError(410, "This invitation has already been used. Sign in instead.");
  if (row.revokedAt) throw new ApiError(410, "This invitation was withdrawn. Ask for a new one.");
  if (new Date(row.expiresAt).getTime() < Date.now()) throw new ApiError(410, "This invitation has expired. Ask for a new one.");
  return row;
}

export async function lookupInvitation(token) {
  const inv = await findUsableInvitation(db, token);
  const [owner] = await db.select({ companyName: user.companyName }).from(user).where(eq(user.id, inv.merchantId)).limit(1);
  return { email: inv.email, name: inv.name, role: inv.role, companyName: owner?.companyName ?? null, expiresAt: inv.expiresAt, accessExpiresAt: inv.accessExpiresAt };
}

/** Invitee sets name + password; their own login is created and linked to the merchant. */
export async function acceptInvitation({ token, name, password }) {
  const inv = await findUsableInvitation(db, token);
  const [existing] = await db.select({ id: user.id }).from(user).where(sql`LOWER(${user.email}) = ${inv.email}`).limit(1);
  const returning = existing ? await findRemovedMembership(db, inv.merchantId, existing.id) : null;
  if (existing && !returning) throw new ApiError(409, "This email already has a StarPay account.");

  // Claim the invitation first so it can be used once even under concurrent requests.
  const [claimed] = await db
    .update(teamInvitations)
    .set({ acceptedAt: new Date() })
    .where(and(eq(teamInvitations.id, inv.id), isNull(teamInvitations.acceptedAt), isNull(teamInvitations.revokedAt), gt(teamInvitations.expiresAt, new Date())))
    .returning({ id: teamInvitations.id });
  if (!claimed) throw new ApiError(410, "This invitation has already been used.");

  if (returning) {
    try {
      const passwordHash = await (await auth.$context).password.hash(password);
      await db.transaction(async (tx) => {
        await tx.update(user).set({ name, emailVerified: true, updatedAt: new Date() }).where(eq(user.id, existing.id));
        await tx.update(account).set({ password: passwordHash, updatedAt: new Date() }).where(and(eq(account.userId, existing.id), eq(account.providerId, "credential")));
        await tx.delete(sessionTable).where(eq(sessionTable.userId, existing.id));
        await tx
          .update(teamMembers)
          .set({ role: inv.role, invitedByUserId: inv.invitedByUserId, accessExpiresAt: inv.accessExpiresAt, disabledAt: null, suspendedAt: null, updatedAt: new Date() })
          .where(eq(teamMembers.id, returning.id));
        await recordConfigAudit(tx, {
          merchantId: inv.merchantId,
          actorUserId: existing.id,
          entityType: "team_member",
          entityId: existing.id,
          action: "join",
          newValues: { email: inv.email, role: inv.role, accessExpiresAt: inv.accessExpiresAt, returning: true },
        });
      });
    } catch (error) {
      await db.update(teamInvitations).set({ acceptedAt: null }).where(eq(teamInvitations.id, inv.id));
      throw error;
    }
    return { email: inv.email, role: inv.role, accessExpiresAt: inv.accessExpiresAt };
  }

  let createdUserId;
  try {
    const result = await auth.api.signUpEmail({ body: { email: inv.email, password, name } });
    createdUserId = result?.user?.id;
    if (!createdUserId) throw new Error("Account could not be created.");
    await db.transaction(async (tx) => {
      // The invitation link proved the address; team logins carry no company data of their own.
      await tx.update(user).set({ role: "team", emailVerified: true, updatedAt: new Date() }).where(eq(user.id, createdUserId));
      await tx.insert(teamMembers).values({ merchantId: inv.merchantId, userId: createdUserId, role: inv.role, invitedByUserId: inv.invitedByUserId, accessExpiresAt: inv.accessExpiresAt });
      await tx.delete(sessionTable).where(eq(sessionTable.userId, createdUserId));
      await recordConfigAudit(tx, {
        merchantId: inv.merchantId,
        actorUserId: createdUserId,
        entityType: "team_member",
        entityId: createdUserId,
        action: "join",
        newValues: { email: inv.email, role: inv.role, accessExpiresAt: inv.accessExpiresAt },
      });
    });
  } catch (error) {
    // Give the invitation back if the account could not be set up.
    await db.update(teamInvitations).set({ acceptedAt: null }).where(eq(teamInvitations.id, inv.id));
    if (createdUserId) await db.delete(user).where(eq(user.id, createdUserId)).catch(() => {});
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, error?.body?.message || error?.message || "Could not create your account.");
  }
  return { email: inv.email, role: inv.role, accessExpiresAt: inv.accessExpiresAt };
}

// ---------------------------------------------------------------------------
// Owner management
// ---------------------------------------------------------------------------

export async function listTeam(merchantId) {
  const members = await db
    .select({
      id: teamMembers.id,
      userId: teamMembers.userId,
      role: teamMembers.role,
      disabledAt: teamMembers.disabledAt,
      suspendedAt: teamMembers.suspendedAt,
      accessExpiresAt: teamMembers.accessExpiresAt,
      createdAt: teamMembers.createdAt,
      name: user.name,
      email: user.email,
      twoFactorEnabled: user.twoFactorEnabled,
      lastLoginAt: user.lastLoginAt,
    })
    .from(teamMembers)
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .where(eq(teamMembers.merchantId, merchantId))
    .orderBy(sql`${teamMembers.disabledAt} IS NOT NULL`, desc(teamMembers.createdAt));
  const invitations = await db
    .select({
      id: teamInvitations.id,
      email: teamInvitations.email,
      name: teamInvitations.name,
      role: teamInvitations.role,
      expiresAt: teamInvitations.expiresAt,
      accessExpiresAt: teamInvitations.accessExpiresAt,
      createdAt: teamInvitations.createdAt,
    })
    .from(teamInvitations)
    .where(
      and(
        eq(teamInvitations.merchantId, merchantId),
        isNull(teamInvitations.acceptedAt),
        isNull(teamInvitations.revokedAt),
        gt(teamInvitations.expiresAt, new Date())
      )
    )
    .orderBy(desc(teamInvitations.createdAt));
  return { members: members.map((m) => ({ ...m, active: !m.disabledAt && !m.suspendedAt })), invitations };
}

export async function revokeInvitation(merchantId, id, { actorRole = null } = {}) {
  if (actorRole) {
    const [pending] = await db.select({ role: teamInvitations.role }).from(teamInvitations).where(and(eq(teamInvitations.id, id), eq(teamInvitations.merchantId, merchantId))).limit(1);
    assertMayManage(actorRole, { targetRole: pending?.role });
  }
  const [row] = await db
    .update(teamInvitations)
    .set({ revokedAt: new Date() })
    .where(and(eq(teamInvitations.id, id), eq(teamInvitations.merchantId, merchantId), isNull(teamInvitations.acceptedAt), isNull(teamInvitations.revokedAt)))
    .returning({ id: teamInvitations.id, email: teamInvitations.email });
  if (!row) throw new ApiError(404, "Pending invitation not found.");
  await recordConfigAudit(db, { merchantId, entityType: "team_invitation", entityId: id, action: "revoke", newValues: { email: row.email } });
  return { revoked: true, id };
}

/**
 * What an administrator may not do in Team & Access (the owner may do everything): give anyone the
 * administrator role, or change, suspend or remove an administrator - themselves included. That keeps
 * administrators from promoting themselves or locking out each other; only the owner decides that.
 * `actorRole` is null for the owner.
 */
export function assertMayManage(actorRole, { targetRole = null, newRole = null } = {}) {
  if (actorRole !== "administrator") return;
  if (newRole === "administrator") throw new ApiError(403, "Only the account owner can make someone an administrator.");
  if (targetRole === "administrator") throw new ApiError(403, "Only the account owner can change or remove an administrator.");
}

async function loadMember(executor, merchantId, id) {
  const [row] = await executor
    .select()
    .from(teamMembers)
    .where(and(eq(teamMembers.id, id), eq(teamMembers.merchantId, merchantId)))
    .limit(1);
  if (!row) throw new ApiError(404, "Team member not found.");
  return row;
}

export async function updateMemberRole(merchantId, id, role, options = {}) {
  const { role: saved } = await updateMember(merchantId, id, { role }, options);
  return { id, role: saved };
}

/**
 * Edit a member: role, access end date (set, extend or clear) and temporary suspension.
 * Suspending ends their sessions at once; enabling lets them sign in again. Removing is separate
 * (removeMember) and cannot be undone here.
 */
export async function updateMember(merchantId, id, { role, accessExpiresAt, suspended }, { actorRole = null } = {}) {
  return db.transaction(async (tx) => {
    const member = await loadMember(tx, merchantId, id);
    assertMayManage(actorRole, { targetRole: member.role, newRole: role });
    if (member.disabledAt) throw new ApiError(409, "This person no longer has access.");
    if (role !== undefined && !TEAM_ROLES.includes(role)) throw new ApiError(400, "Choose a valid role.");

    const updates = {};
    if (role !== undefined && role !== member.role) updates.role = role;
    if (accessExpiresAt !== undefined) {
      const next = accessExpiresAt ? new Date(accessExpiresAt) : null;
      if ((next?.getTime() ?? null) !== (member.accessExpiresAt ? new Date(member.accessExpiresAt).getTime() : null)) updates.accessExpiresAt = next;
    }
    if (suspended === true && !member.suspendedAt) updates.suspendedAt = new Date();
    if (suspended === false && member.suspendedAt) updates.suspendedAt = null;

    const after = { role: member.role, accessExpiresAt: member.accessExpiresAt, suspendedAt: member.suspendedAt, ...updates };
    if (Object.keys(updates).length) {
      await tx.update(teamMembers).set({ ...updates, updatedAt: new Date() }).where(eq(teamMembers.id, id));
      if (updates.suspendedAt) await tx.delete(sessionTable).where(eq(sessionTable.userId, member.userId));
      const action = "suspendedAt" in updates ? (updates.suspendedAt ? "suspend" : "enable") : "update";
      const pick = (o) => Object.fromEntries(Object.keys(updates).map((k) => [k, o[k] ?? null]));
      await recordConfigAudit(tx, { merchantId, entityType: "team_member", entityId: member.userId, action, oldValues: pick(member), newValues: pick(after) });
    }
    return { id, role: after.role, accessExpiresAt: after.accessExpiresAt ?? null, suspendedAt: after.suspendedAt ?? null };
  });
}

/** Removes access immediately: membership disabled and every session of that login ended. */
export async function removeMember(merchantId, id, { actorRole = null } = {}) {
  return db.transaction(async (tx) => {
    const member = await loadMember(tx, merchantId, id);
    assertMayManage(actorRole, { targetRole: member.role });
    if (member.disabledAt) return { removed: true, id, alreadyRemoved: true };
    await tx.update(teamMembers).set({ disabledAt: new Date(), updatedAt: new Date() }).where(eq(teamMembers.id, id));
    await tx.delete(sessionTable).where(eq(sessionTable.userId, member.userId));
    await recordConfigAudit(tx, { merchantId, entityType: "team_member", entityId: member.userId, action: "remove", oldValues: { role: member.role } });
    return { removed: true, id };
  });
}
