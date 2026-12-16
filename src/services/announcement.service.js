import { pool } from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { errorFields, log } from "../utils/logger.js";
import { audit, transaction } from "./platformPolicy.js";
import { getSettings } from "./platformSettings.js";

/** Audiences picked by hand. Admins may only use these; the rest reach every matching merchant. */
export const SELECTED_AUDIENCES = ["merchants", "branches", "devices"];
export const AUDIENCES = [...SELECTED_AUDIENCES, "active", "trial", "expiring", "offline", "app_version"];
/** Audiences that address single registers instead of every register a merchant has. */
export const DEVICE_AUDIENCES = ["branches", "devices", "offline", "app_version"];

const OPEN_ACCOUNT = "coalesce(s.status,'active')<>'closed'";
const OPERATING = `u."cvrVerifiedAt" IS NOT NULL AND coalesce(s.status,'active')='active'`;
// $1 ids, $2 app version, $3 offline minutes, $4 days before a subscription or trial ends.
const DEVICE_MATCH = {
  branches: "r.branch_id::text=ANY($1)",
  devices: "r.id::text=ANY($1)",
  offline: "r.last_heartbeat_at<now()-make_interval(mins=>$3::int)",
  app_version: "r.app_version=$2",
};
const pairedRegister = (match) => `SELECT d.id,d.merchant_id FROM pos_device_tokens d JOIN pos_registers r ON r.id=d.register_id WHERE d.revoked_at IS NULL AND ${match}`;
const MERCHANT_MATCH = {
  active: OPERATING,
  merchants: `u.id=ANY($1) AND ${OPEN_ACCOUNT}`,
  trial: `b.status='trialing' AND ${OPERATING}`,
  expiring: `((b.status='trialing' AND b.trial_ends_at<now()+make_interval(days=>$4::int)) OR (b.cancel_at_period_end AND b.current_period_end<now()+make_interval(days=>$4::int))) AND ${OPERATING}`,
  branches: `EXISTS(SELECT 1 FROM branches x WHERE x.merchant_id=u.id AND x.id::text=ANY($1)) AND ${OPEN_ACCOUNT}`,
  devices: `EXISTS(SELECT 1 FROM pos_registers x WHERE x.merchant_id=u.id AND x.id::text=ANY($1)) AND ${OPEN_ACCOUNT}`,
  offline: `EXISTS(SELECT 1 FROM (${pairedRegister(DEVICE_MATCH.offline)}) x WHERE x.merchant_id=u.id) AND ${OPERATING}`,
  app_version: `EXISTS(SELECT 1 FROM (${pairedRegister(DEVICE_MATCH.app_version)}) x WHERE x.merchant_id=u.id) AND ${OPERATING}`,
};

/** Who an audience means right now: merchants, and the paired registers the device channel reaches. */
export async function resolveAudience(db, audience) {
  const settings = await getSettings(db);
  const all = [audience.ids ?? [], audience.version ?? null, settings.device_offline_minutes, settings.trial_expiring_days];
  // Every parameter is mentioned once, so PostgreSQL can type those a given audience does not use.
  const typed = "$1::text[] IS NOT NULL AND ($2::text IS NULL OR true) AND $3::int>0 AND $4::int>0";
  const { rows: merchants } = await db.query(
    `SELECT u.id,u."companyName" AS company FROM "user" u LEFT JOIN merchant_account_status s ON s.merchant_id=u.id LEFT JOIN subscriptions b ON b.merchant_id=u.id
     WHERE u.role='merchant' AND ${typed} AND ${MERCHANT_MATCH[audience.type]} ORDER BY lower(u."companyName"),u.id`,
    all
  );
  const { rows: devices } = await db.query(`SELECT * FROM (${pairedRegister(`${typed} AND ${DEVICE_MATCH[audience.type] ?? "true"}`)}) d WHERE d.merchant_id=ANY($5)`, [...all, merchants.map((m) => m.id)]);
  return { merchants, devices };
}

/** A campaign's author may still send it: Super Admins any, Admins their own hand-picked ones. */
export const maySend = (platform, userId, campaign) =>
  platform.role === "super_admin" || (platform.role === "admin" && campaign.author_id === userId && SELECTED_AUDIENCES.includes(campaign.audience.type));

