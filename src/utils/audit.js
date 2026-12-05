import { configAuditLogs } from "../db/schema.js";
import { getRequestActorId } from "./requestContext.js";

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
 * The actor is the signed-in person: a team member acting for the merchant is recorded as
 * themselves (from the request context), otherwise the given actor or the merchant account.
 */
export async function recordConfigAudit(
  executor,
  { merchantId, actorUserId: givenActor, entityType, entityId, action, oldValues = null, newValues = null }
) {
  const contextActor = getRequestActorId();
  const actorUserId = givenActor && givenActor !== merchantId ? givenActor : contextActor || givenActor || merchantId;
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
