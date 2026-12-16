import { z } from "zod";
import { pool } from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { requireDevice } from "../middlewares/device.middleware.js";
import { vapid, fcmEnabled } from "./pushWorker.js";
import { portalStream } from "./pushLive.js";

const ok=(res,data)=>res.json(new ApiResponse(200,data));
function parse(schema,value) {
  const result=schema.safeParse(value);
  if(!result.success) throw new ApiError(400,"Invalid notification request.");
  return result.data;
}
const uuid=z.string().uuid();
const statusSql=`SELECT t.device_token_id AS "deviceId", t.fcm_token IS NOT NULL AS registered,
  count(q.id) FILTER(WHERE q.acknowledged_at IS NULL)::int AS pending,
  max(q.acknowledged_at) AS "lastSync", max(q.provider_accepted_at) AS "lastAccepted",
  count(q.id) FILTER(WHERE q.last_error IS NOT NULL AND q.acknowledged_at IS NULL)::int AS failures
  FROM push_targets t LEFT JOIN push_deliveries q ON q.target_id=t.id
  WHERE t.merchant_id=$1 AND t.device_token_id=$2 GROUP BY t.id`;
async function status(req,res,id) {
  const {rows}=await pool.query(statusSql,[req.user.id,id]);
  if (!rows.length) throw new ApiError(404,"No active pairing.");
  return ok(res,{...rows[0],fcmEnabled:fcmEnabled()});
}
/** Announcements for one register ($1 merchant, $2 device token). Those sent to chosen registers reach only them. */
const inbox=`SELECT c.id,c.title,c.body,c.sent_at,d.acknowledged_at FROM announcement_campaigns c
  JOIN announcement_recipients a ON a.campaign_id=c.id AND a.merchant_id=$1
  LEFT JOIN announcement_devices d ON d.campaign_id=c.id AND d.device_token_id=$2
  WHERE c.send_device AND c.sent_at IS NOT NULL
    AND (d.campaign_id IS NOT NULL OR c.audience->>'type' IN ('active','merchants','trial','expiring'))`;
