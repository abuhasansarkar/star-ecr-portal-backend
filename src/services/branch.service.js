import crypto from "crypto";
import { db } from "../config/db.js";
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
} from "../db/schema.js";
import { eq, ne, and, desc, asc, isNull, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { env } from "../config/env.js";
import { dkkToOre, oreToDkk } from "../utils/pricing.js";
import { assertMerchantRefsOwned } from "../utils/ownership.js";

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

  await db
    .insert(branches)
    .values({
      merchantId,
      name: merchant?.companyName ? `${merchant.companyName} - Main` : "Main Branch",
      addressStreet: addressStreet || null,
      addressPostal: merchant?.postCode || null,
      addressCity: merchant?.city || null,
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
  return created;
}

export async function updateBranch(merchantId, branchId, patch) {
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
  return updated;
}

export async function deleteBranch(merchantId, branchId) {
  const [deleted] = await db
    .delete(branches)
    .where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId)))
    .returning({ id: branches.id });

  if (!deleted) throw new ApiError(404, "Branch not found.");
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
        permissionsBlob: JSON.stringify({ sale: true, refund: true, discount: true, shiftClose: true }),
      },
      {
        merchantId,
        name: "cashier",
        permissionsBlob: JSON.stringify({ sale: true, refund: false, discount: false, shiftClose: true }),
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
  return updated;
}

function sanitizeStaff(row) {
  const { passwordHash, ...safe } = row;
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
      passwordHash: hashStaffPassword(payload.password),
      active: payload.active ?? true,
    })
    .returning();

  return sanitizeStaff(created);
}

export async function updateStaffAccount(merchantId, staffId, patch) {
  await assertMerchantRefsOwned(db, merchantId, {
    branchId: patch.branchId,
    roleId: patch.roleId,
  });

  const updates = { updatedAt: new Date() };
  if (patch.branchId !== undefined) updates.branchId = patch.branchId;
  if (patch.roleId !== undefined) updates.roleId = patch.roleId;
  if (patch.username !== undefined) updates.username = patch.username.trim().toLowerCase();
  if (patch.password !== undefined) updates.passwordHash = hashStaffPassword(patch.password);
  if (patch.active !== undefined) updates.active = patch.active;

  const [updated] = await db
    .update(posStaffAccounts)
    .set(updates)
    .where(and(eq(posStaffAccounts.id, staffId), eq(posStaffAccounts.merchantId, merchantId)))
    .returning();

  if (!updated) throw new ApiError(404, "Staff account not found.");
  return sanitizeStaff(updated);
}

const STAFF_MAX_FAILED_ATTEMPTS = 5;
const STAFF_LOCKOUT_MS = 15 * 60 * 1000;
const staffFailedLogins = new Map();

function getStaffLockoutKey(merchantId, username) {
  return `${merchantId}:${username}`;
}

function assertStaffNotLockedOut(merchantId, username) {
  const key = getStaffLockoutKey(merchantId, username);
  const state = staffFailedLogins.get(key);
  if (!state) return;
  if (state.lockedUntil && Date.now() < state.lockedUntil) {
    throw new ApiError(429, "Too many failed POS staff login attempts. Please try again in 15 minutes.");
  }
  if (state.lockedUntil && Date.now() >= state.lockedUntil) {
    staffFailedLogins.delete(key);
  }
}

function recordFailedStaffLogin(merchantId, username) {
  const key = getStaffLockoutKey(merchantId, username);
  const current = staffFailedLogins.get(key) || { count: 0, lockedUntil: 0 };
  const nextCount = current.count + 1;
  staffFailedLogins.set(key, {
    count: nextCount,
    lockedUntil: nextCount >= STAFF_MAX_FAILED_ATTEMPTS ? Date.now() + STAFF_LOCKOUT_MS : 0,
  });
}

function clearFailedStaffLogin(merchantId, username) {
  staffFailedLogins.delete(getStaffLockoutKey(merchantId, username));
}

/**
 * Enforces a POS role permission flag when an explicit staffUserId is attached to an operation.
 */
export async function assertStaffRolePermission(executor, merchantId, staffUserId, permissionKey) {
  if (!staffUserId) return;

  const [row] = await executor
    .select({
      active: posStaffAccounts.active,
      permissionsBlob: posRoles.permissionsBlob,
    })
    .from(posStaffAccounts)
    .leftJoin(posRoles, eq(posStaffAccounts.roleId, posRoles.id))
    .where(and(eq(posStaffAccounts.id, staffUserId), eq(posStaffAccounts.merchantId, merchantId)))
    .limit(1);

  if (!row || !row.active) {
    throw new ApiError(403, "POS staff account is inactive or unavailable.");
  }
  if (!row.permissionsBlob) return;

  let perms = {};
  try {
    perms = JSON.parse(row.permissionsBlob);
  } catch {
    return;
  }

  if (perms[permissionKey] === false) {
    throw new ApiError(403, `POS staff role lacks '${permissionKey}' permission.`);
  }
}

