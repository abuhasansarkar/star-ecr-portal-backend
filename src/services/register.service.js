import { db } from "../config/db.js";
import { posRegisters, products, branches } from "../db/schema.js";
import { eq, and, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { env } from "../config/env.js";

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

  const [created] = await db
    .insert(posRegisters)
    .values({
      merchantId,
      branchId,
      terminalId,
      name: name || `Register ${terminalId}`,
      serialNumber,
      model,
      saftVersion,
      status,
      lastSyncedVersion,
      pendingQueueCount,
      lastHeartbeatAt: now,
    })
    .returning();

  return created;
}
