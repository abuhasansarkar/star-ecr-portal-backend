import { env } from "../config/env.js";

/**
 * Minimal structured logger. In production every line is one JSON object (easy to ship to any log
 * service and search by requestId); in development it prints a short readable line.
 */
export function log(level, message, fields = {}) {
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const write = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  if (env.NODE_ENV === "production") {
    write(JSON.stringify({ time: new Date().toISOString(), level, msg: message, ...clean }));
    return;
  }
  const { requestId, method, path, status, ms, ...rest } = clean;
  const head = method ? `${method} ${path} ${status} ${ms}ms` : message;
  const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : "";
  write(`[${level}] ${head}${requestId ? ` (${requestId.slice(0, 8)})` : ""}${extra}`);
}

/** Serializes an error for a log line without leaking it to clients. */
export function errorFields(err) {
  return {
    error: err?.message || String(err),
    code: err?.code || err?.cause?.code,
    stack: err?.stack?.split("\n").slice(0, 8).join("\n"),
  };
}
