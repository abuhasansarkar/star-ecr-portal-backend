import pg from "pg";
import { WebSocketServer } from "ws";
import { pool } from "../config/db.js";
import { env } from "../config/env.js";
import { authenticateDeviceToken } from "./device.service.js";
import { dispatchPush } from "./pushWorker.js";

const portals = new Set();
let deviceSockets = null;
/** Open connections on this API instance (other instances have their own). */
export const liveConnections = () => ({ devices: deviceSockets?.size ?? 0, portals: portals.size, listening: deviceSockets !== null });
export function portalStream(req,res) {
  res.set({"Content-Type":"text/event-stream","Cache-Control":"no-cache, no-transform","X-Accel-Buffering":"no"});
  res.write(": connected\n\n");
  const entry = {merchant:req.user.id,res};
  portals.add(entry);
  const heartbeat = setInterval(()=>res.write(": ping\n\n"),20000);
  const renew = setTimeout(()=>res.end(), 300000);
  res.on("close",()=>{ portals.delete(entry); clearInterval(heartbeat); clearTimeout(renew); });
}

export function startPush(server, {
  makeListener = () => new pg.Client(pool.options),
  authenticate = authenticateDeviceToken,
  jobs = env.JOBS_ENABLED
} = {}) {
  const ws = new WebSocketServer({noServer:true,maxPayload:1024});
  deviceSockets = ws.clients;
  server.on("upgrade",async (req,socket,head)=>{
    socket.on("error",()=>socket.destroy());
    if (req.url !== "/api/v1/devices/live") return socket.destroy();
    try {
      const header = req.headers.authorization || "";
      if (!header.startsWith("Bearer spd_")) return socket.destroy();
      const ctx = await authenticate(header.slice(7));
      if (!ctx || socket.destroyed) return socket.destroy();
      ws.handleUpgrade(req,socket,head,client=>{
        client.ctx=ctx;
        client.alive=true;
        client.on("pong",()=>{client.alive=true;});
        client.on("error",()=>client.terminate());
        client.send('{"action":"SYNC_REQUIRED"}');
      });
    } catch { socket.destroy(); }
  });
  function notify({merchant,register,revoke,topic,device}) {
    if (topic==="ALERTS") {
      for (const p of portals) if (p.merchant===merchant) p.res.write("data: refresh\n\n");
      return;
    }
    for (const c of ws.clients) {
      if (!c.ctx) continue;
      if (revoke===c.ctx.device.tokenId) c.close(1008);
      else if (merchant===c.ctx.merchant.id && (!register || register===c.ctx.device.registerId)
        && (!device || device===c.ctx.device.tokenId) && c.readyState===1) c.send('{"action":"SYNC_REQUIRED"}');
    }
  }
  let stopped=false, listener, reconnect, running;
  async function listen() {
    const client = listener = makeListener();
    client.on("error",()=>client.end().catch(()=>{}));
    client.on("end",()=>{
      if (!stopped) reconnect=setTimeout(listen,5000);
    });
    client.on("notification",msg=>{
      try { notify(JSON.parse(msg.payload)); } catch { console.warn("Invalid push notification event"); }
    });
    try {
      await client.connect();
      await client.query("LISTEN starpay_changes");
      for (const c of ws.clients) c.close(1012);
    } catch { await client.end().catch(()=>{}); }
  }
  void listen();
  const ping=setInterval(()=>{
    for(const c of ws.clients) {
      if (!c.alive) c.terminate();
      else { c.alive=false; c.ping(); }
    }
  },30000);
  const worker=setInterval(()=>{
    if (jobs && !running) {
      running=dispatchPush().catch(()=>console.error("Push delivery batch failed")).finally(()=>{running=null;});
    }
  },5000);
  return async ()=>{
    stopped=true;
    deviceSockets=null;
    clearInterval(worker); clearInterval(ping); clearTimeout(reconnect);
    for (const p of portals) p.res.end();
    for (const c of ws.clients) c.terminate();
    ws.close();
    await listener.end().catch(()=>{});
    await running;
  };
}
