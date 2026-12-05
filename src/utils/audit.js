import { configAuditLogs } from "../db/schema.js";

const SECRET_KEYS = new Set(["passwordHash", "password"]);

function scrub(value) {
  if (!value || typeof value !== "object") return value ?? null;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (!SECRET_KEYS.has(k)) out[k] = v;
  }
  return out;
}

/**
 * Writes a configuration change to config_audit_logs (never includes password hashes).
 * `actorUserId` defaults to the merchant account, since the merchant user is the tenant owner.
 */
export async function recordConfigAudit(
  executor,
  { merchantId, actorUserId = merchantId, entityType, entityId, action, oldValues = null, newValues = null }
) {
  await executor.insert(configAuditLogs).values({
    merchantId,
    actorUserId,
    entityType,
    entityId: String(entityId),
    action,
    oldValues: oldValues ? JSON.stringify(scrub(oldValues)) : null,
    newValues: newValues ? JSON.stringify(scrub(newValues)) : null,
  });
}
