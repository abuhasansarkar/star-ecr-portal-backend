import { X509Certificate } from "node:crypto";
import { pool } from "../../config/db.js";
import { env } from "../../config/env.js";
import { verifyZReportChains } from "../../services/report.service.js";
import { audit, transaction } from "../../services/platformPolicy.js";
import { getSettings } from "../../services/platformSettings.js";
import { verifyJournalChain } from "../../utils/journal.js";
import { getSaftSigningKey, isSaftSigningConfigured } from "../../utils/saftSignature.js";
import { filter, filterOption, has, like, one, paged, rows } from "./shared.js";

/**
 * Compliance state of every merchant, from records the fiscal services already write. $1: hours before
 * an unclosed live sale counts as a missing Z-report, $2: days before a till certificate's expiry is flagged.
 * Anything that was never checked says "unverified"; it is never counted as passed.
 */
const STATE = `SELECT u.id,u."companyName" AS company,u.cvr,u."createdAt" AS created_at,u."cvrVerifiedAt" AS cvr_verified_at,
  coalesce(u."isCryptoOnly",false) AS international,
  EXISTS(SELECT 1 FROM pos_transactions t WHERE t.merchant_id=u.id AND NOT t.is_training) AS live,
  EXISTS(SELECT 1 FROM pos_transactions t WHERE t.merchant_id=u.id AND t.is_training) AS trained,
  e.generated_at AS exported_at,
  CASE WHEN e.id IS NULL THEN 'none' ELSE coalesce(e.summary_json->'validation'->>'schemaStatus','unverified') END AS xml,
  CASE WHEN e.id IS NULL THEN 'none' ELSE coalesce(e.summary_json->'validation'->>'signatureStatus','unverified') END AS signatures,
  CASE WHEN e.id IS NULL THEN 'none' ELSE coalesce(e.summary_json->'validation'->>'reconciliationStatus','unverified') END AS reconciliation,
  (SELECT max(z.period_end) FROM z_reports z WHERE z.merchant_id=u.id) AS last_closing,
  (SELECT min(t.created_at) FROM pos_transactions t WHERE t.merchant_id=u.id AND NOT t.is_training AND t.created_at<now()-make_interval(hours=>$1::int)
    AND NOT EXISTS(SELECT 1 FROM z_reports z WHERE z.merchant_id=t.merchant_id AND z.device_id IS NOT DISTINCT FROM t.device_id AND z.period_end>=t.created_at)) AS unclosed_since,
  coalesce(j.status,'unverified') AS journal,j.checked_at AS journal_checked_at,
  c.certificate_valid_to,c.registers AS certificates,
  (c.certificate_valid_to IS NOT NULL AND c.certificate_valid_to<now()+make_interval(days=>$2::int)) AS certificate_expiring,
  EXISTS(SELECT 1 FROM skat_fiscal_audit_logs s WHERE s.merchant_id=u.id AND s.merchant_cvr IS NOT NULL AND u.cvr IS NOT NULL AND s.merchant_cvr<>u.cvr) AS cvr_mismatch
  FROM "user" u
  LEFT JOIN LATERAL (SELECT x.id,x.generated_at,x.summary_json FROM saft_exports x WHERE x.merchant_id=u.id ORDER BY x.generated_at DESC LIMIT 1) e ON true
  LEFT JOIN LATERAL (SELECT k.status,k.checked_at FROM compliance_checks k WHERE k.merchant_id=u.id ORDER BY (k.status='failed' AND k.checked_at=(SELECT max(checked_at) FROM compliance_checks WHERE merchant_id=u.id)) DESC,k.id DESC LIMIT 1) j ON true
  LEFT JOIN LATERAL (SELECT min(l.valid_to) AS certificate_valid_to,count(*)::int AS registers FROM (
     SELECT DISTINCT ON (a.device_id) a.certificate_valid_to AS valid_to FROM skat_fiscal_audit_logs a JOIN pos_device_tokens d ON d.register_id=a.device_id AND d.revoked_at IS NULL
     WHERE a.merchant_id=u.id AND a.audit_category IN ('CERTIFICATE_REGISTERED','CERTIFICATE_ROTATED') AND a.certificate_valid_to IS NOT NULL ORDER BY a.device_id,a.recorded_at DESC) l) c ON true
  WHERE u.role='merchant'`;

