import { pool } from "../config/db.js";
import { env } from "../config/env.js";
import { verifyMailer } from "../config/mailer.js";
import { APP_VERSION, STARTED_AT } from "../utils/version.js";
import { cvrRegistryStatus } from "./cvr.service.js";
import { liveConnections } from "./pushLive.js";
import { fcmEnabled, vapid } from "./pushWorker.js";

const HOUR = 3_600_000;
const age = (date) => Date.now() - new Date(date).getTime();

/**
 * State of each component. `status` is ok, warning, error, disabled or unknown: something that was never
 * checked, or cannot be checked from here, is "unknown" and never "ok". `detail` is a code the console
 * translates; no addresses, credentials or error texts are included.
 */
export async function systemHealth({ signing }) {
  const started = performance.now();
  await pool.query("SELECT 1");
  const latencyMs = Math.round(performance.now() - started);
  const one = async (sql, params = []) => (await pool.query(sql, params)).rows[0] ?? null;
  const lastRun = (job) => one("SELECT status,completed_at FROM platform_job_runs WHERE job=$1 ORDER BY id DESC LIMIT 1", [job]);

  const [scheduler, backup, queue, accepted, saft, mail] = await Promise.all([
    lastRun("scheduler"),
    lastRun("backup"),
    one(
      `SELECT count(*) FILTER (WHERE q.next_attempt<now()-interval '15 minutes')::int AS late,count(*) FILTER (WHERE q.last_error IS NOT NULL)::int AS failed,count(*)::int AS waiting
       FROM push_deliveries q JOIN push_targets t ON t.id=q.target_id WHERE q.acknowledged_at IS NULL AND q.provider_accepted_at IS NULL AND q.created_at>now()-interval '7 days'
       AND (($1 AND t.fcm_token IS NOT NULL) OR ($2 AND t.endpoint IS NOT NULL))`,
      [fcmEnabled(), Boolean(vapid())]
    ),
    one(
      `SELECT max(q.provider_accepted_at) FILTER (WHERE t.device_token_id IS NOT NULL) AS device,max(q.provider_accepted_at) FILTER (WHERE t.endpoint IS NOT NULL) AS browser
       FROM push_deliveries q JOIN push_targets t ON t.id=q.target_id`
    ),
    one("SELECT summary_json->'validation'->>'schemaStatus' AS status,generated_at FROM saft_exports ORDER BY generated_at DESC LIMIT 1"),
    verifyMailer(),
  ]);
  const live = liveConnections();
  const cvr = cvrRegistryStatus();

  const push = (enabled, lastAccepted) => {
    if (!enabled) return ["disabled", "not_configured"];
    return lastAccepted ? ["ok", "last_accepted", lastAccepted] : ["unknown", "never_used"];
  };
  const schedulerState = () => {
    if (!scheduler) return env.JOBS_ENABLED ? ["unknown", "never_run"] : ["disabled", "disabled_here"];
    // Another instance may run the jobs, so recent runs count even when this one has them switched off.
    if (age(scheduler.completed_at) > Math.max(3 * env.JOBS_INTERVAL_SECONDS * 1000, HOUR / 4)) {
      return env.JOBS_ENABLED ? ["error", "overdue", scheduler.completed_at] : ["disabled", "disabled_here", scheduler.completed_at];
    }
    return [{ failed: "error", partial: "warning" }[scheduler.status] ?? "ok", `run_${scheduler.status}`, scheduler.completed_at];
  };
  const queueState = () => {
    if (!fcmEnabled() && !vapid()) return ["disabled", "not_configured"];
    return [queue.late > 0 ? "error" : queue.failed > 0 ? "warning" : "ok", "queue", null, `${queue.waiting} / ${queue.failed}`];
  };
  const backupState = () => {
    if (!backup) return ["unknown", "never_reported"];
    if (backup.status !== "completed") return ["error", "backup_failed", backup.completed_at];
    return [age(backup.completed_at) > 48 * HOUR ? "warning" : "ok", "last_backup", backup.completed_at];
  };
  const cvrState = () => {
    if (!env.CVR_API_TOKEN && !(env.CVR_API_USER && env.CVR_API_PASSWORD)) return ["disabled", "not_configured"];
    if (!cvr.lastSuccessAt && !cvr.lastFailureAt) return ["unknown", "not_used_since_start"];
    return cvr.lastFailureAt > (cvr.lastSuccessAt ?? 0) ? ["error", "last_call_failed", cvr.lastFailureAt] : ["ok", "last_call_ok", cvr.lastSuccessAt];
  };
  const validatorState = () => {
    if (!saft) return ["unknown", "never_run"];
    return ["passed", "failed"].includes(saft.status) ? ["ok", "validator_ran", saft.generated_at] : ["warning", "validator_unavailable", saft.generated_at];
  };
  const signingState = {
    configured: ["ok", "certificate_valid"],
    expiring: ["warning", "certificate_expiring"],
    development_key: ["warning", "development_key"],
    unavailable: ["error", "signing_unavailable"],
  }[signing.status];

  const components = {
    api: ["ok", "running", STARTED_AT, APP_VERSION],
    database: [latencyMs > 1000 ? "warning" : "ok", "response_time", null, `${latencyMs} ms`],
    scheduler: schedulerState(),
    push_queue: queueState(),
    email: mail === null ? ["disabled", "not_configured"] : mail ? ["ok", "signed_in"] : ["error", "sign_in_failed"],
    android_push: push(fcmEnabled(), accepted.device),
    web_push: push(Boolean(vapid()), accepted.browser),
    websocket: live.listening ? ["ok", "connections", null, String(live.devices)] : ["unknown", "not_listening"],
    cvr_registry: cvrState(),
    fiscal_signing: [...signingState, signing.validTo],
    saft_validator: validatorState(),
    backup: backupState(),
    payment_provider: env.PAYMENT_PROVIDER === "simulated" ? ["disabled", "simulator_only"] : ["unknown", "not_checked"],
  };
  return Object.entries(components).map(([key, [status, detail, at = null, value = null]]) => ({ key, status, detail, at, value }));
}
