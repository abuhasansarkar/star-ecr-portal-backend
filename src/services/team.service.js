import crypto from "crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { assertWithinPlanLimit } from "./billing.service.js";
import { env } from "../config/env.js";
import { auth } from "../config/auth.js";
import { isMailerConfigured, sendMail } from "../config/mailer.js";
import { session as sessionTable, teamInvitations, teamMembers, user } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { recordConfigAudit } from "../utils/audit.js";
import { escapeHtml } from "../utils/html.js";

export const TEAM_ROLES = ["manager", "accountant"];
const INVITE_TTL_DAYS = 7;

const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const normalizeEmail = (e) => String(e || "").trim().toLowerCase();

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

/** Never available to team members, whatever their role (owner-only account matters). */
const OWNER_ONLY = [
  [null, /^\/team(\/|$)/],
  [null, /^\/auth\/cvr-verification(\/|$)/],
  [null, /^\/auth\/complete-google-onboarding$/],
  [null, /^\/auth\/admin(\/|$)/],
  [null, /^\/auth\/crypto-whitelist(\/|$)/],
  ["PATCH", /^\/auth\/me$/],
  // Subscription and payment of StarPay itself is the account owner's decision.
  ["POST", /^\/billing(\/|$)/],
];

/** Writes an accountant may do (everything else they can only read). */
const ACCOUNTANT_WRITES = [["POST", /^\/compliance\/saft-exports$/]];

/** Decides whether a team member with `role` may call `method path` (path relative to /api/v1). */
export function isAllowedForTeamRole(role, method, path) {
  const p = path.length > 1 ? path.replace(/\/+$/, "") : path;
  if (OWNER_ONLY.some(([m, re]) => (!m || m === method) && re.test(p))) return false;
  if (role === "manager") return true;
  if (role === "accountant") {
    if (method === "GET" || method === "HEAD") return true;
    return ACCOUNTANT_WRITES.some(([m, re]) => m === method && re.test(p));
  }
  return false;
}

/** Active membership for a signed-in team user, with the merchant (owner) account row. */
export async function resolveTeamMembership(userId) {
  const [row] = await db
    .select({ role: teamMembers.role, merchantId: teamMembers.merchantId })
    .from(teamMembers)
    .where(and(eq(teamMembers.userId, userId), isNull(teamMembers.disabledAt)))
    .limit(1);
  if (!row) return null;
  const [owner] = await db.select().from(user).where(eq(user.id, row.merchantId)).limit(1);
  if (!owner) return null;
  return { role: row.role, owner };
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

async function sendInviteEmail({ email, link, companyName, role, inviterName }) {
  const roleText = role === "manager" ? "leder (manager)" : "bogholder (accountant)";
  const company = companyName || "en virksomhed";
  return sendMail({
    to: email,
    subject: `Invitation til StarPay fra ${company}`,
    text: `${inviterName || "Ejeren"} har inviteret dig til ${company} på StarPay som ${roleText}.\n\nOpret din adgang her (gyldig i ${INVITE_TTL_DAYS} dage):\n${link}\n\nHvis du ikke forventede denne mail, kan du ignorere den.`,
    html: `<p>${escapeHtml(inviterName || "Ejeren")} har inviteret dig til <strong>${escapeHtml(company)}</strong> på StarPay som ${escapeHtml(roleText)}.</p>
<p><a href="${escapeHtml(link)}">Opret din adgang</a> (linket er gyldigt i ${INVITE_TTL_DAYS} dage).</p>
<p style="color:#666">Hvis du ikke forventede denne mail, kan du ignorere den.</p>`,
  });
}

export async function createInvitation(merchantId, { email, role }, inviter) {
  await assertWithinPlanLimit(merchantId, "teamMembers");
  const normalized = normalizeEmail(email);
  if (!TEAM_ROLES.includes(role)) throw new ApiError(400, "Choose a valid role.");
  const [existing] = await db.select({ id: user.id }).from(user).where(sql`LOWER(${user.email}) = ${normalized}`).limit(1);
  if (existing) {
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
      .values({ merchantId, email: normalized, role, tokenHash: sha256(token), expiresAt, invitedByUserId: inviter?.id ?? merchantId })
      .returning();
    await recordConfigAudit(tx, {
      merchantId,
      entityType: "team_invitation",
      entityId: inserted.id,
      action: "create",
      newValues: { email: normalized, role },
    });
    return inserted;
  });

  const link = `${env.CLIENT_URL.replace(/\/+$/, "")}/accept-invite?token=${encodeURIComponent(token)}`;
  const { delivered } = await sendInviteEmail({ email: normalized, link, companyName: owner?.companyName, role, inviterName: inviter?.name || owner?.name });
  return {
    id: row.id,
    email: normalized,
    role,
    expiresAt,
    delivered,
    // Only outside production without a mail server (local development and tests).
    ...(env.NODE_ENV !== "production" && !isMailerConfigured() ? { devLink: link } : {}),
  };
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
  return { email: inv.email, role: inv.role, companyName: owner?.companyName ?? null, expiresAt: inv.expiresAt };
}

