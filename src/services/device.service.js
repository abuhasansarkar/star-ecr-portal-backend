import crypto from "crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { assertWithinPlanLimit } from "./billing.service.js";
import { env } from "../config/env.js";
import { branches, posDeviceTokens, posPairingCodes, posRegisters, user } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { recordConfigAudit } from "../utils/audit.js";

export const DEVICE_TOKEN_PREFIX = "spd_";
// A code is typed on the register by whoever installs it, often later the same day: valid 24 hours,
// single use, and /pair is rate-limited (app.js), so guessing 31^8 codes stays out of reach.
export const PAIRING_CODE_TTL_MINUTES = 24 * 60;
// No 0/O, 1/I/L: codes are read off a screen and typed on a POS keypad.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

function hmac(value) {
  return crypto.createHmac("sha256", env.BETTER_AUTH_SECRET).update(value).digest("hex");
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Normalises user input like "abcd 2345" or "ABCD-2345" to "ABCD2345". */
export function normalizePairingCode(code) {
  return String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function generatePairingCode() {
  let out = "";
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  return out;
}

/** Portal: create a one-time pairing code for a new or replacement POS device. */
export async function createPairingCode(merchantId, { name, branchId = null }, actorUserId = merchantId) {
  await assertWithinPlanLimit(merchantId, "registers");
  if (branchId) {
    const [branch] = await db
      .select({ id: branches.id })
      .from(branches)
      .where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId)))
      .limit(1);
    if (!branch) throw new ApiError(404, "Selected branch does not exist for this merchant.");
  }
  const code = generatePairingCode();
  const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MINUTES * 60 * 1000);
  const [row] = await db
    .insert(posPairingCodes)
    .values({ merchantId, branchId, registerName: name, codeHash: hmac(code), expiresAt, createdByUserId: actorUserId })
    .returning({ id: posPairingCodes.id });
  await recordConfigAudit(db, {
    merchantId,
    actorUserId,
    entityType: "pos_pairing_code",
    entityId: row.id,
    action: "create",
    newValues: { id: row.id, name, branchId, expiresAt },
  });
  return {
    id: row.id,
    code: `${code.slice(0, 4)}-${code.slice(4)}`,
    expiresAt,
    expiresInMinutes: PAIRING_CODE_TTL_MINUTES,
    name,
    branchId,
  };
}

/**
 * Portal: codes that can still be used (not consumed, not expired). Only hashes are stored, so the
 * code itself cannot be shown again; the list is for knowing what is open and cancelling it.
 */
export async function listPendingPairingCodes(merchantId) {
  const rows = await db
    .select({
      id: posPairingCodes.id,
      name: posPairingCodes.registerName,
      branchId: posPairingCodes.branchId,
      branchName: branches.name,
      expiresAt: posPairingCodes.expiresAt,
      createdAt: posPairingCodes.createdAt,
    })
    .from(posPairingCodes)
    .leftJoin(branches, eq(branches.id, posPairingCodes.branchId))
    .where(
      and(
        eq(posPairingCodes.merchantId, merchantId),
        isNull(posPairingCodes.consumedAt),
        gt(posPairingCodes.expiresAt, new Date())
      )
    )
    .orderBy(desc(posPairingCodes.createdAt));
  return rows;
}

/** Portal: cancel an unused pairing code (it expires now). */
export async function cancelPairingCode(merchantId, codeId, actorUserId = merchantId) {
  const now = new Date();
  const [row] = await db
    .update(posPairingCodes)
    .set({ expiresAt: now })
    .where(
      and(
        eq(posPairingCodes.id, codeId),
        eq(posPairingCodes.merchantId, merchantId),
        isNull(posPairingCodes.consumedAt),
        gt(posPairingCodes.expiresAt, now)
      )
    )
    .returning({ id: posPairingCodes.id, name: posPairingCodes.registerName });
  if (!row) throw new ApiError(404, "Pairing code not found, already used or expired.");
  await recordConfigAudit(db, {
    merchantId,
    actorUserId,
    entityType: "pos_pairing_code",
    entityId: row.id,
    action: "cancel",
    newValues: { id: row.id, name: row.name, cancelledAt: now },
  });
  return { id: row.id, cancelled: true };
}

/**
 * Gives the register its permanent receipt prefix (ECR1, ECR2, ... per merchant). It is part of every
 * receipt number the till signs, so it is set once and kept when the register is paired again.
 */
