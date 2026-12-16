import { db } from "../config/db.js";
import { assertWithinPlanLimit } from "./billing.service.js";
import { posRegisters, products, branches, posTransactions, electronicJournalEvents } from "../db/schema.js";
import { eq, and, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { env } from "../config/env.js";
import { recordConfigAudit } from "../utils/audit.js";
import { hasFiscalHistory } from "./branch.service.js";

export async function getRegisterSyncStatus(merchantId) {
  const [registers, versionRow] = await Promise.all([
    db.select().from(posRegisters).where(eq(posRegisters.merchantId, merchantId)),
    db
      .select({ latestVersion: sql`COALESCE(MAX(${products.version}), 0)::int` })
      .from(products)
      .where(eq(products.merchantId, merchantId)),
  ]);

  const latestCatalogVersion = versionRow[0]?.latestVersion || 0;
  const totalRegisters = registers.length;
  const syncedRegisters = registers.filter(
    (r) => r.status === "online" && r.lastSyncedVersion >= latestCatalogVersion
  ).length;
  const queuedChanges = registers.reduce((acc, r) => acc + (r.pendingQueueCount || 0), 0);
  const syncRatePct =
    totalRegisters === 0 ? 100 : Math.round((syncedRegisters / totalRegisters) * 100);

  return {
    totalRegisters,
    syncedRegisters,
    syncRatePct,
    queuedChanges,
    latestCatalogVersion,
    registers,
  };
}

export async function recordRegisterHeartbeat(
  merchantId,
  {
    branchId = null,
    terminalId,
    name,
    serialNumber = null,
    model = null,
    appVersion = null,
    saftVersion = env.SAFT_VERSION,
    status = "online",
    lastSyncedVersion = 0,
    pendingQueueCount = 0,
  }
) {
  if (branchId) {
    const [branchRow] = await db
      .select({ id: branches.id })
      .from(branches)
      .where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId)))
      .limit(1);
    if (!branchRow) {
      throw new ApiError(404, "Selected branch does not exist for this merchant.");
    }
  }

  const now = new Date();
  const [existing] = await db
    .select({ id: posRegisters.id })
    .from(posRegisters)
    .where(and(eq(posRegisters.merchantId, merchantId), eq(posRegisters.terminalId, terminalId)))
    .limit(1);

  if (existing) {
    const [updated] = await db
      .update(posRegisters)
      .set({
        ...(branchId !== undefined && branchId !== null ? { branchId } : {}),
        ...(name ? { name } : {}),
        ...(serialNumber !== null ? { serialNumber } : {}),
        ...(model !== null ? { model } : {}),
        ...(appVersion ? { appVersion } : {}),
        saftVersion,
        status,
        lastSyncedVersion,
        pendingQueueCount,
        lastHeartbeatAt: now,
        updatedAt: now,
      })
      .where(eq(posRegisters.id, existing.id))
      .returning();
    return updated;
  }

  // A new terminal id adds a register to the plan's allowance.
  await assertWithinPlanLimit(merchantId, "registers");
  const [created] = await db
    .insert(posRegisters)
    .values({
      merchantId,
      branchId,
      terminalId,
      name: name || `Register ${terminalId}`,
      serialNumber,
      model,
      appVersion,
      saftVersion,
      status,
      lastSyncedVersion,
      pendingQueueCount,
      lastHeartbeatAt: now,
    })
    .returning();

  await recordConfigAudit(db, {
    merchantId,
    entityType: "pos_register",
    entityId: created.id,
    action: "create",
    newValues: created,
  });

  return created;
}

export async function updateRegister(merchantId, id, { name, branchId, status, model, serialNumber }) {
  if (branchId) {
    const [branchRow] = await db
      .select({ id: branches.id })
      .from(branches)
      .where(and(eq(branches.id, branchId), eq(branches.merchantId, merchantId)))
      .limit(1);
    if (!branchRow) {
      throw new ApiError(404, "Selected branch does not exist for this merchant.");
    }
  }

  const patch = { updatedAt: new Date() };
  if (name !== undefined) patch.name = name;
  if (branchId !== undefined) patch.branchId = branchId || null;
  if (status !== undefined) patch.status = status;
  if (model !== undefined) patch.model = model || null;
  if (serialNumber !== undefined) patch.serialNumber = serialNumber || null;

  const [updated] = await db
    .update(posRegisters)
    .set(patch)
    .where(and(eq(posRegisters.id, id), eq(posRegisters.merchantId, merchantId)))
    .returning();

  if (!updated) throw new ApiError(404, "POS register not found.");
  await recordConfigAudit(db, { merchantId, entityType: "pos_register", entityId: id, action: "update", newValues: updated });
  return updated;
}

export async function deleteRegister(merchantId, id) {
  if (await hasFiscalHistory(merchantId, posTransactions.deviceId, electronicJournalEvents.deviceId, id)) {
    throw new ApiError(
      409,
      "This POS register has sales or journal history and must be kept for compliance. Set its status to offline instead."
    );
  }
  const [deleted] = await db
    .delete(posRegisters)
    .where(and(eq(posRegisters.id, id), eq(posRegisters.merchantId, merchantId)))
    .returning({ id: posRegisters.id });

  if (!deleted) throw new ApiError(404, "POS register not found.");
  await recordConfigAudit(db, { merchantId, entityType: "pos_register", entityId: id, action: "delete" });
  return { deleted: true, id: deleted.id };
}
