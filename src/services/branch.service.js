import crypto from "crypto";
import { db } from "../config/db.js";
import { assertWithinPlanLimit } from "./billing.service.js";
import { createNotification } from "./notification.service.js";
import {
  user as userTable,
  branches,
  posRoles,
  posStaffAccounts,
  posStaffSessions,
  posRegisters,
  paymentMethods,
  shifts,
  posTransactions,
  transactionPayments,
  electronicJournalEvents,
  cashMovements,
} from "../db/schema.js";
import { eq, ne, and, desc, asc, inArray, isNull, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { hasSkatHistory } from "./skat.service.js";
import { ALL_DAYS, describeSchedule, formatExpiryDay, isExpired, isWithinSchedule, parseStaffExpiry } from "../utils/staffSchedule.js";
import { env } from "../config/env.js";
import { dkkToOre, oreToDkk } from "../utils/pricing.js";
import { assertMerchantRefsOwned } from "../utils/ownership.js";
import { appendJournalEvent } from "../utils/journal.js";
import { recordConfigAudit } from "../utils/audit.js";
import { getSecuritySettings } from "./settings.service.js";

function hashStaffPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

function verifyStaffPassword(password, storedHash) {
  if (!storedHash || !storedHash.startsWith("scrypt:")) return false;
  const [, salt, originalHex] = storedHash.split(":");
  if (!salt || !originalHex) return false;
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  const originalBuf = Buffer.from(originalHex, "hex");
  if (derivedBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

// ---------------- Branches ----------------

export async function ensureDefaultBranch(merchantId) {
  const existing = await db
    .select({ id: branches.id })
    .from(branches)
    .where(eq(branches.merchantId, merchantId))
    .limit(1);

  if (existing.length > 0) return;

  const [merchant] = await db
    .select()
    .from(userTable)
    .where(eq(userTable.id, merchantId))
    .limit(1);

  const addressStreet = [merchant?.addressStreet, merchant?.addressNumber].filter(Boolean).join(" ").trim();

  // A branch name holds 100 characters; a company name can be longer.
  const company = merchant?.companyName?.trim().slice(0, 93).trim();

  await db
    .insert(branches)
    .values({
      merchantId,
      name: company ? `${company} - Main` : "Main Branch",
      addressStreet: addressStreet.slice(0, 200) || null,
      addressPostal: merchant?.postCode?.slice(0, 200) || null,
      addressCity: merchant?.city?.slice(0, 200) || null,
      timeZone: env.DEFAULT_TIMEZONE,
      active: true,
    })
    .onConflictDoNothing();
}

export async function listBranches(merchantId) {
  await ensureDefaultBranch(merchantId);
  return db.select().from(branches).where(eq(branches.merchantId, merchantId)).orderBy(asc(branches.createdAt));
}

export async function createBranch(merchantId, payload) {
  await assertWithinPlanLimit(merchantId, "branches");
  const [created] = await db
    .insert(branches)
    .values({
      merchantId,
      name: payload.name.trim(),
      addressStreet: payload.addressStreet?.trim() || null,
      addressPostal: payload.addressPostal?.trim() || null,
      addressCity: payload.addressCity?.trim() || null,
      phone: payload.phone?.trim() || null,
      timeZone: payload.timeZone?.trim() || env.DEFAULT_TIMEZONE,
      active: payload.active ?? true,
    })
    .returning();
  await recordConfigAudit(db, { merchantId, entityType: "branch", entityId: created.id, action: "create", newValues: created });
  return created;
}

export async function updateBranch(merchantId, branchId, patch) {
  if (patch.active === true) {
    const [current] = await db.select({ active: branches.active }).from(branches).where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId))).limit(1);
    if (current && !current.active) await assertWithinPlanLimit(merchantId, "branches");
  }
  const updates = { updatedAt: new Date() };
  if (patch.name !== undefined) updates.name = patch.name.trim();
  if (patch.addressStreet !== undefined) updates.addressStreet = patch.addressStreet;
  if (patch.addressPostal !== undefined) updates.addressPostal = patch.addressPostal;
  if (patch.addressCity !== undefined) updates.addressCity = patch.addressCity;
  if (patch.phone !== undefined) updates.phone = patch.phone;
  if (patch.timeZone !== undefined) updates.timeZone = patch.timeZone;
  if (patch.active !== undefined) updates.active = patch.active;

  const [updated] = await db
    .update(branches)
    .set(updates)
    .where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId)))
    .returning();

  if (!updated) throw new ApiError(404, "Branch not found.");
  await recordConfigAudit(db, { merchantId, entityType: "branch", entityId: branchId, action: "update", newValues: updated });
  return updated;
}

async function hasFiscalHistory(merchantId, column, journalColumn, id) {
  const [tx] = await db
    .select({ id: posTransactions.id })
    .from(posTransactions)
    .where(and(eq(posTransactions.merchantId, merchantId), eq(column, id)))
    .limit(1);
  if (tx) return true;
  const [ej] = await db
    .select({ id: electronicJournalEvents.id })
    .from(electronicJournalEvents)
    .where(and(eq(electronicJournalEvents.merchantId, merchantId), eq(journalColumn, id)))
    .limit(1);
  return Boolean(ej) || hasSkatHistory(merchantId, id);
}

