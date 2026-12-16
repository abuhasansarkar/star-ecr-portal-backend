import { pool } from "../../config/db.js";
import { env } from "../../config/env.js";
import { revokeDevice } from "../../services/device.service.js";
import { audit, transaction } from "../../services/platformPolicy.js";
import { getSettings } from "../../services/platformSettings.js";
import { fail, filter, filterOption, like, notifyMerchant, one, paged, reason, rows, uuid } from "./shared.js";

/**
 * One row per register with its current pairing. $1 is the number of minutes without a heartbeat before
 * a register counts as offline. "unknown" sync means nothing was ever confirmed, so it is not called healthy.
 */
export const REGISTERS = `SELECT x.*,
  CASE WHEN device_token IS NULL THEN 'unpaired' WHEN last_heartbeat_at IS NULL THEN 'never'
    WHEN last_heartbeat_at > now()-make_interval(mins=>$1::int) THEN 'online' ELSE 'offline' END AS connection,
  CASE WHEN device_token IS NULL THEN 'unpaired' WHEN failed>0 THEN 'failed' WHEN pending>0 THEN 'pending'
    WHEN last_sync IS NULL THEN 'unknown' ELSE 'synced' END AS sync
  FROM (SELECT r.id,r.merchant_id,u."companyName" AS company,r.branch_id,b.name AS branch,r.name,r.terminal_id,r.serial_number,r.model,r.app_version,
    r.last_heartbeat_at,r.last_synced_version,r.pending_queue_count,r.created_at,d.id AS device_token,d.created_at AS paired_at,
    coalesce(q.pending,0) AS pending,coalesce(q.failed,0) AS failed,q.last_sync,
    (SELECT max(z.period_end) FROM z_reports z WHERE z.device_id=r.id) AS last_z_report
    FROM pos_registers r JOIN "user" u ON u.id=r.merchant_id LEFT JOIN branches b ON b.id=r.branch_id
    LEFT JOIN LATERAL (SELECT t.id,t.created_at FROM pos_device_tokens t WHERE t.register_id=r.id AND t.revoked_at IS NULL ORDER BY t.created_at DESC LIMIT 1) d ON true
    LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE p.acknowledged_at IS NULL)::int AS pending,
      count(*) FILTER (WHERE p.acknowledged_at IS NULL AND p.last_error IS NOT NULL)::int AS failed, max(p.acknowledged_at) AS last_sync
      FROM push_targets t JOIN push_deliveries p ON p.target_id=t.id WHERE t.device_token_id=d.id) q ON true) x`;

const loadRegister = async (db, id) => one(db, `SELECT * FROM (${REGISTERS}) r WHERE id=$2`, [(await getSettings(db)).device_offline_minutes, uuid(id)]);

