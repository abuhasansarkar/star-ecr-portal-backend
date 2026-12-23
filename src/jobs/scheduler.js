import {sendDueCampaigns} from "../services/announcement.service.js";
import { and, eq, gte, isNull, lte, sql } from "drizzle-orm";
import { db, pool } from "../config/db.js";
import { env } from "../config/env.js";
import { syncAllSubscriptions } from "../services/billing.service.js";
import { autoSendNew, retryDueDeliveries } from "../services/accounting/deliveries.js";
import { purgeOldDeviceLogs } from "../services/deviceLog.service.js";
import { releaseOrphanedCardPayments } from "../services/payment.service.js";
import { createNotification, dispatchNotificationEmails, runNotificationChecks } from "../services/notification.service.js";
import { teamMembers, user } from "../db/schema.js";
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
 * Tells the owner (bell + email) when a team member's access end date has passed. One alert per
 * member and end date (dedupe key), so it is sent once even though the job runs every few minutes;
 * extending the date and letting it pass again gives a new alert. Sign-in is refused by requireAuth.
 */
async function checkExpiredTeamMembers() {
  const expired = await db
    .select({ id: teamMembers.id, merchantId: teamMembers.merchantId, accessExpiresAt: teamMembers.accessExpiresAt, name: user.name, email: user.email })
    .from(teamMembers)
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .where(
      and(
        isNull(teamMembers.disabledAt),
        lte(teamMembers.accessExpiresAt, new Date()),
        gte(teamMembers.accessExpiresAt, new Date(Date.now() - 30 * 86_400_000))
      )
    )
    .limit(500);
  let created = 0;
  for (const m of expired) {
    const row = await createNotification(db, {
      merchantId: m.merchantId,
      type: "team_access_expired",
      severity: "warning",
      title: `Access ended for ${m.name || m.email}`,
      body: "Their access end date has passed. Extend it or remove them in Team & access.",
      link: "/dashboard/team",
      data: { memberId: m.id, name: m.name || m.email, email: m.email, accessExpiresAt: m.accessExpiresAt },
      dedupeKey: `team_access_expired:${m.id}:${new Date(m.accessExpiresAt).toISOString()}`,
    });
    if (row) created++;
  }
  return { expired: expired.length, notified: created };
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
      const cardPayments = await releaseOrphanedCardPayments().catch((error) => {
        log("warn", "Releasing unused card payments failed", errorFields(error));
        return { failed: true };
      });
      const accounting = await retryDueDeliveries().catch((error) => {
        log("warn", "Retrying Z-reports to bookkeeping (e-conomic, Dinero) failed", errorFields(error));
        return { failed: 1 };
      });
      // After the retries, so a voucher that is under way is finished before new ones are started.
      accounting.autoSend = await autoSendNew().catch((error) => {
        log("warn", "Sending new Z-reports to bookkeeping automatically failed", errorFields(error));
        return { failed: 1 };
      });
      const merchants = await merchantsToCheck();
      let checkFailures = 0;
      for (const merchantId of merchants) {
        await runNotificationChecks(merchantId, { force: true }).catch((error) => {
          checkFailures++;
          log("warn", "Notification checks failed", { merchantId, ...errorFields(error) });
        });
      }
      await client.query(`WITH expired AS (
        UPDATE support_access_requests SET ended_at=now(),outcome='expired'
        WHERE expires_at<=now() AND ended_at IS NULL RETURNING ticket_id
      ) INSERT INTO notifications(merchant_id,type,title,body,link)
        SELECT t.merchant_id,'support_notice','Support access expired',t.subject,'/dashboard/support'
        FROM support_tickets t JOIN expired e ON e.ticket_id=t.id`);
      const expiredCheck = await checkExpiredTeamMembers();
      const campaigns = await sendDueCampaigns();
      const emails = await dispatchNotificationEmails();
      const deviceLogs = await purgeOldDeviceLogs().catch((error) => {
        log("warn", "Deleting old till logs failed", errorFields(error));
        return { failed: true };
      });
      return { deviceLogs, subscriptions, cardPayments, notificationChecks: { merchants: merchants.length, failed: checkFailures }, expiredTeamMembers: expiredCheck, campaigns, emails, accounting };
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
      .then(async (summary) => {
        if (!summary.skipped) {
          const failures=(summary.notificationChecks?.failed||0)+(summary.emails?.failed||0)+(summary.campaigns?.failed||0)+(summary.cardPayments?.failed?1:0)+(summary.accounting?.failed||0);
          await pool.query("INSERT INTO platform_job_runs(status,duration_ms,checked,failures) VALUES ($1,$2,$3,$4)",
            [failures?"partial":"completed",Date.now()-started,summary.notificationChecks?.merchants||0,failures]);
          await pool.query("DELETE FROM platform_job_runs WHERE completed_at<now()-interval '90 days'");
        }
        const busy = summary.skipped || summary.subscriptions?.checked || summary.cardPayments?.checked || summary.emails?.claimed || summary.notificationChecks?.merchants;
        if (busy) log("info", "Background jobs finished", { ms: Date.now() - started, ...summary });
      })
      .catch(async error=>{
        log("error","Background jobs failed",errorFields(error));
        await pool.query("INSERT INTO platform_job_runs(status,duration_ms) VALUES ('failed',$1)",[Date.now()-started]).catch(()=>{});
      })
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