export { hasFiscalHistory };

export async function deleteBranch(merchantId, branchId) {
  if (await hasFiscalHistory(merchantId, posTransactions.branchId, electronicJournalEvents.branchId, branchId)) {
    throw new ApiError(
      409,
      "This branch has sales or journal history and must be kept for compliance. Deactivate it instead (set active to false)."
    );
  }
  const [deleted] = await db
    .delete(branches)
    .where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId)))
    .returning({ id: branches.id });

  if (!deleted) throw new ApiError(404, "Branch not found.");
  await recordConfigAudit(db, { merchantId, entityType: "branch", entityId: branchId, action: "delete" });
  return { deleted: true, id: branchId };
}

// ---------------- POS Roles & Staff Accounts ----------------

export async function ensureDefaultRoles(merchantId) {
  const existing = await db
    .select({ id: posRoles.id })
    .from(posRoles)
    .where(eq(posRoles.merchantId, merchantId))
    .limit(1);
  if (existing.length > 0) return;

  await db
    .insert(posRoles)
    .values([
      {
        merchantId,
        name: "manager",
        permissionsBlob: JSON.stringify(Object.fromEntries(POS_PERMISSION_KEYS.map((k) => [k, true]))),
      },
      {
        merchantId,
        name: "cashier",
        permissionsBlob: JSON.stringify(Object.fromEntries(POS_PERMISSION_KEYS.map((k) => [k, k === "sale" || k === "shiftClose"]))),
      },
    ])
    .onConflictDoNothing();
}

export async function listPosRoles(merchantId) {
  await ensureDefaultRoles(merchantId);
  return db.select().from(posRoles).where(eq(posRoles.merchantId, merchantId)).orderBy(asc(posRoles.name));
}

export async function createPosRole(merchantId, { name, permissionsBlob = "{}" }) {
  const [created] = await db
    .insert(posRoles)
    .values({ merchantId, name: name.trim(), permissionsBlob })
    .returning();
  await recordConfigAudit(db, { merchantId, entityType: "pos_role", entityId: created.id, action: "create", newValues: created });
  return created;
}

export async function updatePosRole(merchantId, roleId, patch) {
  const updates = { updatedAt: new Date() };
  if (patch.name !== undefined) updates.name = patch.name.trim();
  if (patch.permissionsBlob !== undefined) updates.permissionsBlob = patch.permissionsBlob;

  const [updated] = await db
    .update(posRoles)
    .set(updates)
    .where(and(eq(posRoles.id, roleId), eq(posRoles.merchantId, merchantId)))
    .returning();
  if (!updated) throw new ApiError(404, "POS role not found.");
  await recordConfigAudit(db, { merchantId, entityType: "pos_role", entityId: roleId, action: "update", newValues: updated });
  return updated;
}

/** Access-limit fields from a create/update payload (only the ones sent). */
function scheduleValues(payload) {
  const out = {};
  if (payload.expiresAt !== undefined) out.expiresAt = parseStaffExpiry(payload.expiresAt);
  if (payload.loginDays !== undefined) out.loginDays = payload.loginDays === ALL_DAYS ? null : payload.loginDays;
  if (payload.loginFrom !== undefined) out.loginFrom = payload.loginFrom;
  if (payload.loginTo !== undefined) out.loginTo = payload.loginTo;
  return out;
}

function sanitizeStaff(row) {
  const { passwordHash, failedLoginCount, ...safe } = row;
  return safe;
}

export async function listStaffAccounts(merchantId) {
  const rows = await db
    .select()
    .from(posStaffAccounts)
    .where(eq(posStaffAccounts.merchantId, merchantId))
    .orderBy(asc(posStaffAccounts.username));
  return rows.map(sanitizeStaff);
}

export async function createStaffAccount(merchantId, payload) {
  await assertWithinPlanLimit(merchantId, "staff");
  await assertMerchantRefsOwned(db, merchantId, {
    branchId: payload.branchId,
    roleId: payload.roleId,
  });

  const [created] = await db
    .insert(posStaffAccounts)
    .values({
      merchantId,
      branchId: payload.branchId ?? null,
      roleId: payload.roleId ?? null,
      username: payload.username.trim().toLowerCase(),
      firstName: payload.firstName ?? null,
      lastName: payload.lastName ?? null,
      passwordHash: hashStaffPassword(payload.password),
      active: payload.active ?? true,
      ...scheduleValues(payload),
    })
    .returning();

  await recordConfigAudit(db, { merchantId, entityType: "pos_staff_account", entityId: created.id, action: "create", newValues: created });
  return sanitizeStaff(created);
}

