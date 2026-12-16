import { pool } from "../../config/db.js";
import { isMailerConfigured } from "../../config/mailer.js";
import { AUDIENCES, publish, resolveAudience, SELECTED_AUDIENCES } from "../../services/announcement.service.js";
import { audit, transaction } from "../../services/platformPolicy.js";
import { fcmEnabled, vapid } from "../../services/pushWorker.js";
import { fail, filter, filterOption, has, maybeOne, option, paged, rows, text, uuid } from "./shared.js";

const STATUS = `CASE WHEN c.cancelled_at IS NOT NULL THEN 'cancelled' WHEN c.sent_at IS NOT NULL THEN 'sent' WHEN c.scheduled_at IS NOT NULL THEN 'scheduled' ELSE 'draft' END`;
const CAMPAIGNS = `SELECT c.id,c.title,c.body,c.audience,c.send_email,c.send_device,c.created_at,c.scheduled_at,c.sent_at,c.cancelled_at,c.recipient_count,c.author_id,u.name AS author,${STATUS} AS status
  FROM announcement_campaigns c LEFT JOIN "user" u ON u.id=c.author_id`;

function parseAudience(req, raw) {
  const type = option(raw?.type, has(req, "broadcast") ? AUDIENCES : SELECTED_AUDIENCES);
  if (SELECTED_AUDIENCES.includes(type)) {
    if (!Array.isArray(raw.ids) || !raw.ids.length || raw.ids.length > 50) fail("Choose 1 to 50 recipients.");
    return { type, ids: [...new Set(raw.ids.map((id) => text(id, 64)))] };
  }
  return type === "app_version" ? { type, version: text(raw.version, 40, "Choose an app version.") } : { type };
}
const parseCampaign = (req) => ({
  title: text(req.body.title, 120, "Enter a title."),
  body: text(req.body.body, 2000, "Enter a message."),
  audience: parseAudience(req, req.body.audience),
  email: req.body.email === true,
  device: req.body.device === true,
});

/** Admins only see and change their own announcements. */
async function campaign(db, req, { open = false } = {}) {
  const found = await maybeOne(db, `${CAMPAIGNS} WHERE c.id=$1 AND ($2 OR c.author_id=$3)${open ? " FOR UPDATE OF c" : ""}`, [uuid(req.params.id), has(req, "broadcast"), req.user.id]);
  if (!found) fail("Record not found.", 404);
  if (open && !["draft", "scheduled"].includes(found.status)) fail("This announcement was already sent or cancelled.", 409);
  return found;
}

// Announcement deliveries: registers and browsers (push_deliveries) and email.
const DELIVERIES = `SELECT q.id,CASE WHEN t.device_token_id IS NULL THEN 'browser' ELSE 'device' END AS channel,q.topic AS subject,t.merchant_id,r.name AS register,q.created_at,q.attempts,q.last_error AS error,
    CASE WHEN q.acknowledged_at IS NOT NULL THEN 'delivered' WHEN q.last_error IS NOT NULL THEN 'failed' WHEN q.provider_accepted_at IS NOT NULL THEN 'accepted' ELSE 'pending' END AS status
    FROM push_deliveries q JOIN push_targets t ON t.id=q.target_id LEFT JOIN pos_device_tokens d ON d.id=t.device_token_id LEFT JOIN pos_registers r ON r.id=d.register_id
    WHERE q.topic IN ('ANNOUNCEMENTS','ALERTS')
  UNION ALL SELECT n.id,'email',n.title,n.merchant_id,NULL,n.created_at,NULL,CASE WHEN n.data->>'mailStatus' IN ('failed','not_sent') THEN 'mail_'||(n.data->>'mailStatus') END,
    CASE WHEN n.data->>'mailStatus'='sent' THEN 'accepted' WHEN n.data->>'mailStatus' IN ('failed','not_sent') THEN 'failed' ELSE 'pending' END
    FROM notifications n WHERE n.type='platform_notice' AND n.data->>'mail'='true'`;

