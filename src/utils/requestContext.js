import { AsyncLocalStorage } from "async_hooks";

/**
 * Per-request context that survives async calls. Used so audit entries record the person who
 * acted (e.g. a team member) even though services receive only the merchant (tenant) id.
 */
const storage = new AsyncLocalStorage();

export function runWithRequestContext(context, fn) {
  return storage.run(context, fn);
}

export function getRequestActorId() {
  return storage.getStore()?.actorUserId ?? null;
}