export async function updateStaffAccount(merchantId, staffId, patch) {
  await assertMerchantRefsOwned(db, merchantId, {
    branchId: patch.branchId,
    roleId: patch.roleId,
  });

  if (patch.active === true) {
    // Switching an account on again counts against the plan just like creating one.
    const [current] = await db.select({ active: posStaffAccounts.active }).from(posStaffAccounts).where(and(eq(posStaffAccounts.id, staffId), eq(posStaffAccounts.merchantId, merchantId))).limit(1);
    if (current && !current.active) await assertWithinPlanLimit(merchantId, "staff");
  }

  const updates = { updatedAt: new Date() };
  if (patch.branchId !== undefined) updates.branchId = patch.branchId;
  if (patch.roleId !== undefined) updates.roleId = patch.roleId;
  if (patch.username !== undefined) updates.username = patch.username.trim().toLowerCase();
  if (patch.firstName !== undefined) updates.firstName = patch.firstName;
  if (patch.lastName !== undefined) updates.lastName = patch.lastName;
  if (patch.password !== undefined) {
    updates.passwordHash = hashStaffPassword(patch.password);
    // A PIN reset by the merchant also clears any lockout.
    updates.failedLoginCount = 0;
    updates.lockedUntil = null;
  }
  if (patch.active !== undefined) updates.active = patch.active;
  Object.assign(updates, scheduleValues(patch));

  const [updated] = await db
    .update(posStaffAccounts)
    .set(updates)
    .where(and(eq(posStaffAccounts.id, staffId), eq(posStaffAccounts.merchantId, merchantId)))
    .returning();

  if (!updated) throw new ApiError(404, "Staff account not found.");
  await recordConfigAudit(db, {
    merchantId,
    entityType: "pos_staff_account",
    entityId: staffId,
    action: "update",
    newValues: { ...updated, passwordChanged: patch.password !== undefined },
  });
  return sanitizeStaff(updated);
}

const DUMMY_STAFF_HASH = hashStaffPassword(crypto.randomBytes(16).toString("hex"));
const STAFF_MAX_FAILED_ATTEMPTS = 5;
// Lockout duration is 15 minutes (see the INTERVAL literal in loginStaffSession).

/**
 * POS role rights. The backend enforces sale, refund, discount, shiftClose, cashInOut and customerBalance;
 * catalogEdit and systemSettings are enforced by the till (no backend endpoint for them).
 * fullControl grants every right.
 */
export const POS_PERMISSION_KEYS = [
  "sale",
  "refund",
  "discount",
  "shiftClose",
  "cashInOut",
  "customerBalance",
  "catalogEdit",
  "systemSettings",
  "fullControl",
];

/** True when a role's permissions grant `key` (fullControl grants all). Deny by default. */
export function roleGrants(perms, key) {
  return Boolean(perms && typeof perms === "object" && (perms.fullControl === true || perms[key] === true));
}

/**
 * Enforces a POS role permission when a staffUserId is attached to an operation.
 * Deny by default: the role must explicitly grant the permission (`"key": true`).
 * A staff account without a role, with an unreadable permissions blob, or with the key
 * missing is refused. Operations without a staffUserId run with the merchant owner's authority.
 */
export async function assertStaffRolePermission(executor, merchantId, staffUserId, permissionKey) {
  if (!staffUserId) return;

  const [row] = await executor
    .select({
      active: posStaffAccounts.active,
      expiresAt: posStaffAccounts.expiresAt,
      roleId: posStaffAccounts.roleId,
      permissionsBlob: posRoles.permissionsBlob,
    })
    .from(posStaffAccounts)
    .leftJoin(posRoles, eq(posStaffAccounts.roleId, posRoles.id))
    .where(and(eq(posStaffAccounts.id, staffUserId), eq(posStaffAccounts.merchantId, merchantId)))
    .limit(1);

  if (!row || !row.active) {
    throw new ApiError(403, "POS staff account is inactive or unavailable.");
  }
  if (isExpired(row)) {
    throw new ApiError(403, `This staff account expired on ${formatExpiryDay(row.expiresAt)}.`);
  }
  if (!row.roleId || !row.permissionsBlob) {
    throw new ApiError(403, `POS staff account has no role assigned, so '${permissionKey}' is not permitted.`);
  }

  let perms;
  try {
    perms = JSON.parse(row.permissionsBlob);
  } catch {
    throw new ApiError(403, `POS staff role permissions are unreadable, so '${permissionKey}' is not permitted.`);
  }

  if (!roleGrants(perms, permissionKey)) {
    throw new ApiError(403, `POS staff role lacks '${permissionKey}' permission.`);
  }
}

/** A cashier's till session ends by itself this long after login, even if the till never logs out. */
export const STAFF_SESSION_MAX_HOURS = 12;

/** True when a pos_staff_sessions row is older than STAFF_SESSION_MAX_HOURS. */
export function isStaffSessionExpired(sessionRow, now = Date.now()) {
  const started = sessionRow?.loginTime ? new Date(sessionRow.loginTime).getTime() : NaN;
  return Number.isFinite(started) && now - started > STAFF_SESSION_MAX_HOURS * 60 * 60 * 1000;
}