export function notificationRoutes(_admin, { get, post, patch }) {
  get("/notifications/campaigns", "announce", (req) =>
    paged(pool, req, `${CAMPAIGNS} WHERE ($1 OR c.author_id=$2) AND ($3='' OR ${STATUS}=$3)`, [has(req, "broadcast"), req.user.id, filterOption(req, "status", ["draft", "scheduled", "sent", "cancelled"])], "created_at DESC, id")
  );

  /** What can be reached, so the composer never offers a channel that is not set up. */
  get("/notifications/options", "announce", async (req) => ({
    audiences: has(req, "broadcast") ? AUDIENCES : SELECTED_AUDIENCES,
    channels: { email: isMailerConfigured(), webPush: Boolean(vapid()), androidPush: fcmEnabled() },
    versions: (await rows(pool, "SELECT DISTINCT app_version FROM pos_registers WHERE app_version IS NOT NULL ORDER BY 1 DESC LIMIT 50")).map((r) => r.app_version),
  }));

  /** Branches or registers of one merchant, to pick recipients from. */
  get("/notifications/targets", "announce", async (req) => {
    const type = option(filter(req, "type"), ["branches", "devices"]);
    const merchant = text(filter(req, "merchant"), 100, "Choose a merchant.");
    return rows(
      pool,
      type === "branches"
        ? "SELECT id,name FROM branches WHERE merchant_id=$1 AND active ORDER BY name"
        : "SELECT DISTINCT r.id,r.name FROM pos_registers r JOIN pos_device_tokens d ON d.register_id=r.id AND d.revoked_at IS NULL WHERE r.merchant_id=$1 ORDER BY r.name",
      [merchant]
    );
  });

  post("/notifications/preview", "announce", async (req) => {
    const { merchants, devices } = await resolveAudience(pool, parseAudience(req, req.body.audience));
    return { merchants: merchants.length, devices: devices.length, sample: merchants.slice(0, 10).map((m) => m.company) };
  });

  post("/notifications/campaigns", "announce", (req) =>
    transaction(async (db) => {
      const c = parseCampaign(req);
      const [row] = await rows(
        db,
        "INSERT INTO announcement_campaigns(author_id,title,body,audience,send_email,send_device) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
        [req.user.id, c.title, c.body, JSON.stringify(c.audience), c.email, c.device]
      );
      await audit(db, req, "campaign_created", { target: row.id, details: { audience: c.audience.type } });
      return row;
    })
  );

  patch("/notifications/campaigns/:id", "announce", (req) =>
    transaction(async (db) => {
      const before = await campaign(db, req, { open: true });
      const c = parseCampaign(req);
      // An edited announcement is a draft again: whoever changes it must confirm the sending again.
      await db.query("UPDATE announcement_campaigns SET title=$2,body=$3,audience=$4,send_email=$5,send_device=$6,scheduled_at=NULL WHERE id=$1", [
        before.id, c.title, c.body, JSON.stringify(c.audience), c.email, c.device,
      ]);
      await audit(db, req, "campaign_updated", { target: before.id, details: { audience: c.audience.type } });
      return { id: before.id, status: "draft" };
    })
  );

  post("/notifications/campaigns/:id/send", "announce", (req) => transaction((db) => publish(db, req, uuid(req.params.id))));

  post("/notifications/campaigns/:id/schedule", "announce", (req) =>
    transaction(async (db) => {
      const c = await campaign(db, req, { open: true });
      const when = new Date(req.body.when);
      if (!(when.getTime() > Date.now())) fail("Choose a future time.");
      if (when.getTime() > Date.now() + 366 * 86_400_000) fail("Choose a time within one year.");
      await db.query("UPDATE announcement_campaigns SET scheduled_at=$2 WHERE id=$1", [c.id, when]);
      await audit(db, req, "campaign_scheduled", { target: c.id, details: { when } });
      return { id: c.id, scheduled_at: when };
    })
  );

  post("/notifications/campaigns/:id/cancel", "announce", (req) =>
    transaction(async (db) => {
      const c = await campaign(db, req, { open: true });
      await db.query("UPDATE announcement_campaigns SET cancelled_at=now() WHERE id=$1", [c.id]);
      await audit(db, req, "campaign_cancelled", { target: c.id });
      return { id: c.id };
    })
  );

  /** One sent announcement: totals, and per merchant what was read, mailed and shown on registers. */
  get("/notifications/campaigns/:id/recipients", "announce", async (req) => {
    const c = await campaign(pool, req);
    const select = `SELECT a.merchant_id,u."companyName" AS company,n.read_at,CASE WHEN NOT $2 THEN 'off' ELSE coalesce(n.data->>'mailStatus','pending') END AS email,
      (SELECT count(*) FROM announcement_devices x JOIN pos_device_tokens d ON d.id=x.device_token_id WHERE x.campaign_id=a.campaign_id AND d.merchant_id=a.merchant_id)::int AS devices,
      (SELECT count(x.acknowledged_at) FROM announcement_devices x JOIN pos_device_tokens d ON d.id=x.device_token_id WHERE x.campaign_id=a.campaign_id AND d.merchant_id=a.merchant_id)::int AS devices_shown
      FROM announcement_recipients a JOIN "user" u ON u.id=a.merchant_id LEFT JOIN notifications n ON n.id=a.notification_id WHERE a.campaign_id=$1`;
    const params = [c.id, c.send_email];
    const [totals] = await rows(
      pool,
      `SELECT count(*)::int AS recipients,count(read_at)::int AS read,count(*) FILTER (WHERE email='sent')::int AS emailed,count(*) FILTER (WHERE email IN ('failed','not_sent'))::int AS email_failed,
       coalesce(sum(devices),0)::int AS devices,coalesce(sum(devices_shown),0)::int AS devices_shown FROM (${select}) x`,
      params
    );
    return { campaign: c, totals, ...(await paged(pool, req, select, params, "lower(company), merchant_id")) };
  });

  get("/notifications/deliveries", "announce", (req) =>
    paged(
      pool,
      req,
      `SELECT x.*,u."companyName" AS company FROM (${DELIVERIES}) x JOIN "user" u ON u.id=x.merchant_id WHERE ($1='' OR x.status=$1) AND ($2='' OR x.channel=$2)`,
      [filterOption(req, "status", ["failed", "pending", "accepted", "delivered"]), filterOption(req, "channel", ["device", "browser", "email"])],
      "created_at DESC, id"
    )
  );

  post("/notifications/deliveries/:id/retry", "announce", (req) =>
    transaction(async (db) => {
      const id = uuid(req.params.id);
      const [push] = await rows(
        db,
        `UPDATE push_deliveries q SET next_attempt=now(),attempts=0,last_error=NULL FROM push_targets t
         WHERE t.id=q.target_id AND q.id=$1 AND q.topic IN ('ANNOUNCEMENTS','ALERTS') AND q.acknowledged_at IS NULL AND q.last_error IS NOT NULL RETURNING t.merchant_id`,
        [id]
      );
      // mailRetry lets a mail older than the normal 48-hour limit go out because someone asked for it.
      const [mail] = push
        ? []
        : await rows(
            db,
            `UPDATE notifications SET emailed_at=NULL,data=(data-'mailStatus')||'{"mailRetry":true}' WHERE id=$1 AND type='platform_notice' AND data->>'mail'='true'
             AND data->>'mailStatus' IN ('failed','not_sent') RETURNING merchant_id`,
            [id]
          );
      const found = push ?? mail ?? fail("Only a failed delivery can be retried.", 409);
      await audit(db, req, "delivery_retried", { merchant: found.merchant_id, target: id, details: { channel: push ? "push" : "email" } });
      return { queued: true };
    })
  );
}
