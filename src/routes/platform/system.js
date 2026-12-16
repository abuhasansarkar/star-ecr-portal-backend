import { pool } from "../../config/db.js";
import { env } from "../../config/env.js";
import { isMailerConfigured } from "../../config/mailer.js";
import { systemHealth } from "../../services/platformHealth.service.js";
import { audit, transaction } from "../../services/platformPolicy.js";
import { getSettings, parseSetting, SETTINGS } from "../../services/platformSettings.js";
import { fcmEnabled, vapid } from "../../services/pushWorker.js";
import { isSaftSigningConfigured } from "../../utils/saftSignature.js";
import { signingStatus } from "./compliance.js";
import { paymentProviderStatus } from "./finance.js";
import { fail, filterOption, paged, reason, rows } from "./shared.js";

export function systemRoutes(_admin, { get, patch }) {
  get("/system/health", "system", async () => ({ checkedAt: new Date(), components: await systemHealth({ signing: await signingStatus() }) }));

  get("/system/jobs", "system", (req) =>
    paged(
      pool,
      req,
      "SELECT id,job,status,completed_at,duration_ms,checked,failures,detail FROM platform_job_runs WHERE ($1='' OR status=$1)",
      [filterOption(req, "status", ["completed", "partial", "failed"])],
      "id DESC"
    )
  );

  /** Which integrations are set up. Only yes/no and the provider name: values stay in the environment. */
  get("/system/integrations", "system", () => {
    const item = (key, configured, provider = null) => ({ key, configured: Boolean(configured), provider });
    return [
      item("email", isMailerConfigured()),
      item("cvr_registry", env.CVR_API_TOKEN || (env.CVR_API_USER && env.CVR_API_PASSWORD), "Virk / CVR"),
      item("google_sign_in", env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET, "Google"),
      item("android_push", fcmEnabled(), "Firebase"),
      item("web_push", vapid()),
      item("fiscal_signing", isSaftSigningConfigured()),
      item("payment_provider", paymentProviderStatus().connection !== "not_connected", env.PAYMENT_PROVIDER),
      item("subscription_billing", env.BILLING_PROVIDER !== "simulated", env.BILLING_PROVIDER),
    ];
  });

  get("/settings", "settings", async () => {
    const values = await getSettings();
    const saved = await rows(pool, `SELECT s.key,s.updated_at,u.name FROM platform_settings s LEFT JOIN "user" u ON u.id=s.updated_by`);
    const changed = Object.fromEntries(saved.map((r) => [r.key, r]));
    return Object.entries(SETTINGS).map(([key, s]) => ({
      key,
      value: values[key],
      ...s,
      updatedAt: changed[key]?.updated_at ?? null,
      updatedBy: changed[key]?.name ?? null,
    }));
  });

  patch("/settings", "settings", (req) =>
    transaction(async (db) => {
      const why = reason(req);
      const changes = Object.entries(req.body.settings ?? {});
      if (!changes.length) fail("Nothing to change.");
      const before = await getSettings(db);
      const after = Object.fromEntries(changes.map(([key, value]) => [key, parseSetting(key, value)]));
      for (const [key, value] of Object.entries(after)) {
        await db.query(
          "INSERT INTO platform_settings(key,value,updated_by) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=now()",
          [key, JSON.stringify(value), req.user.id]
        );
      }
      await audit(db, req, "setting_changed", { reason: why, before: Object.fromEntries(Object.keys(after).map((key) => [key, before[key]])), after });
      return after;
    })
  );
}
