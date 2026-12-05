// Runs one pass of the background jobs and exits. Use it from an external scheduler (cron,
// Kubernetes CronJob) when the API runs with JOBS_ENABLED=false, or to check the jobs by hand.
import { pool } from "../src/config/db.js";
import { runJobsOnce } from "../src/jobs/scheduler.js";

try {
  const summary = await runJobsOnce();
  console.log(JSON.stringify(summary, null, 2));
  await pool.end();
} catch (error) {
  console.error("Background jobs failed:", error);
  await pool.end().catch(() => undefined);
  process.exit(1);
}