async function ensureRegisterPrefix(tx, register) {
  if (register.registerPrefix) return register.registerPrefix;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('register_prefix:' || ${register.merchantId}))`);
  const [{ last }] = await tx
    .select({ last: sql`COALESCE(MAX(SUBSTRING(${posRegisters.registerPrefix} FROM '^ECR([0-9]{1,9})$')::int), 0)::int` })
    .from(posRegisters)
    .where(eq(posRegisters.merchantId, register.merchantId));
  const registerPrefix = `ECR${last + 1}`;
  await tx.update(posRegisters).set({ registerPrefix }).where(eq(posRegisters.id, register.id));
  return registerPrefix;
}

/**
 * Device: exchange a pairing code for a long-lived device token. The register is created (or
 * re-used for the same terminal id) and any earlier token for that register is revoked.
 */
export async function pairDevice({ code, terminalId, serialNumber = null, model = null }, ipAddress = null) {
  const normalized = normalizePairingCode(code);
  if (normalized.length !== 8) throw new ApiError(400, "Enter the 8-character pairing code shown in the portal.");

  // Several codes can be open at once, so the plan is checked again when one adds a new register.
  const [open] = await db
    .select({ merchantId: posPairingCodes.merchantId, registerId: posRegisters.id })
    .from(posPairingCodes)
    .leftJoin(posRegisters, and(eq(posRegisters.merchantId, posPairingCodes.merchantId), eq(posRegisters.terminalId, terminalId)))
    .where(and(eq(posPairingCodes.codeHash, hmac(normalized)), isNull(posPairingCodes.consumedAt), gt(posPairingCodes.expiresAt, new Date())))
    .limit(1);
  if (open && !open.registerId) await assertWithinPlanLimit(open.merchantId, "registers");

  return db.transaction(async (tx) => {
    // Consume atomically so two devices racing with the same code cannot both pair.
    const [pairing] = await tx
      .update(posPairingCodes)
      .set({ consumedAt: new Date() })
      .where(
        and(
          eq(posPairingCodes.codeHash, hmac(normalized)),
          isNull(posPairingCodes.consumedAt),
          gt(posPairingCodes.expiresAt, new Date())
        )
      )
      .returning();
    if (!pairing) throw new ApiError(400, "This pairing code is invalid, expired or already used. Create a new one in the portal.");

    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('platform:' || ${pairing.merchantId}::text))`);
    const restricted = await tx.execute(sql`SELECT 1 FROM merchant_account_status WHERE merchant_id=${pairing.merchantId} AND status <> 'active'`);
    if (restricted.rows.length) throw new ApiError(403, "This merchant is suspended.");
    const now = new Date();
    const [register] = await tx
      .insert(posRegisters)
      .values({
        merchantId: pairing.merchantId,
        branchId: pairing.branchId,
        name: pairing.registerName,
        terminalId,
        serialNumber,
        model,
        saftVersion: env.SAFT_VERSION,
        status: "online",
        lastHeartbeatAt: now,
      })
      .onConflictDoUpdate({
        target: [posRegisters.merchantId, posRegisters.terminalId],
        set: {
          name: pairing.registerName,
          branchId: pairing.branchId,
          serialNumber,
          model,
          status: "online",
          lastHeartbeatAt: now,
          updatedAt: now,
        },
      })
      .returning();

    const registerPrefix = await ensureRegisterPrefix(tx, register);

    await tx
      .update(posDeviceTokens)
      .set({ revokedAt: now, revokedByUserId: pairing.createdByUserId })
      .where(and(eq(posDeviceTokens.registerId, register.id), isNull(posDeviceTokens.revokedAt)));

    const token = `${DEVICE_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
    const [tokenRow] = await tx
      .insert(posDeviceTokens)
      .values({
        merchantId: pairing.merchantId,
        registerId: register.id,
        tokenHash: sha256(token),
        tokenPrefix: token.slice(0, 12),
        lastUsedAt: now,
        lastUsedIp: ipAddress,
        createdByUserId: pairing.createdByUserId,
      })
      .returning({ id: posDeviceTokens.id });

    await recordConfigAudit(tx, {
      merchantId: pairing.merchantId,
      actorUserId: pairing.createdByUserId ?? pairing.merchantId,
      entityType: "pos_device",
      entityId: tokenRow.id,
      action: "pair",
      newValues: { registerId: register.id, terminalId, name: register.name },
    });

    const [merchant] = await tx
      .select({ companyName: user.companyName, cvr: user.cvr })
      .from(user)
      .where(eq(user.id, pairing.merchantId))
      .limit(1);

    return {
      token,
      deviceId: tokenRow.id,
      register: {
        id: register.id,
        name: register.name,
        terminalId: register.terminalId,
        branchId: register.branchId,
        registerPrefix,
      },
      merchant: { id: pairing.merchantId, companyName: merchant?.companyName ?? null, cvr: merchant?.cvr ?? null },
    };
  });
}

/** Resolves a bearer token to its merchant and register, or null when unknown/revoked. */
export async function authenticateDeviceToken(token, ipAddress = null) {
  if (!token?.startsWith(DEVICE_TOKEN_PREFIX) || token.length > 128) return null;
  const [row] = await db
    .select({
      tokenId: posDeviceTokens.id,
      registerId: posDeviceTokens.registerId,
      lastUsedAt: posDeviceTokens.lastUsedAt,
      terminalId: posRegisters.terminalId,
      registerName: posRegisters.name,
      branchId: posRegisters.branchId,
      registerPrefix: posRegisters.registerPrefix,
      merchant: user,
    })
    .from(posDeviceTokens)
    .innerJoin(posRegisters, eq(posRegisters.id, posDeviceTokens.registerId))
    .innerJoin(user, eq(user.id, posDeviceTokens.merchantId))
    .where(and(eq(posDeviceTokens.tokenHash, sha256(token)), isNull(posDeviceTokens.revokedAt)))
    .limit(1);
  if (!row) return null;

  if (!row.lastUsedAt || Date.now() - new Date(row.lastUsedAt).getTime() > LAST_USED_WRITE_INTERVAL_MS) {
    await db
      .update(posDeviceTokens)
      .set({ lastUsedAt: new Date(), lastUsedIp: ipAddress })
      .where(eq(posDeviceTokens.id, row.tokenId));
  }

  return {
    merchant: row.merchant,
    device: {
      tokenId: row.tokenId,
      registerId: row.registerId,
      terminalId: row.terminalId,
      registerName: row.registerName,
      branchId: row.branchId,
      registerPrefix: row.registerPrefix,
    },
  };
}

/** Portal: paired devices, newest first (revoked ones are kept for the audit trail). */
export async function listDevices(merchantId) {
  const rows = await db
    .select({
      id: posDeviceTokens.id,
      registerId: posDeviceTokens.registerId,
      tokenPrefix: posDeviceTokens.tokenPrefix,
      lastUsedAt: posDeviceTokens.lastUsedAt,
      lastUsedIp: posDeviceTokens.lastUsedIp,
      revokedAt: posDeviceTokens.revokedAt,
      createdAt: posDeviceTokens.createdAt,
      registerName: posRegisters.name,
      terminalId: posRegisters.terminalId,
      branchId: posRegisters.branchId,
      registerStatus: posRegisters.status,
    })
    .from(posDeviceTokens)
    .innerJoin(posRegisters, eq(posRegisters.id, posDeviceTokens.registerId))
    .where(eq(posDeviceTokens.merchantId, merchantId))
    .orderBy(sql`${posDeviceTokens.revokedAt} IS NOT NULL`, desc(posDeviceTokens.createdAt))
    .limit(200);
  return rows.map((r) => ({ ...r, active: !r.revokedAt }));
}

export async function revokeDevice(merchantId, tokenId, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: posDeviceTokens.id, revokedAt: posDeviceTokens.revokedAt, registerId: posDeviceTokens.registerId })
      .from(posDeviceTokens)
      .where(and(eq(posDeviceTokens.id, tokenId), eq(posDeviceTokens.merchantId, merchantId)))
      .limit(1);
    if (!row) throw new ApiError(404, "Device not found.");
    if (row.revokedAt) return { revoked: true, alreadyRevoked: true, id: row.id };
    await tx
      .update(posDeviceTokens)
      .set({ revokedAt: new Date(), revokedByUserId: actorUserId })
      .where(eq(posDeviceTokens.id, tokenId));
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "pos_device",
      entityId: tokenId,
      action: "revoke",
      newValues: { registerId: row.registerId },
    });
    return { revoked: true, id: row.id };
  });
}