export function deviceSyncRoutes(router) {
  router.get("/announcements",requireDevice,async(req,res)=>{
    const {rows}=await pool.query(`${inbox} ORDER BY c.sent_at DESC LIMIT 100`,[req.user.id,req.device.tokenId]);
    return ok(res,rows);
  });
  // The register confirms that the announcement was shown. Safe to repeat: the first time is kept.
  router.post("/announcements/ack",requireDevice,async(req,res)=>{
    const ids=parse(z.array(uuid).min(1).max(100),req.body?.announcementIds);
    const result=await pool.query(`INSERT INTO announcement_devices(campaign_id,device_token_id,acknowledged_at)
      SELECT i.id,$2,now() FROM (${inbox}) i WHERE i.id=ANY($3::uuid[]) AND i.acknowledged_at IS NULL
      ON CONFLICT(campaign_id,device_token_id) DO UPDATE SET acknowledged_at=coalesce(announcement_devices.acknowledged_at,excluded.acknowledged_at)`,
      [req.user.id,req.device.tokenId,ids]);
    return ok(res,{updated:result.rowCount});
  });
  router.post("/push-token",requireDevice,async(req,res)=>{
    const token=parse(z.string().trim().min(20).max(4096),req.body?.token);
    const values=[req.user.id,req.device.tokenId,token];
    const result=await pool.query(`UPDATE push_targets SET fcm_token=$3
      WHERE merchant_id=$1 AND device_token_id=$2 RETURNING id`,values);
    if(!result.rowCount) throw new ApiError(409,"Device pairing inactive.");
    await pool.query(`UPDATE push_deliveries SET next_attempt=now(), attempts=0,last_error=NULL
      WHERE target_id=$1 AND acknowledged_at IS NULL AND last_error='subscription_expired'`,[result.rows[0].id]);
    return ok(res,{registered:true,fcmEnabled:fcmEnabled()});
  });
  router.delete("/push-token",requireDevice,async(req,res)=>{
    await pool.query("UPDATE push_targets SET fcm_token=NULL WHERE merchant_id=$1 AND device_token_id=$2",
      [req.user.id,req.device.tokenId]);
    return ok(res,{registered:false});
  });
  router.get("/sync-status",requireDevice,(req,res)=>status(req,res,req.device.tokenId));
  router.get("/sync-events",requireDevice,async(req,res)=>{
    const {rows}=await pool.query(`SELECT q.id,q.topic,q.created_at AS "createdAt"
      FROM push_deliveries q JOIN push_targets t ON t.id=q.target_id
      WHERE t.merchant_id=$1 AND t.device_token_id=$2 AND q.acknowledged_at IS NULL
      ORDER BY q.created_at,q.id LIMIT 100`,[req.user.id,req.device.tokenId]);
    return ok(res,rows);
  });
  router.post("/sync-events/ack",requireDevice,async(req,res)=>{
    const ids=parse(z.array(uuid).min(1).max(100),req.body?.eventIds);
    const result=await pool.query(`UPDATE push_deliveries q SET acknowledged_at=now(), next_attempt=NULL
      FROM push_targets t WHERE t.id=q.target_id AND t.merchant_id=$1 AND t.device_token_id=$2
      AND q.id=ANY($3::uuid[]) AND q.acknowledged_at IS NULL`,[req.user.id,req.device.tokenId,ids]);
    return ok(res,{updated:result.rowCount});
  });
}
export function portalDeviceRoutes(router) {
  router.get("/:id/sync-status",(req,res)=>status(req,res,parse(uuid,req.params.id)));
  router.post("/:id/sync",async(req,res)=>{
    const {rows}=await pool.query(`WITH queued AS (
      INSERT INTO push_deliveries(target_id,topic)
      SELECT id,'FULL_SYNC' FROM push_targets WHERE merchant_id=$1 AND device_token_id=$2 RETURNING id)
      SELECT id, pg_notify('starpay_changes', json_build_object('merchant',$1::text,'device',$2::uuid)::text) FROM queued`,
      [req.user.id,parse(uuid,req.params.id)]);
    if(!rows.length) throw new ApiError(404,"No active pairing.");
    return ok(res,{eventId:rows[0].id});
  });
}
const endpoint=z.string().url().max(4096).refine(s=>{
  const url=new URL(s);
  return url.protocol==="https:" && !url.port && !url.username && !url.password &&
    (["fcm.googleapis.com","updates.push.services.mozilla.com","web.push.apple.com","push.services.mozilla.com"].includes(url.hostname)
      || url.hostname.endsWith(".notify.windows.com") || url.hostname.endsWith(".push.apple.com"));
});
export function notificationPushRoutes(router) {
  router.get("/stream",portalStream);
  router.get("/preferences",async(req,res)=>{
    const {rows}=await pool.query("SELECT count(*)::int AS count FROM push_targets WHERE merchant_id=$1 AND endpoint IS NOT NULL",[req.user.id]);
    return ok(res,{webPushPublicKey:vapid()?.publicKey || null,subscriptions:rows[0].count});
  });
  router.post("/preferences",async(req,res)=>{
    const url=parse(endpoint,req.body?.endpoint);
    if(req.body.enabled===false){
      await pool.query("DELETE FROM push_targets WHERE merchant_id=$1 AND endpoint=$2",[req.user.id,url]);
      return ok(res,{enabled:false});
    }
    if(!vapid()) throw new ApiError(503,"Browser push is not configured.");
    const key=z.string().regex(/^[A-Za-z0-9_-]+$/).max(256);
    const keys=parse(z.object({auth:key,p256dh:key}),req.body.keys);
    const result=await pool.query(`INSERT INTO push_targets(merchant_id,endpoint,subscription) VALUES ($1,$2,$3)
      ON CONFLICT(endpoint) DO UPDATE SET subscription=EXCLUDED.subscription
      WHERE push_targets.merchant_id=EXCLUDED.merchant_id`,[req.user.id,url,{endpoint:url,keys}]);
    if(!result.rowCount) throw new ApiError(409,"Unsubscribe from the previous account first.");
    return ok(res,{enabled:true});
  });
  router.get("/deliveries",async(req,res)=>{
    const id=req.query.deviceId ? parse(uuid,req.query.deviceId) : null;
    const {rows}=await pool.query(`SELECT q.id,t.device_token_id AS "deviceId",q.topic,q.attempts,
      q.created_at AS "createdAt",q.provider_accepted_at AS "acceptedAt",q.acknowledged_at AS "syncedAt",
      q.last_error AS "lastError",q.next_attempt AS "nextAttempt"
      FROM push_deliveries q JOIN push_targets t ON t.id=q.target_id
      WHERE t.merchant_id=$1 AND ($2::uuid IS NULL OR t.device_token_id=$2)
      ORDER BY q.created_at DESC LIMIT 50`,[req.user.id,id]);
    return ok(res,rows);
  });
}
