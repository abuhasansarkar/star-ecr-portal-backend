import { and, asc, desc, eq, gte, ilike, lt, or, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { configAuditLogs, user } from "../db/schema.js";
import { toCsv } from "./analytics.service.js";
import { danishDayStart, parseStaffExpiry } from "../utils/staffSchedule.js";

export const AUDIT_CSV_MAX_ROWS = 10000;

/** "2026-12-08" → start of that day in Danish time; full ISO timestamps pass through. */
const fromBound = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? danishDayStart(v) : new Date(v));
/** "2026-12-08" → start of the next Danish day (exclusive end); full ISO timestamps pass through. */
const toBound = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? parseStaffExpiry(v) : new Date(v));
const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function conditionsFor(merchantId, { entityType, actorUserId, from, to, search }) {
  const conditions = [eq(configAuditLogs.merchantId, merchantId)];
  if (entityType) conditions.push(eq(configAuditLogs.entityType, entityType));
  if (actorUserId) conditions.push(eq(configAuditLogs.actorUserId, actorUserId));
  if (from) conditions.push(gte(configAuditLogs.changeDatetime, fromBound(from)));
  if (to) conditions.push(lt(configAuditLogs.changeDatetime, toBound(to)));
  if (search?.trim()) {
    const p = `%${escapeLike(search.trim())}%`;
    conditions.push(
      or(
        ilike(configAuditLogs.entityType, p),
        ilike(configAuditLogs.entityId, p),
        ilike(configAuditLogs.action, p),
        ilike(configAuditLogs.oldValues, p),
        ilike(configAuditLogs.newValues, p),
        ilike(user.name, p),
        ilike(user.email, p)
      )
    );
  }
  return and(...conditions);
}

const selection = {
  id: configAuditLogs.id,
  merchantId: configAuditLogs.merchantId,
  actorUserId: configAuditLogs.actorUserId,
  actorName: sql`COALESCE(NULLIF(${user.name}, ''), ${user.email})`,
  entityType: configAuditLogs.entityType,
  entityId: configAuditLogs.entityId,
  action: configAuditLogs.action,
  oldValues: configAuditLogs.oldValues,
  newValues: configAuditLogs.newValues,
  changeDatetime: configAuditLogs.changeDatetime,
};

/**
 * Every configuration change for one merchant, newest first, with the name of who made it.
 * Filters: entityType (area), actorUserId (who), from/to (YYYY-MM-DD in Danish time, or ISO),
 * search (case-insensitive across ids, action, values and the actor's name/email).
 */
export async function listConfigAuditLogs(merchantId, { page = 1, limit = 100, ...filters } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const safePage = Math.max(Number(page) || 1, 1);
  return db
    .select(selection)
    .from(configAuditLogs)
    .leftJoin(user, eq(user.id, configAuditLogs.actorUserId))
    .where(conditionsFor(merchantId, filters))
    .orderBy(desc(configAuditLogs.id))
    .limit(safeLimit)
    .offset((safePage - 1) * safeLimit);
}

/** Areas and people that appear in the merchant's log, for the filter dropdowns. */
export async function listAuditLogFacets(merchantId) {
  const [types, actors] = await Promise.all([
    db
      .selectDistinct({ entityType: configAuditLogs.entityType })
      .from(configAuditLogs)
      .where(eq(configAuditLogs.merchantId, merchantId))
      .orderBy(asc(configAuditLogs.entityType)),
    db
      .selectDistinct({ id: configAuditLogs.actorUserId, name: sql`COALESCE(NULLIF(${user.name}, ''), ${user.email})` })
      .from(configAuditLogs)
      .leftJoin(user, eq(user.id, configAuditLogs.actorUserId))
      .where(eq(configAuditLogs.merchantId, merchantId)),
  ]);
  return {
    entityTypes: types.map((t) => t.entityType),
    actors: actors.filter((a) => a.id).sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? ""), "da")),
  };
}

/** CSV (Danish Excel: semicolons, BOM) of every matching entry, newest first, capped at 10 000 rows. */
export async function configAuditLogsCsv(merchantId, filters = {}) {
  const rows = await db
    .select(selection)
    .from(configAuditLogs)
    .leftJoin(user, eq(user.id, configAuditLogs.actorUserId))
    .where(conditionsFor(merchantId, filters))
    .orderBy(desc(configAuditLogs.id))
    .limit(AUDIT_CSV_MAX_ROWS);
  return toCsv(
    ["Tidspunkt", "Bruger", "Bruger-id", "Område", "Handling", "Id", "Før", "Efter"],
    rows.map((r) => [
      new Date(r.changeDatetime).toISOString(),
      r.actorName ?? "System",
      r.actorUserId ?? "",
      r.entityType,
      r.action,
      r.entityId,
      r.oldValues ?? "",
      r.newValues ?? "",
    ])
  );
}
