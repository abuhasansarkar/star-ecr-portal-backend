import { pool } from "../../config/db.js";
import { recurringRevenue } from "../../services/billing.service.js";
import { getSettings } from "../../services/platformSettings.js";
import { complianceCounts, signingStatus } from "./compliance.js";
import { REGISTERS } from "./devices.js";
import { EXCEPTION_FILTER, revenueSeries } from "./finance.js";
import { DIRECTORY } from "./merchants.js";
import { has, one, period, rows } from "./shared.js";
import { auditScope } from "./staff.js";

const COMPLIANCE_ALERTS = {
  signature_failed: "critical",
  schema_failed: "critical",
  journal_failed: "critical",
  cvr_mismatch: "critical",
  certificate_expiring: "warning",
  missing_z_report: "warning",
};
const SEVERITY = { critical: 0, warning: 1, info: 2 };

/** The overview. Each block is only worked out, and only returned, for roles that may see it. */
export function dashboardRoutes(_admin, { get }) {
  get("/dashboard", "directory", async (req) => {
    const range = await period(req);
    const settings = await getSettings();
    const result = { period: { from: range.from, to: range.to }, generatedAt: new Date() };
    const alerts = [];
    const alert = (type, severity, count) => count > 0 && alerts.push({ type, severity, count });

    result.merchants = await one(
      pool,
      `SELECT count(*)::int AS total,count(*) FILTER (WHERE lifecycle='active')::int AS active,count(*) FILTER (WHERE subscription='trialing')::int AS trial,
       count(*) FILTER (WHERE verification='pending')::int AS pending_cvr,count(*) FILTER (WHERE account_status='suspended')::int AS suspended,
       count(*) FILTER (WHERE international)::int AS international,count(*) FILTER (WHERE lifecycle='ready_for_review')::int AS ready_for_review,
       count(*) FILTER (WHERE created_at>=$1 AND created_at<$2)::int AS new FROM (${DIRECTORY}) d`,
      [range.start, range.end]
    );
    result.growth = await rows(
      pool,
      `SELECT to_char(b,CASE WHEN $3='month' THEN 'YYYY-MM' ELSE 'YYYY-MM-DD' END) AS bucket,
       (SELECT count(*) FROM "user" u WHERE u.role='merchant' AND u."createdAt">=$1 AND u."createdAt"<$2 AND date_trunc($3,u."createdAt" AT TIME ZONE 'Europe/Copenhagen')=b)::int AS value
       FROM generate_series(date_trunc($3,$1::timestamptz AT TIME ZONE 'Europe/Copenhagen'),($2::timestamptz AT TIME ZONE 'Europe/Copenhagen')-interval '1 second',('1 '||$3)::interval) b ORDER BY b`,
      [range.start, range.end, range.bucket]
    );
    result.registrations = await rows(pool, `SELECT id,company,country,lifecycle,created_at FROM (${DIRECTORY}) d ORDER BY created_at DESC,id LIMIT 6`);
    if (has(req, "activate")) alert("ready_for_review", "info", result.merchants.ready_for_review);

    if (has(req, "devices")) {
      result.devices = await one(
        pool,
        `SELECT count(*) FILTER (WHERE connection<>'unpaired')::int AS total,count(*) FILTER (WHERE connection='online')::int AS online,
         count(*) FILTER (WHERE connection='offline')::int AS offline,count(*) FILTER (WHERE connection='never')::int AS never,
         count(*) FILTER (WHERE sync='failed')::int AS sync_failed,count(*) FILTER (WHERE sync='pending')::int AS sync_pending FROM (${REGISTERS}) r`,
        [settings.device_offline_minutes]
      );
      alert("sync_failed", "warning", result.devices.sync_failed);
      alert("devices_offline", "info", result.devices.offline);
    }

    if (has(req, "tickets")) {
      const everything = has(req, "tickets_all");
      result.tickets = await one(
        pool,
        `SELECT count(*)::int AS open,count(*) FILTER (WHERE assigned_to=$1)::int AS mine,count(*) FILTER (WHERE assigned_to IS NULL)::int AS unassigned,
         count(*) FILTER (WHERE priority='urgent')::int AS urgent,count(*) FILTER (WHERE last_reply_by='merchant')::int AS awaiting_reply
         FROM support_tickets WHERE status NOT IN ('resolved','closed') AND ($2 OR assigned_to=$1 OR escalated_to=$3)`,
        [req.user.id, everything, req.platform.role]
      );
      alert("urgent_tickets", "critical", result.tickets.urgent);
      if (everything) alert("unassigned_tickets", "warning", result.tickets.unassigned);
    }

    if (has(req, "invoices")) {
      const { n } = await one(pool, "SELECT count(*)::int AS n FROM billing_invoices WHERE status='open' AND due_at<now()", []);
      result.invoices = { overdue: n };
      alert("overdue_invoices", "warning", n);
    }
    if (has(req, "revenue")) {
      const { mrrOre, arrOre, payingMerchants } = await recurringRevenue();
      const series = await revenueSeries(pool, range);
      const { outstanding } = await one(pool, "SELECT coalesce(sum(gross_ore),0)::bigint AS outstanding FROM billing_invoices WHERE status='open'", []);
      result.revenue = { mrrOre, arrOre, payingMerchants, outstandingOre: Number(outstanding), collectedNetOre: series.reduce((sum, p) => sum + p.value, 0), series };
    }

    if (has(req, "exceptions")) {
      const counts = await one(
        pool,
        `SELECT count(*) FILTER (WHERE p.created_at>=$1 AND p.created_at<$2 AND ${EXCEPTION_FILTER})::int AS found,
         count(*) FILTER (WHERE NOT p.is_training AND p.kind<>'refund' AND p.status='approved' AND p.transaction_id IS NULL AND p.created_at<now()-interval '5 minutes')::int AS unreceipted
         FROM payment_intents p`,
        [range.start, range.end]
      );
      result.paymentExceptions = counts.found;
      alert("payments_without_receipt", "critical", counts.unreceipted);
    }

    if (has(req, "evidence")) {
      const counts = await complianceCounts();
      const signing = await signingStatus();
      result.compliance = Object.fromEntries(Object.keys(COMPLIANCE_ALERTS).map((key) => [key, counts[key]]));
      for (const [type, severity] of Object.entries(COMPLIANCE_ALERTS)) alert(type, severity, counts[type]);
      if (["unavailable", "expiring"].includes(signing.status)) alert(`signing_${signing.status}`, "critical", 1);
    }

    if (has(req, "system")) {
      const [last] = await rows(pool, "SELECT status FROM platform_job_runs WHERE job='scheduler' ORDER BY id DESC LIMIT 1");
      if (last?.status === "failed") alert("jobs_failed", "critical", 1);
    }

    if (has(req, "audit")) {
      const scope = auditScope(req);
      result.activity = await rows(
        pool,
        `SELECT a.id,a.action,a.result,u.name AS actor,m."companyName" AS company,a.created_at FROM platform_audit_logs a
         LEFT JOIN "user" u ON u.id=a.actor_id LEFT JOIN "user" m ON m.id=a.merchant_id WHERE ${scope.sql} AND a.action<>'support_view' ORDER BY a.id DESC LIMIT 8`,
        scope.params
      );
    }
    result.alerts = alerts.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
    return result;
  });
}
