import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { cashMovements, shifts } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { appendJournalEvent } from "../utils/journal.js";
import { assertMerchantRefsOwned } from "../utils/ownership.js";
import { dkkToOre, oreToDkk } from "../utils/pricing.js";
import { assertStaffRolePermission, cashMovementTotalsByShift, expectedCashOre } from "./branch.service.js";
import { lockMerchantReceipts } from "./transaction.service.js";

/**
 * Cash in / cash out: money put into or taken out of a drawer outside a sale (float top-up, bank drop,
 * small purchase paid from the till). Recorded against an open shift, so the shift's expected cash,
 * the next X/Z-report and the electronic journal (CASH_IN / CASH_OUT) all include it.
 */

const JOURNAL_TYPE = { cash_in: "CASH_IN", cash_out: "CASH_OUT" };

function serializeMovement(row) {
  return {
    id: row.id,
    movementNumber: row.movementNumber,
    shiftId: row.shiftId,
    branchId: row.branchId,
    deviceId: row.deviceId,
    staffUserId: row.staffUserId,
    type: row.type,
    amount: oreToDkk(row.amountOre),
    reason: row.reason,
    clientMovementId: row.clientMovementId,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

async function loadShift(executor, merchantId, shiftId, deviceId, { lock = false } = {}) {
  const query = executor
    .select()
    .from(shifts)
    .where(and(eq(shifts.id, shiftId), eq(shifts.merchantId, merchantId)));
  const [shift] = await (lock ? query.for("update").limit(1) : query.limit(1));
  if (!shift) throw new ApiError(404, "Shift not found.");
  // A till only works with the drawer of its own register.
  if (deviceId && shift.deviceId !== deviceId) throw new ApiError(403, "This shift belongs to another register.");
  return shift;
}

/**
 * Records one cash in or cash out. `deviceId` is the calling till's register (null from the portal).
 * From a till the signed-in cashier needs the cashInOut right. With a `clientMovementId` a resend
 * returns the movement already recorded instead of booking it twice.
 */
export async function createCashMovement(merchantId, shiftId, input) {
  const { type, amount, reason, clientMovementId = null, occurredAt = null, deviceId = null, actorUserId = null } = input;
  const staffUserId = input.staffUserId ?? null;
  // A staff session only comes from a till (the device middleware resolves it); the portal cannot claim one.
  const staffSessionId = deviceId ? input.staffSessionId ?? null : null;
  const amountOre = dkkToOre(amount);
  if (!(amountOre > 0)) throw new ApiError(400, "The amount must be more than 0.");

  return db.transaction(async (tx) => {
    // Same lock as receipts and Z-reports: movement numbers have no gaps and a Z-report sees every
    // movement numbered below its watermark.
    await lockMerchantReceipts(tx, merchantId);

    if (clientMovementId) {
      const [existing] = await tx
        .select()
        .from(cashMovements)
        .where(and(eq(cashMovements.merchantId, merchantId), eq(cashMovements.clientMovementId, clientMovementId)))
        .limit(1);
      if (existing) {
        const same = existing.shiftId === shiftId && existing.type === type && existing.amountOre === amountOre && (!deviceId || existing.deviceId === deviceId);
        if (!same) throw new ApiError(409, "This clientMovementId was already used for a different cash movement.");
        return { movement: serializeMovement(existing), replay: true };
      }
    }

    const shift = await loadShift(tx, merchantId, shiftId, deviceId, { lock: true });
    if (shift.endTime) throw new ApiError(409, "This shift is closed. Open a new shift before putting cash in or taking it out.");
    if (!deviceId && staffUserId) await assertMerchantRefsOwned(tx, merchantId, { staffUserId });
    if (staffUserId) await assertStaffRolePermission(tx, merchantId, staffUserId, "cashInOut");

    const {
      rows: [{ next }],
    } = await tx.execute(sql`SELECT COALESCE(MAX(movement_number), 0)::int + 1 AS next FROM cash_movements WHERE merchant_id = ${merchantId}`);

    const [created] = await tx
      .insert(cashMovements)
      .values({
        merchantId,
        movementNumber: Number(next),
        shiftId,
        branchId: shift.branchId,
        deviceId: shift.deviceId,
        staffUserId,
        staffSessionId,
        actorUserId: deviceId ? null : actorUserId,
        type,
        amountOre,
        reason,
        clientMovementId,
        occurredAt: occurredAt ? new Date(occurredAt) : null,
      })
      .returning();

    await appendJournalEvent(tx, {
      merchantId,
      branchId: shift.branchId,
      deviceId: shift.deviceId,
      staffUserId,
      staffSessionId,
      eventType: JOURNAL_TYPE[type],
      data: {
        movementId: created.id,
        movementNumber: created.movementNumber,
        shiftId,
        amount: oreToDkk(amountOre),
        reason,
        clientMovementId,
        occurredAt: created.occurredAt ? created.occurredAt.toISOString() : null,
        recordedByUserId: deviceId ? null : actorUserId,
      },
    });

    return { movement: serializeMovement(created), replay: false, expectedCash: oreToDkk(await expectedCashOre(tx, merchantId, shift)) };
  });
}

/** Movements of one shift, oldest first, with totals and (while open) the cash expected in the drawer. */
export async function listCashMovements(merchantId, shiftId, { deviceId = null } = {}) {
  const shift = await loadShift(db, merchantId, shiftId, deviceId);
  const rows = await db
    .select()
    .from(cashMovements)
    .where(and(eq(cashMovements.merchantId, merchantId), eq(cashMovements.shiftId, shiftId)))
    .orderBy(asc(cashMovements.movementNumber));
  const totals = (await cashMovementTotalsByShift(db, merchantId, [shiftId])).get(shiftId) || { inOre: 0, outOre: 0 };
  return {
    shiftId,
    open: !shift.endTime,
    openingFloat: oreToDkk(shift.openingFloatOre),
    cashIn: oreToDkk(totals.inOre),
    cashOut: oreToDkk(totals.outOre),
    expectedCash: shift.endTime ? null : oreToDkk(await expectedCashOre(db, merchantId, shift)),
    items: rows.map(serializeMovement),
  };
}