/** What each alert looks for. Order = importance. */
const ISSUES = {
  signature_failed: { severity: "critical", sql: "signatures='failed'" },
  schema_failed: { severity: "critical", sql: "xml='failed'" },
  journal_failed: { severity: "critical", sql: "journal='failed'" },
  cvr_mismatch: { severity: "critical", sql: "cvr_mismatch" },
  certificate_expiring: { severity: "warning", sql: "certificate_expiring" },
  missing_z_report: { severity: "warning", sql: "unclosed_since IS NOT NULL" },
  reconciliation_open: { severity: "warning", sql: "reconciliation='failed'" },
  cvr_pending: { severity: "info", sql: "cvr IS NOT NULL AND cvr_verified_at IS NULL" },
  export_unverified: { severity: "info", sql: "xml='unverified' OR signatures='unverified' OR reconciliation='unverified'" },
};
const ISSUE_COLUMNS = Object.entries(ISSUES).map(([name, { sql }]) => `(${sql}) AS ${name}`).join(",");
/** Support sees progress only, not the results of signature, export and journal checks. */
const LIMITED = ["id", "company", "cvr", "cvr_verified_at", "international", "live", "trained", "last_closing", "unclosed_since"];
const LIMITED_ISSUES = ["missing_z_report", "cvr_pending"];

async function stateParams(db = pool) {
  const settings = await getSettings(db);
  return [settings.z_report_overdue_hours, settings.certificate_warning_days];
}

/** The server's own signing certificate. */
export async function signingStatus() {
  const { certificate_warning_days: warnDays } = await getSettings();
  if (!isSaftSigningConfigured()) {
    const development = env.NODE_ENV !== "production" || env.SAFT_ALLOW_DEV_SIGNING_KEY;
    return { status: development ? "development_key" : "unavailable", validTo: null, daysLeft: null };
  }
  try {
    const validTo = new Date(new X509Certificate(getSaftSigningKey().certificatePem).validTo);
    const daysLeft = Math.floor((validTo - Date.now()) / 86_400_000);
    return { status: daysLeft < warnDays ? "expiring" : "configured", validTo, daysLeft };
  } catch {
    return { status: "unavailable", validTo: null, daysLeft: null };
  }
}

export async function complianceCounts(db = pool) {
  return one(
    db,
    `SELECT count(*)::int AS merchants,count(*) FILTER (WHERE cvr_verified_at IS NOT NULL)::int AS cvr_verified,count(*) FILTER (WHERE trained AND NOT live)::int AS training_only,
     count(*) FILTER (WHERE xml='passed')::int AS xml_passed,count(*) FILTER (WHERE journal='passed')::int AS journal_passed,
     ${Object.entries(ISSUES).map(([name, { sql }]) => `count(*) FILTER (WHERE ${sql})::int AS ${name}`).join(",")} FROM (${STATE}) s`,
    await stateParams(db)
  );
}