export async function loginStaffSession(merchantId, { username, password, deviceId = null }) {
  const cleanUser = username.trim().toLowerCase();
  assertStaffNotLockedOut(merchantId, cleanUser);

  const [staff] = await db
    .select()
    .from(posStaffAccounts)
    .where(and(eq(posStaffAccounts.merchantId, merchantId), eq(posStaffAccounts.username, cleanUser)))
    .limit(1);

  if (!staff || !staff.active || !verifyStaffPassword(password, staff.passwordHash)) {
    recordFailedStaffLogin(merchantId, cleanUser);
    throw new ApiError(401, "Invalid POS staff credentials or inactive account.");
  }

  clearFailedStaffLogin(merchantId, cleanUser);

  if (deviceId) {
    const [dev] = await db
      .select({ id: posRegisters.id })
      .from(posRegisters)
      .where(and(eq(posRegisters.id, deviceId), eq(posRegisters.merchantId, merchantId)))
      .limit(1);
    if (!dev) throw new ApiError(404, "Selected POS register does not exist for this merchant.");
  }

  const [sessionRow] = await db
    .insert(posStaffSessions)
    .values({
      merchantId,
      staffUserId: staff.id,
      deviceId,
    })
    .returning();

  await db.insert(electronicJournalEvents).values({
    merchantId,
    branchId: staff.branchId,
    deviceId,
    staffUserId: staff.id,
    staffSessionId: sessionRow.id,
    eventType: "STAFF_LOGIN",
    data: JSON.stringify({ username: staff.username }),
  });

  return { session: sessionRow, staff: sanitizeStaff(staff) };
}

export async function logoutStaffSession(merchantId, sessionId) {
  const [updated] = await db
    .update(posStaffSessions)
    .set({ logoutTime: new Date() })
    .where(
      and(
        eq(posStaffSessions.id, sessionId),
        eq(posStaffSessions.merchantId, merchantId),
        isNull(posStaffSessions.logoutTime)
      )
    )
    .returning();

  if (!updated) throw new ApiError(404, "Active staff session not found.");

  await db.insert(electronicJournalEvents).values({
    merchantId,
    deviceId: updated.deviceId,
    staffUserId: updated.staffUserId,
    staffSessionId: updated.id,
    eventType: "STAFF_LOGOUT",
    data: JSON.stringify({ sessionId: updated.id }),
  });

  return updated;
}

export async function listStaffSessions(merchantId, { activeOnly = false } = {}) {
  const whereClause = activeOnly
    ? and(eq(posStaffSessions.merchantId, merchantId), isNull(posStaffSessions.logoutTime))
    : eq(posStaffSessions.merchantId, merchantId);

  return db
    .select({
      id: posStaffSessions.id,
      merchantId: posStaffSessions.merchantId,
      staffUserId: posStaffSessions.staffUserId,
      deviceId: posStaffSessions.deviceId,
      loginTime: posStaffSessions.loginTime,
      logoutTime: posStaffSessions.logoutTime,
      username: posStaffAccounts.username,
      fullName: posStaffAccounts.fullName,
    })
    .from(posStaffSessions)
    .leftJoin(posStaffAccounts, eq(posStaffSessions.staffUserId, posStaffAccounts.id))
    .where(whereClause)
    .orderBy(desc(posStaffSessions.loginTime))
    .limit(100);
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
      { merchantId, code: "CRYPTO", description: "Crypto Wallet", isDigital: true, isActive: true },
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
  return created;
}

export async function updatePaymentMethod(merchantId, methodId, patch) {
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

export async function listShifts(merchantId) {
  const rows = await db
    .select()
    .from(shifts)
    .where(eq(shifts.merchantId, merchantId))
    .orderBy(desc(shifts.startTime))
    .limit(50);
  return rows.map(serializeShift);
}

export async function openShift(merchantId, payload) {
  await assertMerchantRefsOwned(db, merchantId, {
    branchId: payload.branchId,
    staffUserId: payload.staffUserId,
    deviceId: payload.deviceId,
  });

  const openingFloatOre = dkkToOre(payload.openingFloat ?? 0);
  const [created] = await db
    .insert(shifts)
    .values({
      merchantId,
      branchId: payload.branchId ?? null,
      staffUserId: payload.staffUserId ?? null,
      deviceId: payload.deviceId ?? null,
      openingFloatOre,
    })
    .returning();

  await db.insert(electronicJournalEvents).values({
    merchantId,
    branchId: created.branchId,
    deviceId: created.deviceId,
    staffUserId: created.staffUserId,
    eventType: "SHIFT_OPEN",
    data: JSON.stringify({ shiftId: created.id, openingFloat: oreToDkk(openingFloatOre) }),
  });

  return serializeShift(created);
}

export async function closeShift(merchantId, shiftId, { closingCashCounted }) {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(shifts)
      .where(and(eq(shifts.id, shiftId), eq(shifts.merchantId, merchantId)))
      .for("update")
      .limit(1);

    if (!existing) throw new ApiError(404, "Shift not found.");
    if (existing.endTime) throw new ApiError(409, "Shift is already closed.");

    await assertStaffRolePermission(tx, merchantId, existing.staffUserId, "shiftClose");

    const cashRow = await tx
      .select({
        cashNetOre: sql`COALESCE(SUM(${transactionPayments.amountOre}), 0)::int`,
      })
      .from(transactionPayments)
      .innerJoin(posTransactions, eq(transactionPayments.transactionId, posTransactions.id))
      .innerJoin(paymentMethods, eq(transactionPayments.paymentMethodId, paymentMethods.id))
      .where(
        and(
          eq(posTransactions.merchantId, merchantId),
          eq(posTransactions.shiftId, shiftId),
          eq(posTransactions.isTraining, false),
          ne(posTransactions.status, "voided"),
          eq(paymentMethods.isDigital, false)
        )
      );

    const expectedCashOre = existing.openingFloatOre + (cashRow[0]?.cashNetOre || 0);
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

    await tx.insert(electronicJournalEvents).values({
      merchantId,
      branchId: closed.branchId,
      deviceId: closed.deviceId,
      staffUserId: closed.staffUserId,
      eventType: "SHIFT_CLOSE",
      data: JSON.stringify({
        shiftId: closed.id,
        expectedCash: oreToDkk(expectedCashOre),
        closingCashCounted,
        cashDifference: oreToDkk(cashDifferenceOre),
      }),
    });

    return serializeShift(closed);
  });
}
