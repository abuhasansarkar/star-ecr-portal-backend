import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'node:fs';
const db=new PGlite({extensions:{pgcrypto}});
for (const {tag} of JSON.parse(fs.readFileSync('drizzle/meta/_journal.json')).entries) {
  try {await db.exec(fs.readFileSync('drizzle/'+tag+'.sql','utf8'));}
  catch(e){console.log(tag,e.message);throw e;}
}
console.log('migrations passed');
import { startPush } from "../src/services/pushLive.js";
import { WebSocket } from "ws";
import { EventEmitter, once } from "node:events";
import assert from 'node:assert/strict';
import {dispatchPush} from '../src/services/pushWorker.js';
import {pool} from '../src/config/db.js';
import express from 'express';
import {deviceSyncRoutes,portalDeviceRoutes,notificationPushRoutes} from '../src/services/pushRoutes.js';
await db.exec(`INSERT INTO "user"(id,email,name) VALUES ('a','a@example.test','A'),('b','b@example.test','B');
INSERT INTO pos_registers(merchant_id,terminal_id,name) VALUES ('a','a','A'),('b','b','B');
INSERT INTO pos_device_tokens(merchant_id,register_id,token_hash,token_prefix)
SELECT merchant_id,id,merchant_id,'test' FROM pos_registers;`);
await db.exec(`BEGIN;
INSERT INTO taxes(merchant_id,name,rate_bps) VALUES ('a','test',2500);
ROLLBACK;`);
const rows=async sql=>(await db.query(sql)).rows;
assert.equal((await rows('SELECT * FROM push_deliveries')).length,0);
const [a,b]=await rows('SELECT id FROM pos_device_tokens ORDER BY merchant_id');
pool.query=async (sql,params)=>{
  const r=await db.query(sql,params);
  return {...r,rowCount:r.affectedRows ?? r.rows.length};
};
const app=express();
app.use(express.json(),(req,res,next)=>{
  const second=req.query.other==='yes';
  req.user={id:second?'b':'a'};
  req.device={tokenId:second?b.id:a.id};
  next();
});
deviceSyncRoutes(app);
portalDeviceRoutes(app);
notificationPushRoutes(app);
const server=app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
async function call(path,body) {
  const response=await fetch('http://127.0.0.1:'+server.address().port+path,
    body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
  assert.equal(response.status,200,path);
  return (await response.json()).data;
}
try {
const listener=new EventEmitter();
listener.connect=listener.query=listener.end=async()=>{};
const stop=startPush(server,{
  makeListener:()=>listener,
  authenticate:async()=>({merchant:{id:"a"},device:{tokenId:a.id,registerId:"register-a"}}),
  jobs:false
});
try {
  const socket=new WebSocket('ws://127.0.0.1:'+server.address().port+'/api/v1/devices/live',
    {headers:{Authorization:'Bearer spd_test'}});
  const signal=()=>once(socket,"message",{signal:AbortSignal.timeout(3000)}).then(([m])=>JSON.parse(m.toString()).action);
  assert.equal(await signal(),"SYNC_REQUIRED");
  const received=signal();
  listener.emit("notification",{payload:JSON.stringify({merchant:"a",topic:"CATALOG"})});
  assert.equal(await received,"SYNC_REQUIRED");
  const closed=once(socket,"close",{signal:AbortSignal.timeout(3000)});
  listener.emit("notification",{payload:JSON.stringify({revoke:a.id})});
  assert.equal((await closed)[0],1008);
  const stream=await fetch('http://127.0.0.1:'+server.address().port+'/stream',{signal:AbortSignal.timeout(3000)});
  const reader=stream.body.getReader();
  await reader.read();
  listener.emit("notification",{payload:JSON.stringify({merchant:"a",topic:"ALERTS"})});
  assert.match(new TextDecoder().decode((await reader.read()).value),/data: refresh/);
  await reader.cancel();
  console.log("WebSocket and SSE checks passed");
} finally { await stop(); }
  await call('/push-token',{token:'example-fcm-device-registration'});
  await db.exec("INSERT INTO taxes(merchant_id,name,rate_bps) VALUES ('a','vat',2500),('a','none',0)");
  assert.equal((await call('/sync-events?other=yes')).length,0);
  const events=await call('/sync-events');
  assert.equal(events.length,1);
  assert.equal(events[0].topic,'TAXES');
  const ack={eventIds:[events[0].id]};
  assert.equal((await call('/sync-events/ack?other=yes',ack)).updated,0);
  assert.equal(await dispatchPush(db,async()=>{throw Error('offline');},true,false),1);
  assert.equal((await call('/sync-status')).failures,1);
  assert.equal(await dispatchPush(db,async()=>{},true,false),0);
  await db.exec('UPDATE push_deliveries SET next_attempt=now()');
  assert.equal(await dispatchPush(db,async()=>{},true,false),1);
  assert.equal((await call('/sync-status')).pending,1);
  assert.equal((await call('/sync-events/ack',ack)).updated,1);
  assert.equal((await call('/sync-events/ack',ack)).updated,0);
  await call('/'+a.id+'/sync',{});
  assert.equal((await call('/sync-events'))[0].topic,'FULL_SYNC');
  assert.equal((await call('/'+a.id+'/sync-status')).pending,1);
  assert.equal((await call('/deliveries?deviceId='+a.id)).length,2);
  await db.exec("UPDATE pos_device_tokens SET revoked_at=now() WHERE merchant_id='a'");
  assert.equal((await rows('SELECT * FROM push_deliveries')).length,0);
  await db.exec(`INSERT INTO push_targets(merchant_id,endpoint,subscription) VALUES ('a','https://example.test','{}');
    INSERT INTO notifications(merchant_id,type,title) VALUES('a','low_stock','test')`);
  assert.equal(await dispatchPush(db,async()=>{},false,true),1);
  assert.equal((await call('/deliveries'))[0].topic,'ALERTS');
  console.log('Push integration checks passed');
} finally {
  server.close();
  await db.close();
  await pool.end();
}