export function deviceRoutes(_admin, { get, post }) {
  get("/devices", "devices", async (req) => {
    const { device_offline_minutes: minutes } = await getSettings();
    const params = [
      minutes,
      like(filter(req, "q")),
      filter(req, "merchant"),
      filterOption(req, "connection", ["online", "offline", "never", "unpaired"]),
      filterOption(req, "sync", ["synced", "pending", "failed", "unknown", "unpaired"]),
      filter(req, "version", 40),
    ];
    return {
      ...(await paged(
        pool,
        req,
        `SELECT * FROM (${REGISTERS}) r WHERE concat_ws(' ',company,name,terminal_id,serial_number,id) ILIKE $2 AND ($3='' OR merchant_id=$3)
         AND ($4='' OR connection=$4) AND ($5='' OR sync=$5) AND ($6='' OR app_version=$6)`,
        params,
        "(connection='offline') DESC, last_heartbeat_at DESC NULLS LAST, id"
      )),
      offlineAfterMinutes: minutes,
      versions: (await rows(pool, "SELECT DISTINCT app_version FROM pos_registers WHERE app_version IS NOT NULL ORDER BY 1 DESC LIMIT 50")).map((r) => r.app_version),
    };
  });

  /** Every pairing there has been, newest first. */
  get("/devices/pairings", "devices", (req) =>
    paged(
      pool,
      req,
      `SELECT t.id,r.id AS register_id,r.name,r.terminal_id,r.serial_number,t.merchant_id,u."companyName" AS company,b.name AS branch,t.created_at AS paired_at,t.revoked_at,t.last_used_at
       FROM pos_device_tokens t JOIN pos_registers r ON r.id=t.register_id JOIN "user" u ON u.id=t.merchant_id LEFT JOIN branches b ON b.id=r.branch_id
       WHERE concat_ws(' ',u."companyName",r.name,r.terminal_id,r.serial_number) ILIKE $1`,
      [like(filter(req, "q"))],
      "coalesce(revoked_at,paired_at) DESC, id"
    )
  );

  get("/devices/:id", "devices", async (req) => ({
    ...(await loadRegister(pool, req.params.id)),
    payment_provider: env.PAYMENT_PROVIDER === "simulated" ? "not_connected" : "unverified",
  }));

  /** Every pairing of this register, and where the same hardware was paired before. */
  get("/devices/:id/history", "devices", async (req) => {
    const register = await loadRegister(pool, req.params.id);
    const pairings = await rows(
      pool,
      `SELECT t.id,r.id AS register_id,r.name,r.terminal_id,u."companyName" AS company,b.name AS branch,t.created_at AS paired_at,t.revoked_at,t.last_used_at
       FROM pos_device_tokens t JOIN pos_registers r ON r.id=t.register_id JOIN "user" u ON u.id=t.merchant_id LEFT JOIN branches b ON b.id=r.branch_id
       WHERE r.id=$1 OR ($2::text IS NOT NULL AND r.serial_number=$2) ORDER BY t.created_at DESC LIMIT 100`,
      [register.id, register.serial_number || null]
    );
    return { pairings };
  });

  get("/devices/:id/sync-status", "devices", async (req) => {
    const register = await loadRegister(pool, req.params.id);
    const deliveries = await rows(
      pool,
      `SELECT q.id,q.topic,q.created_at,q.attempts,q.last_error,q.provider_accepted_at,q.acknowledged_at FROM push_deliveries q
       JOIN push_targets t ON t.id=q.target_id WHERE t.device_token_id=$1 ORDER BY q.created_at DESC LIMIT 50`,
      [register.device_token]
    );
    return { sync: register.sync, pending: register.pending, failed: register.failed, last_sync: register.last_sync, deliveries };
  });

  post("/devices/:id/sync", "sync", (req) =>
    transaction(async (db) => {
      const register = await loadRegister(db, req.params.id);
      const target = register.device_token && (await rows(db, "SELECT id FROM push_targets WHERE device_token_id=$1", [register.device_token]))[0];
      if (!target) fail("This register has no active pairing.", 409);
      const queued = await one(db, "INSERT INTO push_deliveries(target_id,topic) VALUES($1,'FULL_SYNC') RETURNING id", [target.id]);
      await db.query("SELECT pg_notify('starpay_changes',$1)", [JSON.stringify({ merchant: register.merchant_id, device: register.device_token })]);
      await audit(db, req, "device_sync", { merchant: register.merchant_id, target: register.id });
      return { queued: true, eventId: queued.id };
    })
  );

  /**
   * revoke: ends the pairing. replace: ends it and asks the owner to pair the new hardware, which becomes
   * a new register. The old register keeps its receipts, reports and fiscal chain in both cases.
   */
  for (const action of ["revoke", "replace"]) {
    post(`/devices/:id/${action}`, "revoke", async (req) => {
      const why = reason(req);
      const register = await loadRegister(pool, req.params.id);
      if (!register.device_token) fail("This register has no active pairing.", 409);
      await revokeDevice(register.merchant_id, register.device_token, req.user.id);
      await audit(pool, req, `device_${action}`, { merchant: register.merchant_id, target: register.id, reason: why, details: { name: register.name, terminalId: register.terminal_id } });
      await notifyMerchant(
        pool,
        register.merchant_id,
        action === "replace" ? "Pair a replacement register" : "StarPay disconnected a register",
        action === "replace" ? `${register.name}: ${why} Create a pairing code under POS Devices and enter it on the new register.` : `${register.name}: ${why}`,
        "/dashboard/devices"
      );
      return { revoked: true, nextStep: action === "replace" ? "owner_pairs_replacement" : null };
    });
  }
}
