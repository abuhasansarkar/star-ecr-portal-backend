import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { sendNotification } from "web-push";
import { pool } from "../config/db.js";

export const vapid = () => {
  const {WEB_PUSH_SUBJECT:subject, WEB_PUSH_PUBLIC_KEY:publicKey, WEB_PUSH_PRIVATE_KEY:privateKey} = process.env;
  return subject && publicKey && privateKey ? {subject,publicKey,privateKey} : null;
};
export const fcmEnabled = () => process.env.FCM_ENABLED === "true";
let firebase;

async function deliver(row) {
  if (row.device_token_id) {
    firebase ??= initializeApp({credential:applicationDefault()}, "starpay-ecr");
    await getMessaging(firebase).send({
      token:row.fcm_token, data:{action:"SYNC_REQUIRED"},
      android:{collapseKey:"starpay-sync",ttl:3600000}
    });
  } else {
    await sendNotification(row.subscription, JSON.stringify({action:"ALERTS"}), {
      vapidDetails:vapid(), TTL:3600, timeout:10000
    });
  }
}

export async function dispatchPush(db=pool, send=deliver, fcm=fcmEnabled(), web=!!vapid()) {
  if (!fcm && !web) return 0;
  const {rows} = await db.query(`
    WITH due AS (
      SELECT q.id FROM push_deliveries q JOIN push_targets t ON t.id=q.target_id
      WHERE q.next_attempt<=now() AND q.acknowledged_at IS NULL
        AND (($1 AND t.fcm_token IS NOT NULL) OR ($2 AND t.endpoint IS NOT NULL))
      ORDER BY q.next_attempt LIMIT 10 FOR UPDATE OF q SKIP LOCKED
    )
    UPDATE push_deliveries q SET attempts=q.attempts+1, next_attempt=now()+interval '2 minutes'
    FROM due,push_targets t WHERE q.id=due.id AND t.id=q.target_id
    RETURNING q.id,q.attempts,q.target_id,t.device_token_id,t.fcm_token,t.subscription`, [fcm,web]);
  await Promise.all(rows.map(async row => {
    try {
      await send(row);
    } catch (error) {
      const expired = row.device_token_id
        ? ["messaging/registration-token-not-registered","messaging/invalid-registration-token"].includes(error.code)
        : [404,410].includes(error.statusCode);
      if (expired && row.device_token_id) {
        await db.query("UPDATE push_targets SET fcm_token=NULL WHERE id=$1 AND fcm_token=$2",[row.target_id,row.fcm_token]);
      } else if (expired) {
        await db.query("DELETE FROM push_targets WHERE id=$1 AND subscription=$2::jsonb",[row.target_id,JSON.stringify(row.subscription)]);
      }
      await db.query(`UPDATE push_deliveries SET last_error=$2,
        next_attempt=CASE WHEN attempts>=6 THEN NULL ELSE now()+make_interval(secs=>$3) END
        WHERE id=$1 AND attempts=$4 AND acknowledged_at IS NULL`,
        [row.id, expired ? "subscription_expired" : "delivery_failed", 15*2**Math.min(row.attempts-1,6),row.attempts]);
      return;
    }
    await db.query(`UPDATE push_deliveries SET provider_accepted_at=now(), next_attempt=NULL,last_error=NULL
      WHERE id=$1 AND attempts=$2`,[row.id,row.attempts]);
  }));
  return rows.length;
}