/** Sends a draft (or, from the scheduler, a due campaign) exactly once. Runs inside the caller's transaction. */
export async function publish(db, req, id, { scheduled = false } = {}) {
  const { rows: [campaign] } = await db.query(
    `SELECT * FROM announcement_campaigns WHERE id=$1 AND sent_at IS NULL AND cancelled_at IS NULL AND (NOT $2 OR scheduled_at<=now()) FOR UPDATE`,
    [id, scheduled]
  );
  if (!campaign) {
    if (scheduled) return null;
    throw new ApiError(404, "This announcement was already sent or cancelled.");
  }
  if (!maySend(req.platform, req.user.id, campaign)) throw new ApiError(403, "Your platform role does not include this action.");
  const { merchants, devices } = await resolveAudience(db, campaign.audience);
  if (!merchants.length && !scheduled) throw new ApiError(409, "Nobody matches this audience right now.");
  // Inserting the notification also queues browser push for owners who switched it on (database trigger).
  await db.query(
    `WITH sent AS (
       INSERT INTO notifications(merchant_id,type,title,body,link,data)
       SELECT m,'platform_notice',$1,$2,'/dashboard',jsonb_build_object('campaignId',$4::uuid,'mail',$5::boolean) FROM unnest($3::text[]) m RETURNING id,merchant_id)
     INSERT INTO announcement_recipients(campaign_id,merchant_id,notification_id) SELECT $4,merchant_id,id FROM sent`,
    [campaign.title, campaign.body, merchants.map((m) => m.id), id, campaign.send_email]
  );
  if (campaign.send_device && devices.length) {
    const tokens = devices.map((d) => d.id);
    await db.query("INSERT INTO announcement_devices(campaign_id,device_token_id) SELECT $1,unnest($2::uuid[])", [id, tokens]);
    await db.query(
      "INSERT INTO push_deliveries(target_id,topic) SELECT id,'ANNOUNCEMENTS' FROM push_targets WHERE device_token_id=ANY($1::uuid[]) ORDER BY id ON CONFLICT DO NOTHING",
      [tokens]
    );
    // Wakes connected registers at once; the others find the announcement through push or their next poll.
    await db.query(
      "SELECT pg_notify('starpay_changes',json_build_object('merchant',merchant_id,'device',id,'topic','ANNOUNCEMENTS')::text) FROM pos_device_tokens WHERE id=ANY($1::uuid[])",
      [tokens]
    );
  }
  await db.query("UPDATE announcement_campaigns SET sent_at=now(),recipient_count=$2 WHERE id=$1", [id, merchants.length]);
  const count = { recipients: merchants.length, devices: campaign.send_device ? devices.length : 0 };
  await audit(db, req, "campaign_sent", { target: id, details: { ...count, audience: campaign.audience.type } });
  return count;
}

/** Sends scheduled campaigns that are due. One failing campaign never holds back the rest. */
export async function sendDueCampaigns() {
  const { rows } = await pool.query("SELECT id FROM announcement_campaigns WHERE scheduled_at<=now() AND sent_at IS NULL AND cancelled_at IS NULL ORDER BY scheduled_at LIMIT 10");
  let failed = 0;
  for (const { id } of rows) {
    await transaction(async (db) => {
      const { rows: [author] } = await db.query(
        `SELECT c.author_id,c.audience,p.role FROM announcement_campaigns c LEFT JOIN platform_members p ON p.user_id=c.author_id AND p.active
           AND EXISTS(SELECT 1 FROM "user" u WHERE u.id=p.user_id AND u.role='admin' AND u."twoFactorEnabled" AND u."emailVerified") WHERE c.id=$1`,
        [id]
      );
      const req = { user: { id: author.author_id }, platform: { role: author.role } };
      // The author has lost access since scheduling it: withdraw instead of sending in their name.
      if (!maySend(req.platform, author.author_id, author)) {
        await db.query("UPDATE announcement_campaigns SET cancelled_at=now() WHERE id=$1 AND sent_at IS NULL", [id]);
        await audit(db, { user: req.user, platform: { role: "scheduler" } }, "campaign_cancelled", { target: id, reason: "The author no longer has access." });
        return;
      }
      await publish(db, req, id, { scheduled: true });
    }).catch((error) => {
      failed++;
      log("warn", "Scheduled announcement failed", { campaignId: id, ...errorFields(error) });
    });
  }
  return { due: rows.length, failed };
}
