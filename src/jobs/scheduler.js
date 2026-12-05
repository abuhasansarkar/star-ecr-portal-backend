import { sql } from "drizzle-orm";
import { db, pool } from "../config/db.js";
import { env } from "../config/env.js";
import { syncAllSubscriptions } from "../services/billing.service.js";
import { dispatchNotificationEmails, runNotificationChecks } from "../services/notification.service.js";
import { errorFields, log } from "../utils/logger.js";

// Fixed key for pg_try_advisory_lock: only one API instance runs the jobs at a time.
const JOBS_LOCK_KEY = 735_201_901;

/** Merchants worth checking for offline registers or an ending trial. */
async function merchantsToCheck() {
  const result = await db.execute(sql`
    SELECT merchant_id FROM pos_registers
      WHERE last_heartbeat_at > NOW() - INTERVAL '7 days'
    UNION
    SELECT merchant_id FROM subscriptions
      WHERE status = 'trialing' AND trial_ends_at BETWEEN NOW() AND NOW() + INTERVAL '3 days'`);
  return result.rows.map((r) => r.merchant_id);
}

/**
 * One pass of all background work. Exported for tests and for running by hand
 * (`node scripts/run-jobs.js`). Returns a summary; never throws for a single merchant's failure.
 */
export async function runJobsOnce() {
  const client = await pool.connect();
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [JOBS_LOCK_KEY]);
    if (!rows[0].locked) return { skipped: "another instance is running the jobs" };
    try {
      const subscriptions = await syncAllSubscriptions();
      const merchants = await merchantsToCheck();
      let checkFailures = 0;
      for (const merchantId of merchants) {
        await runNotificationChecks(merchantId, { force: true }).catch((error) => {
          checkFailures++;
          log("warn", "Notification checks failed", { merchantId, ...errorFields(error) });
        });
      }
      const emails = await dispatchNotificationEmails();
      return { subscriptions, notificationChecks: { merchants: merchants.length, failed: checkFailures }, emails };
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [JOBS_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

/**
 * Starts the periodic job loop (first run shortly after start-up). Returns a stop function that
 * waits for a running pass to finish, so a graceful shutdown never cuts a renewal in half.
 */
export function startScheduler() {
  if (!env.JOBS_ENABLED) {
    log("info", "Background jobs are disabled (JOBS_ENABLED=false)");
    return async () => undefined;
  }
  let running = null;
  let stopped = false;
  const tick = () => {
    if (running || stopped) return;
    const started = Date.now();
    running = runJobsOnce()
      .then((summary) => {
        const busy = summary.skipped || summary.subscriptions?.checked || summary.emails?.claimed || summary.notificationChecks?.merchants;
        if (busy) log("info", "Background jobs finished", { ms: Date.now() - started, ...summary });
      })
      .catch((error) => log("error", "Background jobs failed", errorFields(error)))
      .finally(() => {
        running = null;
      });
  };
  const first = setTimeout(tick, 15_000);
  const timer = setInterval(tick, env.JOBS_INTERVAL_SECONDS * 1000);
  first.unref();
  timer.unref();
  log("info", `Background jobs scheduled every ${env.JOBS_INTERVAL_SECONDS}s`);
  return async () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
    if (running) await running;
  };
}