/**
 * For sales, refunds, shift close and points sent by a paired till: the cashier must be signed in on
 * this register. Returns the session's own staff member, so whatever staffUserId the till sent is
 * never trusted. Each refusal carries a code in `errors[0].code`:
 *   STAFF_SESSION_REQUIRED (403)        no staffSessionId sent
 *   STAFF_SESSION_NOT_FOUND (404)       not this merchant's session
 *   STAFF_SESSION_ENDED (409)           the cashier already logged out
 *   STAFF_SESSION_OTHER_REGISTER (403)  signed in on another register
 *   STAFF_SESSION_EXPIRED (401)         older than STAFF_SESSION_MAX_HOURS (the session is closed)
 *   STAFF_INACTIVE / STAFF_EXPIRED / STAFF_OUTSIDE_HOURS (403)  the account may no longer work now
 */
export async function resolveDeviceStaffSession(merchantId, deviceId, staffSessionId) {
  const refuse = (status, message, code, extra = {}) => new ApiError(status, message, [{ code, ...extra }]);
  if (!staffSessionId) {
    throw refuse(403, "Sign in a staff member on the till first (staffSessionId is required).", "STAFF_SESSION_REQUIRED");
  }
  const [row] = await db
    .select({ session: posStaffSessions, staff: posStaffAccounts })
    .from(posStaffSessions)
    .innerJoin(posStaffAccounts, eq(posStaffSessions.staffUserId, posStaffAccounts.id))
    .where(and(eq(posStaffSessions.id, staffSessionId), eq(posStaffSessions.merchantId, merchantId)))
    .limit(1);
  if (!row) throw refuse(404, "Selected staff session does not exist for this merchant.", "STAFF_SESSION_NOT_FOUND");
  const { session, staff } = row;
  if (session.logoutTime) throw refuse(409, "This staff session has ended. Sign in again on the till.", "STAFF_SESSION_ENDED");
  if (deviceId && session.deviceId !== deviceId) {
    throw refuse(403, "This staff session belongs to a different POS register. Sign in on this till.", "STAFF_SESSION_OTHER_REGISTER");
  }
  if (isStaffSessionExpired(session)) {
    await db.transaction(async (tx) => {
      const [closed] = await tx
        .update(posStaffSessions)
        .set({ logoutTime: new Date() })
        .where(and(eq(posStaffSessions.id, session.id), isNull(posStaffSessions.logoutTime)))
        .returning();
      if (closed) {
        await appendJournalEvent(tx, {
          merchantId,
          branchId: staff.branchId,
          deviceId: closed.deviceId,
          staffUserId: closed.staffUserId,
          staffSessionId: closed.id,
          eventType: "STAFF_LOGOUT",
          data: { sessionId: closed.id, reason: "expired" },
        });
      }
    });
    throw refuse(401, `The staff session expired after ${STAFF_SESSION_MAX_HOURS} hours. Sign in again on the till.`, "STAFF_SESSION_EXPIRED");
  }
  if (!staff.active) throw refuse(403, `The staff account ${staff.username} is switched off.`, "STAFF_INACTIVE");
  if (isExpired(staff)) {
    throw refuse(403, `This staff account expired on ${formatExpiryDay(staff.expiresAt)}.`, "STAFF_EXPIRED", { expiresAt: staff.expiresAt });
  }
  if (!isWithinSchedule(staff)) {
    throw refuse(403, `${staff.username} may not work at this time (${describeSchedule(staff)}, Danish time).`, "STAFF_OUTSIDE_HOURS", {
      loginDays: staff.loginDays,
      loginFrom: staff.loginFrom,
      loginTo: staff.loginTo,
    });
  }
  return { staffUserId: staff.id, staffSessionId: session.id };
}

/** Rights a role's permission blob grants, in POS_PERMISSION_KEYS order (fullControl expands to all). */
function grantedKeys(permissionsBlob) {
  let perms = null;
  try {
    perms = permissionsBlob ? JSON.parse(permissionsBlob) : null;
  } catch {
    perms = null;
  }
  return POS_PERMISSION_KEYS.filter((k) => k !== "fullControl" && roleGrants(perms, k));
}

const REGISTER_OFFLINE_MS = 10 * 60 * 1000;

/**
 * Cashier login (till, or the portal's "Test cashier login"). Every refusal carries a reason code in
 * `errors[0].code` so the portal can explain it in the user's language:
 *   STAFF_BAD_CREDENTIALS (401)  unknown user or wrong PIN - deliberately not told apart
 *   STAFF_LOCKED (429)           5 wrong PINs; `lockedUntil`
 *   STAFF_INACTIVE (403)         right PIN, account switched off
 *   STAFF_EXPIRED (403)          right PIN, past the end date; `expiresAt`
 *   STAFF_OUTSIDE_HOURS (403)    right PIN, outside allowed days/hours; `loginDays`, `loginFrom`, `loginTo`
 *   REGISTER_NOT_FOUND (404)     the chosen register is not this merchant's
 *   STAFF_OTHER_BRANCH (403)     register in another branch, and the owner blocks that
 * Who-is-it details (inactive, expired, hours) are only given after a correct PIN, so they reveal
 * nothing to someone guessing. On success the response also describes the role's rights and the
 * register, with `warnings` for things that will stop the cashier at the till (no role, no sale right,
 * register in another branch, register offline).
 */
