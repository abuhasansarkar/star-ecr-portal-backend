import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { log } from "../utils/logger.js";

const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Gives every request an id (kept from a proxy's X-Request-Id when it looks safe), returns it in
 * the X-Request-Id response header so support can find the log line, and writes one access-log
 * line when the response is finished. Only the path is logged: query strings can hold emails,
 * tokens or invitation codes.
 */
export function requestLog(req, res, next) {
  const incoming = req.get("x-request-id");
  req.id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", req.id);

  if (!env.LOG_REQUESTS) return next();
  const started = process.hrtime.bigint();
  res.on("finish", () => {
    const path = req.originalUrl.split("?")[0];
    if (path === "/api/v1/health" && res.statusCode < 400) return; // load-balancer probes
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    log(res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info", "request", {
      requestId: req.id,
      method: req.method,
      path,
      status: res.statusCode,
      ms: Math.round(ms * 10) / 10,
      ip: req.ip,
      merchantId: req.user?.id,
      actorId: req.actor && req.actor.id !== req.user?.id ? req.actor.id : undefined,
      device: req.device ? true : undefined,
    });
  });
  next();
}