/** Invitee sets name + password; their own login is created and linked to the merchant. */
export async function acceptInvitation({ token, name, password }) {
  const inv = await findUsableInvitation(db, token);
  const [existing] = await db.select({ id: user.id }).from(user).where(sql`LOWER(${user.email}) = ${inv.email}`).limit(1);
  if (existing) throw new ApiError(409, "This email already has a StarPay account.");

  // Claim the invitation first so it can be used once even under concurrent requests.
  const [claimed] = await db
    .update(teamInvitations)
    .set({ acceptedAt: new Date() })
    .where(and(eq(teamInvitations.id, inv.id), isNull(teamInvitations.acceptedAt), isNull(teamInvitations.revokedAt), gt(teamInvitations.expiresAt, new Date())))
    .returning({ id: teamInvitations.id });
  if (!claimed) throw new ApiError(410, "This invitation has already been used.");

  let createdUserId;
  try {
    const result = await auth.api.signUpEmail({ body: { email: inv.email, password, name } });
    createdUserId = result?.user?.id;
    if (!createdUserId) throw new Error("Account could not be created.");
    await db.transaction(async (tx) => {
      // The invitation link proved the address; team logins carry no company data of their own.
      await tx.update(user).set({ role: "team", emailVerified: true, updatedAt: new Date() }).where(eq(user.id, createdUserId));
      await tx.insert(teamMembers).values({ merchantId: inv.merchantId, userId: createdUserId, role: inv.role, invitedByUserId: inv.invitedByUserId });
      await tx.delete(sessionTable).where(eq(sessionTable.userId, createdUserId));
      await recordConfigAudit(tx, {
        merchantId: inv.merchantId,
        actorUserId: createdUserId,
        entityType: "team_member",
        entityId: createdUserId,
        action: "join",
        newValues: { email: inv.email, role: inv.role },
      });
    });
  } catch (error) {
    // Give the invitation back if the account could not be set up.
    await db.update(teamInvitations).set({ acceptedAt: null }).where(eq(teamInvitations.id, inv.id));
    if (createdUserId) await db.delete(user).where(eq(user.id, createdUserId)).catch(() => {});
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, error?.body?.message || error?.message || "Could not create your account.");
  }
  return { email: inv.email, role: inv.role };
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
      createdAt: teamMembers.createdAt,
      name: user.name,
      email: user.email,
      twoFactorEnabled: user.twoFactorEnabled,
    })
    .from(teamMembers)
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .where(eq(teamMembers.merchantId, merchantId))
    .orderBy(sql`${teamMembers.disabledAt} IS NOT NULL`, desc(teamMembers.createdAt));
  const invitations = await db
    .select({
      id: teamInvitations.id,
      email: teamInvitations.email,
      role: teamInvitations.role,
      expiresAt: teamInvitations.expiresAt,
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
  return { members: members.map((m) => ({ ...m, active: !m.disabledAt })), invitations };
}

export async function revokeInvitation(merchantId, id) {
  const [row] = await db
    .update(teamInvitations)
    .set({ revokedAt: new Date() })
    .where(and(eq(teamInvitations.id, id), eq(teamInvitations.merchantId, merchantId), isNull(teamInvitations.acceptedAt), isNull(teamInvitations.revokedAt)))
    .returning({ id: teamInvitations.id, email: teamInvitations.email });
  if (!row) throw new ApiError(404, "Pending invitation not found.");
  await recordConfigAudit(db, { merchantId, entityType: "team_invitation", entityId: id, action: "revoke", newValues: { email: row.email } });
  return { revoked: true, id };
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

export async function updateMemberRole(merchantId, id, role) {
  if (!TEAM_ROLES.includes(role)) throw new ApiError(400, "Choose a valid role.");
  return db.transaction(async (tx) => {
    const member = await loadMember(tx, merchantId, id);
    if (member.disabledAt) throw new ApiError(409, "This person no longer has access.");
    if (member.role === role) return { id, role };
    await tx.update(teamMembers).set({ role, updatedAt: new Date() }).where(eq(teamMembers.id, id));
    await recordConfigAudit(tx, { merchantId, entityType: "team_member", entityId: member.userId, action: "update", oldValues: { role: member.role }, newValues: { role } });
    return { id, role };
  });
}

/** Removes access immediately: membership disabled and every session of that login ended. */
export async function removeMember(merchantId, id) {
  return db.transaction(async (tx) => {
    const member = await loadMember(tx, merchantId, id);
    if (member.disabledAt) return { removed: true, id, alreadyRemoved: true };
    await tx.update(teamMembers).set({ disabledAt: new Date(), updatedAt: new Date() }).where(eq(teamMembers.id, id));
    await tx.delete(sessionTable).where(eq(sessionTable.userId, member.userId));
    await recordConfigAudit(tx, { merchantId, entityType: "team_member", entityId: member.userId, action: "remove", oldValues: { role: member.role } });
    return { removed: true, id };
  });
}