export async function loginStaffSession(merchantId, { username, password, deviceId = null, source = "till" }) {
  const cleanUser = username.trim().toLowerCase();
  const refuse = (status, message, code, extra = {}) => new ApiError(status, message, [{ code, ...extra }]);

  const [staff] = await db
    .select()
    .from(posStaffAccounts)
    .where(and(eq(posStaffAccounts.merchantId, merchantId), eq(posStaffAccounts.username, cleanUser)))
    .limit(1);

  // Lockout state lives in the database so it survives restarts and applies across instances.
  if (staff?.lockedUntil && staff.lockedUntil.getTime() > Date.now()) {
    throw refuse(429, "Too many failed POS staff login attempts. Please try again in 15 minutes.", "STAFF_LOCKED", { lockedUntil: staff.lockedUntil });
  }

  if (staff) {
    // Count the attempt before checking the PIN. One UPDATE at a time touches the row, so guesses sent
    // in parallel share the same 5 tries. A correct PIN resets the counter below.
    const [counted] = await db
      .update(posStaffAccounts)
      .set({
        failedLoginCount: sql`CASE WHEN ${posStaffAccounts.lockedUntil} IS NOT NULL THEN 1 ELSE ${posStaffAccounts.failedLoginCount} + 1 END`,
        lockedUntil: sql`CASE WHEN (CASE WHEN ${posStaffAccounts.lockedUntil} IS NOT NULL THEN 1 ELSE ${posStaffAccounts.failedLoginCount} + 1 END) >= ${STAFF_MAX_FAILED_ATTEMPTS} THEN NOW() + INTERVAL '15 minutes' ELSE NULL END`,
      })
      .where(and(eq(posStaffAccounts.id, staff.id), sql`(${posStaffAccounts.lockedUntil} IS NULL OR ${posStaffAccounts.lockedUntil} <= NOW())`))
      .returning({ lockedUntil: posStaffAccounts.lockedUntil });
    if (!counted) {
      throw refuse(429, "Too many failed POS staff login attempts. Please try again in 15 minutes.", "STAFF_LOCKED");
    }
  }
  // An unknown username is checked against a dummy hash, so the answer takes equally long.
  if (!verifyStaffPassword(password, staff?.passwordHash ?? DUMMY_STAFF_HASH) || !staff) {
    throw refuse(401, "Invalid POS staff credentials or inactive account.", "STAFF_BAD_CREDENTIALS");
  }

  // The PIN was right: the attempt counted above (and any lock it caused) does not stand.
  await db.update(posStaffAccounts).set({ failedLoginCount: 0, lockedUntil: null }).where(eq(posStaffAccounts.id, staff.id));

  // Checked after the PIN, so these messages never reveal anything to someone guessing.
  if (!staff.active) {
    throw refuse(403, `The staff account ${staff.username} is switched off. Turn it on under Staff to let them log in.`, "STAFF_INACTIVE");
  }
  if (isExpired(staff)) {
    throw refuse(403, `This staff account expired on ${formatExpiryDay(staff.expiresAt)}.`, "STAFF_EXPIRED", { expiresAt: staff.expiresAt });
  }
  if (!isWithinSchedule(staff)) {
    throw refuse(403, `${staff.username} may not log in at this time (${describeSchedule(staff)}, Danish time).`, "STAFF_OUTSIDE_HOURS", {
      loginDays: staff.loginDays,
      loginFrom: staff.loginFrom,
      loginTo: staff.loginTo,
    });
  }

  let register = null;
  if (deviceId) {
    [register] = await db
      .select({ id: posRegisters.id, name: posRegisters.name, terminalId: posRegisters.terminalId, branchId: posRegisters.branchId, lastHeartbeatAt: posRegisters.lastHeartbeatAt })
      .from(posRegisters)
      .where(and(eq(posRegisters.id, deviceId), eq(posRegisters.merchantId, merchantId)))
      .limit(1);
    if (!register) throw refuse(404, "Selected POS register does not exist for this merchant.", "REGISTER_NOT_FOUND");
  }

  const [role] = staff.roleId
    ? await db.select({ id: posRoles.id, name: posRoles.name, permissionsBlob: posRoles.permissionsBlob }).from(posRoles).where(eq(posRoles.id, staff.roleId)).limit(1)
    : [];
  const rights = grantedKeys(role?.permissionsBlob);
  const warnings = [];
  if (!role) warnings.push("NO_ROLE");
  else if (!rights.includes("sale")) warnings.push("NO_SALE_RIGHT");
  if (register && staff.branchId && register.branchId && register.branchId !== staff.branchId) {
    // The owner can turn this warning into a refusal (Settings: "Cashiers only on their own branch").
    if ((await getSecuritySettings(merchantId)).blockOtherBranchLogin) {
      throw refuse(403, `${staff.username} belongs to another branch and may not log in on this register.`, "STAFF_OTHER_BRANCH");
    }
    warnings.push("REGISTER_OTHER_BRANCH");
  }
  if (register && (!register.lastHeartbeatAt || Date.now() - new Date(register.lastHeartbeatAt).getTime() > REGISTER_OFFLINE_MS)) warnings.push("REGISTER_OFFLINE");

  return db.transaction(async (tx) => {
    const [sessionRow] = await tx
      .insert(posStaffSessions)
      .values({ merchantId, staffUserId: staff.id, deviceId })
      .returning();

    await appendJournalEvent(tx, {
      merchantId,
      branchId: staff.branchId,
      deviceId,
      staffUserId: staff.id,
      staffSessionId: sessionRow.id,
      eventType: "STAFF_LOGIN",
      // source "portal" = a test from the portal's "Test cashier login", not a cashier at a till.
      data: { username: staff.username, source },
    });

    return {
      session: sessionRow,
      staff: sanitizeStaff(staff),
      role: role ? { id: role.id, name: role.name, rights } : null,
      register,
      warnings,
    };
  });
}

