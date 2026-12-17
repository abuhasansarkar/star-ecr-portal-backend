import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { deviceLogs, posDeviceTokens } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";

/**
 * Diagnostic logs sent by tills (app errors, warnings, sync problems), so support can see what happened
 * on a register without visiting the shop. Not fiscal: signed register events go to /skat/journal-events.
 */

export const DEVICE_LOG_RETENTION_DAYS = 30;
/** Per register and 24 hours, so a till stuck in an error loop cannot fill the database. */
export const DEVICE_LOG_DAILY_LIMIT = 20_000;

/** Stores a batch from the calling till. Entries with a clientLogId already received are skipped. */
export async function storeDeviceLogs(merchantId, device, entries) {
  const {
    rows: [{ recent }],
  } = await db.execute(sql`SELECT COUNT(*)::int AS recent FROM device_logs
    WHERE register_id = ${device.registerId} AND received_at > NOW() - INTERVAL '24 hours'`);
  if (Number(recent) + entries.length > DEVICE_LOG_DAILY_LIMIT) {
    throw new ApiError(429, `This register has sent more than ${DEVICE_LOG_DAILY_LIMIT} log lines in 24 hours. Send only warnings and errors, or try again later.`);
  }
  const inserted = await db
    .insert(deviceLogs)
    .values(
      entries.map((e) => ({
        merchantId,
        registerId: device.registerId,
        deviceTokenId: device.tokenId,
        clientLogId: e.clientLogId ?? null,
        level: e.level,
        tag: e.tag ?? null,
        message: e.message,
        context: e.context ?? null,
        appVersion: e.appVersion ?? null,
        loggedAt: new Date(e.loggedAt),
      }))
    )
    // The partial unique index (register_id, client_log_id) makes a resent batch harmless.
    .onConflictDoNothing()
    .returning({ id: deviceLogs.id });
  return { received: entries.length, stored: inserted.length, duplicates: entries.length - inserted.length };
}

/** Portal: logs of the register behind a paired device (`deviceId` as listed by GET /devices), newest first. */
export async function listDeviceLogs(merchantId, deviceId, { level, from, to, search, page = 1, limit = 50 } = {}) {
  const [token] = await db
    .select({ registerId: posDeviceTokens.registerId })
    .from(posDeviceTokens)
    .where(and(eq(posDeviceTokens.id, deviceId), eq(posDeviceTokens.merchantId, merchantId)))
    .limit(1);
  if (!token) throw new ApiError(404, "Device not found.");

  const conditions = [eq(deviceLogs.merchantId, merchantId), eq(deviceLogs.registerId, token.registerId)];
  if (level) conditions.push(eq(deviceLogs.level, level));
  if (from) conditions.push(gte(deviceLogs.loggedAt, new Date(from)));
  if (to) conditions.push(lte(deviceLogs.loggedAt, new Date(to)));
  if (search) {
    const pattern = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    conditions.push(sql`(${deviceLogs.message} ILIKE ${pattern} OR ${deviceLogs.tag} ILIKE ${pattern})`);
  }
  const where = and(...conditions);
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: deviceLogs.id,
        clientLogId: deviceLogs.clientLogId,
        level: deviceLogs.level,
        tag: deviceLogs.tag,
        message: deviceLogs.message,
        context: deviceLogs.context,
        appVersion: deviceLogs.appVersion,
        loggedAt: deviceLogs.loggedAt,
        receivedAt: deviceLogs.receivedAt,
      })
      .from(deviceLogs)
      .where(where)
      .orderBy(desc(deviceLogs.loggedAt), desc(deviceLogs.receivedAt))
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ total: sql`COUNT(*)::int` }).from(deviceLogs).where(where),
  ]);
  return { items: rows, registerId: token.registerId, page, limit, total: Number(total) };
}

/** Background job: logs are kept DEVICE_LOG_RETENTION_DAYS days. */
export async function purgeOldDeviceLogs() {
  const result = await db.execute(
    sql`DELETE FROM device_logs WHERE received_at < NOW() - make_interval(days => ${DEVICE_LOG_RETENTION_DAYS})`
  );
  return { deleted: result.rowCount ?? 0 };
}