export function complianceRoutes(_admin, { get, post }) {
  const visible = (req, row) => (has(req, "evidence") ? row : Object.fromEntries(LIMITED.map((key) => [key, row[key]])));
  const visibleIssues = (req) => (has(req, "evidence") ? Object.keys(ISSUES) : LIMITED_ISSUES);

  get("/compliance/summary", "compliance", async (req) => {
    const counts = await complianceCounts();
    const limited = ["merchants", "cvr_verified", "training_only", ...LIMITED_ISSUES];
    return {
      counts: has(req, "evidence") ? counts : Object.fromEntries(limited.map((k) => [k, counts[k]])),
      signing: await signingStatus(),
    };
  });

  get("/compliance/merchants", "compliance", async (req) => {
    const issue = filterOption(req, "issue", visibleIssues(req));
    const page = await paged(
      pool,
      req,
      `SELECT * FROM (${STATE}) s WHERE concat_ws(' ',company,cvr) ILIKE $3 AND ($4='' OR id=$4) ${issue ? `AND (${ISSUES[issue].sql})` : ""}`,
      [...(await stateParams()), like(filter(req, "q")), filter(req, "merchant")],
      "lower(company) NULLS LAST, id"
    );
    return { ...page, items: page.items.map((row) => visible(req, row)) };
  });

  get("/compliance/alerts", "compliance", async (req) => {
    const allowed = visibleIssues(req);
    const found = await rows(
      pool,
      `SELECT * FROM (SELECT id,company,cvr,certificate_valid_to,unclosed_since,exported_at,${ISSUE_COLUMNS} FROM (${STATE}) s) i WHERE ${allowed.join(" OR ")} ORDER BY lower(company),id LIMIT 500`,
      await stateParams()
    );
    const since = { certificate_expiring: "certificate_valid_to", missing_z_report: "unclosed_since", signature_failed: "exported_at", schema_failed: "exported_at", export_unverified: "exported_at", reconciliation_open: "exported_at" };
    const alerts = allowed.flatMap((type) => found.filter((m) => m[type]).map((m) => ({ type, severity: ISSUES[type].severity, merchant: m.id, company: m.company, date: since[type] ? m[since[type]] : null })));
    const signing = await signingStatus();
    if (["unavailable", "expiring"].includes(signing.status)) alerts.unshift({ type: `signing_${signing.status}`, severity: "critical", merchant: null, company: null, date: signing.validTo });
    return alerts.slice(0, 200);
  });

  /** Evidence behind one merchant's state: metadata only, never the fiscal documents themselves. */
  get("/compliance/merchants/:id", "compliance", async (req) => {
    const [hours, days] = await stateParams();
    const state = visible(req, await one(pool, `SELECT * FROM (${STATE}) s WHERE id=$3`, [hours, days, req.params.id]));
    if (!has(req, "evidence")) return { state, exports: [], certificates: [], checks: [], closings: [] };
    const id = req.params.id;
    return {
      state,
      exports: await rows(
        pool,
        `SELECT id,period_start,period_end,generated_at,left(file_hash,16) AS file_hash,coalesce(summary_json->'validation'->>'schemaStatus','unverified') AS xml,
         coalesce(summary_json->'validation'->>'signatureStatus','unverified') AS signatures,coalesce(summary_json->'validation'->>'reconciliationStatus','unverified') AS reconciliation
         FROM saft_exports WHERE merchant_id=$1 ORDER BY generated_at DESC LIMIT 20`,
        [id]
      ),
      certificates: await rows(
        pool,
        `SELECT a.id,r.name AS register,a.certificate_serial_number AS serial,a.certificate_valid_from AS valid_from,a.certificate_valid_to AS valid_to,a.recorded_at
         FROM skat_fiscal_audit_logs a LEFT JOIN pos_registers r ON r.id=a.device_id WHERE a.merchant_id=$1 AND a.audit_category IN ('CERTIFICATE_REGISTERED','CERTIFICATE_ROTATED') ORDER BY a.recorded_at DESC LIMIT 50`,
        [id]
      ),
      checks: await rows(pool, "SELECT id,kind,status,details,checked_at FROM compliance_checks WHERE merchant_id=$1 ORDER BY id DESC LIMIT 20", [id]),
      closings: await rows(
        pool,
        "SELECT z.id,z.z_number,r.name AS register,z.period_end,z.transaction_count FROM z_reports z LEFT JOIN pos_registers r ON r.id=z.device_id WHERE z.merchant_id=$1 ORDER BY z.created_at DESC LIMIT 20",
        [id]
      ),
    };
  });

  /** Recomputes the journal and Z-report hash chains now and stores the result as evidence. */
  post("/compliance/merchants/:id/verify", "evidence", async (req) => {
    const { id } = await one(pool, `SELECT id FROM "user" WHERE role='merchant' AND id=$1`, [req.params.id]);
    const journal = await verifyJournalChain(id);
    const closings = await verifyZReportChains(id);
    const results = [
      { kind: "journal", status: journal.valid ? "passed" : "failed", details: { checked: journal.checkedEvents, legacy: journal.legacyUnchainedEvents, brokenAt: journal.brokenAt ?? null } },
      { kind: "z_reports", status: closings.valid ? "passed" : "failed", details: { checked: closings.checkedReports, brokenAt: closings.brokenAt ?? null } },
    ];
    await transaction(async (db) => {
      for (const r of results) await db.query("INSERT INTO compliance_checks(merchant_id,kind,status,details,checked_by) VALUES($1,$2,$3,$4,$5)", [id, r.kind, r.status, JSON.stringify(r.details), req.user.id]);
      await audit(db, req, "journal_verified", { merchant: id, target: id, details: Object.fromEntries(results.map((r) => [r.kind, r.status])) });
    });
    return results;
  });
}