/** `deviceId` (from a till): only sessions on that register can be ended. */
export async function logoutStaffSession(merchantId, sessionId, { source = "till", deviceId = null } = {}) {
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(posStaffSessions)
      .set({ logoutTime: new Date() })
      .where(
        and(
          eq(posStaffSessions.id, sessionId),
          eq(posStaffSessions.merchantId, merchantId),
          ...(deviceId ? [eq(posStaffSessions.deviceId, deviceId)] : []),
          isNull(posStaffSessions.logoutTime)
        )
      )
      .returning();

    if (!updated) throw new ApiError(404, "Active staff session not found.");

    await appendJournalEvent(tx, {
      merchantId,
      deviceId: updated.deviceId,
      staffUserId: updated.staffUserId,
      staffSessionId: updated.id,
      eventType: "STAFF_LOGOUT",
      data: { sessionId: updated.id, source },
    });

    return updated;
  });
}

export async function listStaffSessions(merchantId, { activeOnly = false } = {}) {
  const whereClause = activeOnly
    ? and(
        eq(posStaffSessions.merchantId, merchantId),
        isNull(posStaffSessions.logoutTime),
        // Sessions past STAFF_SESSION_MAX_HOURS no longer count as signed in.
        sql`${posStaffSessions.loginTime} > NOW() - make_interval(hours => ${STAFF_SESSION_MAX_HOURS})`
      )
    : eq(posStaffSessions.merchantId, merchantId);

  const rows = await db
    .select({
      id: posStaffSessions.id,
      merchantId: posStaffSessions.merchantId,
      staffUserId: posStaffSessions.staffUserId,
      deviceId: posStaffSessions.deviceId,
      loginTime: posStaffSessions.loginTime,
      logoutTime: posStaffSessions.logoutTime,
      username: posStaffAccounts.username,
    })
    .from(posStaffSessions)
    .leftJoin(posStaffAccounts, eq(posStaffSessions.staffUserId, posStaffAccounts.id))
    .where(whereClause)
    .orderBy(desc(posStaffSessions.loginTime))
    .limit(100);
  return rows.map((r) => ({ ...r, expired: !r.logoutTime && isStaffSessionExpired(r) }));
}

// ---------------- Payment Methods ----------------

export async function ensureDefaultPaymentMethods(merchantId) {
  const existing = await db
    .select({ id: paymentMethods.id })
    .from(paymentMethods)
    .where(eq(paymentMethods.merchantId, merchantId))
    .limit(1);

  if (existing.length > 0) return;

  await db
    .insert(paymentMethods)
    .values([
      { merchantId, code: "CASH", description: "Cash (DKK)", isDigital: false, isActive: true },
      { merchantId, code: "CARD", description: "Payment Card (Dankort/Visa/MC)", isDigital: true, isActive: true },
      { merchantId, code: "MOBILEPAY", description: "MobilePay", isDigital: true, isActive: true },
      // Off until the merchant has cleared crypto payments with their advisers (see docs/CRYPTO_COMPLIANCE_REVIEW.md).
      { merchantId, code: "CRYPTO", description: "Crypto Wallet", isDigital: true, isActive: false },
    ])
    .onConflictDoNothing();
}

export async function listPaymentMethods(merchantId) {
  await ensureDefaultPaymentMethods(merchantId);
  return db
    .select()
    .from(paymentMethods)
    .where(eq(paymentMethods.merchantId, merchantId))
    .orderBy(asc(paymentMethods.code));
}

export async function createPaymentMethod(merchantId, payload) {
  const [created] = await db
    .insert(paymentMethods)
    .values({
      merchantId,
      code: payload.code.trim().toUpperCase(),
      description: payload.description.trim(),
      isDigital: payload.isDigital ?? false,
      isActive: payload.isActive ?? true,
    })
    .returning();
  await recordConfigAudit(db, { merchantId, entityType: "payment_method", entityId: created.id, action: "create", newValues: created });
  return created;
}

export async function updatePaymentMethod(merchantId, methodId, patch) {
  const [existing] = await db
    .select()
    .from(paymentMethods)
    .where(and(eq(paymentMethods.id, methodId), eq(paymentMethods.merchantId, merchantId)))
    .limit(1);
  if (!existing) throw new ApiError(404, "Payment method not found.");

  const changesMeaning =
    (patch.isDigital !== undefined && patch.isDigital !== existing.isDigital) ||
    (patch.code !== undefined && patch.code.trim().toUpperCase() !== existing.code);
  if (changesMeaning) {
    const [used] = await db
      .select({ id: transactionPayments.id })
      .from(transactionPayments)
      .where(eq(transactionPayments.paymentMethodId, methodId))
      .limit(1);
    if (used) {
      // Cash-drawer reconciliation and SAF-T exports read these fields from historical payments.
      throw new ApiError(
        409,
        "This payment method has been used in sales, so its code and cash/digital type can no longer change. Deactivate it and create a new one instead."
      );
    }
  }

  const updates = { updatedAt: new Date() };
  if (patch.code !== undefined) updates.code = patch.code.trim().toUpperCase();
  if (patch.description !== undefined) updates.description = patch.description.trim();
  if (patch.isDigital !== undefined) updates.isDigital = patch.isDigital;
  if (patch.isActive !== undefined) updates.isActive = patch.isActive;

  const [updated] = await db
    .update(paymentMethods)
    .set(updates)
    .where(and(eq(paymentMethods.id, methodId), eq(paymentMethods.merchantId, merchantId)))
    .returning();
  if (!updated) throw new ApiError(404, "Payment method not found.");
  await recordConfigAudit(db, {
    merchantId,
    entityType: "payment_method",
    entityId: methodId,
    action: "update",
    oldValues: existing,
    newValues: updated,
  });
  return updated;
}

// ---------------- Shifts & Cash Drawer ----------------

function serializeShift(row) {
  return {
    id: row.id,
    branchId: row.branchId,
    staffUserId: row.staffUserId,
    deviceId: row.deviceId,
    startTime: row.startTime,
    endTime: row.endTime,
    openingFloat: oreToDkk(row.openingFloatOre),
    closingCashCounted: row.closingCashCountedOre !== null ? oreToDkk(row.closingCashCountedOre) : null,
    cashDifference: row.cashDifferenceOre !== null ? oreToDkk(row.cashDifferenceOre) : null,
  };
}

/** Net cash taken in a shift's live receipts (change and refunds included), in øre, by shift id. */
async function cashByShift(executor, merchantId, shiftIds) {
  if (!shiftIds.length) return new Map();
  const rows = await executor
    .select({ shiftId: posTransactions.shiftId, cashNetOre: sql`COALESCE(SUM(${transactionPayments.amountOre}), 0)::bigint` })
    .from(transactionPayments)
    .innerJoin(posTransactions, eq(transactionPayments.transactionId, posTransactions.id))
    .innerJoin(paymentMethods, eq(transactionPayments.paymentMethodId, paymentMethods.id))
    .where(
      and(
        eq(posTransactions.merchantId, merchantId),
        inArray(posTransactions.shiftId, shiftIds),
        eq(posTransactions.isTraining, false),
        ne(posTransactions.status, "voided"),
        eq(paymentMethods.isDigital, false)
      )
    )
    .groupBy(posTransactions.shiftId);
  return new Map(rows.map((r) => [r.shiftId, Number(r.cashNetOre)]));
}

/** Cash put in and taken out per shift (cash_movements), in øre, by shift id. */
export async function cashMovementTotalsByShift(executor, merchantId, shiftIds) {
  if (!shiftIds.length) return new Map();
  const rows = await executor
    .select({
      shiftId: cashMovements.shiftId,
      inOre: sql`COALESCE(SUM(${cashMovements.amountOre}) FILTER (WHERE ${cashMovements.type} = 'cash_in'), 0)::bigint`,
      outOre: sql`COALESCE(SUM(${cashMovements.amountOre}) FILTER (WHERE ${cashMovements.type} = 'cash_out'), 0)::bigint`,
      count: sql`COUNT(*)::int`,
    })
    .from(cashMovements)
    .where(and(eq(cashMovements.merchantId, merchantId), inArray(cashMovements.shiftId, shiftIds)))
    .groupBy(cashMovements.shiftId);
  return new Map(rows.map((r) => [r.shiftId, { inOre: Number(r.inOre), outOre: Number(r.outOre), count: Number(r.count) }]));
}

const NO_MOVEMENTS = { inOre: 0, outOre: 0, count: 0 };

/** Cash that should be in the drawer: opening float + cash taken (change and refunds included) + cash in − cash out. */
export async function expectedCashOre(executor, merchantId, shift) {
  const [cash, moves] = await Promise.all([
    cashByShift(executor, merchantId, [shift.id]),
    cashMovementTotalsByShift(executor, merchantId, [shift.id]),
  ]);
  const m = moves.get(shift.id) || NO_MOVEMENTS;
  return shift.openingFloatOre + (cash.get(shift.id) || 0) + m.inOre - m.outOre;
}

export async function listShifts(merchantId) {
  const rows = await db
    .select()
    .from(shifts)
    .where(eq(shifts.merchantId, merchantId))
    .orderBy(desc(shifts.startTime))
    .limit(50);
  // Open shifts show the cash that should be in the drawer now, to compare with the count.
  const cash = await cashByShift(db, merchantId, rows.filter((r) => !r.endTime).map((r) => r.id));
  const moves = await cashMovementTotalsByShift(db, merchantId, rows.map((r) => r.id));
  return rows.map((r) => {
    const m = moves.get(r.id) || NO_MOVEMENTS;
    return {
      ...serializeShift(r),
      cashIn: oreToDkk(m.inOre),
      cashOut: oreToDkk(m.outOre),
      expectedCash: r.endTime ? null : oreToDkk(r.openingFloatOre + (cash.get(r.id) || 0) + m.inOre - m.outOre),
    };
  });
}

export async function openShift(merchantId, payload) {
  await assertMerchantRefsOwned(db, merchantId, {
    branchId: payload.branchId,
    staffUserId: payload.staffUserId,
    deviceId: payload.deviceId,
  });

  const openingFloatOre = dkkToOre(payload.openingFloat ?? 0);

  return db.transaction(async (tx) => {
    if (payload.deviceId) {
      // One open cash drawer per register, otherwise cash reconciliation is ambiguous.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('shift:' || ${payload.deviceId}))`);
      const [openOnDevice] = await tx
        .select({ id: shifts.id })
        .from(shifts)
        .where(and(eq(shifts.merchantId, merchantId), eq(shifts.deviceId, payload.deviceId), isNull(shifts.endTime)))
        .limit(1);
      if (openOnDevice) {
        throw new ApiError(409, "This POS register already has an open shift. Close it before opening a new one.");
      }
    }

    const [created] = await tx
      .insert(shifts)
      .values({
        merchantId,
        branchId: payload.branchId ?? null,
        staffUserId: payload.staffUserId ?? null,
        deviceId: payload.deviceId ?? null,
        openingFloatOre,
      })
      .returning();

    await appendJournalEvent(tx, {
      merchantId,
      branchId: created.branchId,
      deviceId: created.deviceId,
      staffUserId: created.staffUserId,
      eventType: "SHIFT_OPEN",
      data: { shiftId: created.id, openingFloat: oreToDkk(openingFloatOre) },
    });

    return serializeShift(created);
  });
}

export async function closeShift(merchantId, shiftId, { closingCashCounted, deviceId = null, staffUserId = null }) {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(shifts)
      .where(and(eq(shifts.id, shiftId), eq(shifts.merchantId, merchantId)))
      .for("update")
      .limit(1);

    if (!existing) throw new ApiError(404, "Shift not found.");
    if (existing.endTime) throw new ApiError(409, "Shift is already closed.");
    // A paired POS device may only close shifts opened on its own register.
    if (deviceId && existing.deviceId !== deviceId) {
      throw new ApiError(403, "This shift belongs to another register.");
    }

    // From a till the signed-in cashier needs the right to close. From the portal the owner or a team
    // member closes it themselves, also when the cashier who opened it has left or lost that right.
    if (staffUserId) await assertStaffRolePermission(tx, merchantId, staffUserId, "shiftClose");

    const cash = await cashByShift(tx, merchantId, [shiftId]);
    const moves = (await cashMovementTotalsByShift(tx, merchantId, [shiftId])).get(shiftId) || NO_MOVEMENTS;
    const expectedCashOre = existing.openingFloatOre + (cash.get(shiftId) || 0) + moves.inOre - moves.outOre;
    const closingCashCountedOre = dkkToOre(closingCashCounted);
    const cashDifferenceOre = closingCashCountedOre - expectedCashOre;

    const [closed] = await tx
      .update(shifts)
      .set({
        endTime: new Date(),
        closingCashCountedOre,
        cashDifferenceOre,
      })
      .where(and(eq(shifts.id, shiftId), isNull(shifts.endTime)))
      .returning();

    if (!closed) throw new ApiError(409, "Shift is already closed.");

    if (cashDifferenceOre !== 0) {
      await createNotification(tx, {
        merchantId,
        type: "shift_difference",
        severity: Math.abs(cashDifferenceOre) >= 10000 ? "critical" : "warning",
        title: `Cash difference of ${oreToDkk(cashDifferenceOre)} DKK at shift close`,
        body: `Expected ${oreToDkk(expectedCashOre)} DKK, counted ${oreToDkk(closingCashCountedOre)} DKK.`,
        link: "/dashboard/operations",
        data: { shiftId: closed.id, difference: oreToDkk(cashDifferenceOre), expected: oreToDkk(expectedCashOre), counted: oreToDkk(closingCashCountedOre) },
        dedupeKey: `shift_difference:${closed.id}`,
      });
    }

    await appendJournalEvent(tx, {
      merchantId,
      branchId: closed.branchId,
      deviceId: closed.deviceId,
      staffUserId: staffUserId ?? null,
      eventType: "SHIFT_CLOSE",
      data: {
        shiftId: closed.id,
        openedByStaffUserId: closed.staffUserId,
        expectedCash: oreToDkk(expectedCashOre),
        cashIn: oreToDkk(moves.inOre),
        cashOut: oreToDkk(moves.outOre),
        closingCashCounted,
        cashDifference: oreToDkk(cashDifferenceOre),
      },
    });

    return { ...serializeShift(closed), expectedCash: oreToDkk(expectedCashOre), cashIn: oreToDkk(moves.inOre), cashOut: oreToDkk(moves.outOre) };
  });
}
