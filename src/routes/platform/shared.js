import { pool } from "../../config/db.js";
import { platformOnly } from "../../services/platformPolicy.js";
import { ApiError } from "../../utils/ApiError.js";
import { ApiResponse } from "../../utils/ApiResponse.js";

export const fail = (message, status = 400) => {
  throw new ApiError(status, message);
};

/** A required, trimmed text value. */
export function text(raw, max = 200, message = "Enter a valid value.") {
  if (typeof raw !== "string" || !raw.trim() || raw.trim().length > max) fail(message);
  return raw.trim();
}
export const optionalText = (raw, max = 200) => (raw === undefined || raw === null || raw === "" ? null : text(raw, max));
export function option(raw, options) {
  if (!options.includes(raw)) fail("Invalid selection.");
  return raw;
}
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function uuid(raw) {
  if (typeof raw !== "string" || !UUID.test(raw)) fail("Record not found.", 404);
  return raw;
}
export const reason = (req) => text(req.body?.reason, 500, "Give a reason for this change.");
/** Query-string filter: one plain string, never an array or object. */
export const filter = (req, name, max = 100) => (typeof req.query[name] === "string" ? req.query[name].trim().slice(0, max) : "");
export const filterOption = (req, name, options) => {
  const value = filter(req, name);
  return value ? option(value, options) : "";
};
/** "%text%" for ILIKE with the user's own wildcards taken literally. */
export const like = (value) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;

export const rows = async (db, sql, params = []) => (await db.query(sql, params)).rows;
export const maybeOne = async (db, sql, params) => (await rows(db, sql, params))[0] ?? null;
export const one = async (db, sql, params) => (await maybeOne(db, sql, params)) ?? fail("Record not found.", 404);
export const has = (req, permission) => Boolean(req.platform?.permissions.includes(permission));

/**
 * Server-side pagination: runs `select` as a page of `{items,total,page,limit}`.
 * `select` must not contain LIMIT; `order` is written by us, never by the client.
 */
export async function paged(db, req, select, params, order) {
  const limit = Math.min(100, Math.max(10, Math.trunc(Number(req.query.limit)) || 25));
  const page = Math.min(100_000, Math.max(1, Math.trunc(Number(req.query.page)) || 1));
  const n = params.length;
  const [{ total }] = await rows(db, `SELECT count(*)::int AS total FROM (${select}) counted`, params);
  const items = total ? await rows(db, `SELECT * FROM (${select}) listed ORDER BY ${order} LIMIT $${n + 1} OFFSET $${n + 2}`, [...params, limit, (page - 1) * limit]) : [];
  return { items, total, page, limit };
}

export const handle = (fn) => async (req, res) => res.json(new ApiResponse(200, await fn(req)));

/** `get("/path", "permission", fn)` helpers bound to one router. */
export function endpoints(router) {
  const on = (method) => (path, permission, fn) => router[method](path, platformOnly(permission), handle(fn));
  return { get: on("get"), post: on("post"), patch: on("patch") };
}

export const notifyMerchant = (db, merchant, title, body, link = "/dashboard/support") =>
  db.query("INSERT INTO notifications(merchant_id,type,title,body,link) VALUES($1,'support_notice',$2,$3,$4)", [merchant, title.slice(0, 200), body, link]);

export const lockMerchant = (db, id) => db.query("SELECT pg_advisory_xact_lock(hashtext('platform:' || $1::text))", [id]);

/** Start/end of a reporting period in Danish time, from `from`/`to` (YYYY-MM-DD). Default: the last 30 days. */
export async function period(req, db = pool) {
  const day = (name) => {
    const value = filter(req, name);
    if (!value) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) fail("Use dates as YYYY-MM-DD.");
    return value;
  };
  const from = day("from");
  const to = day("to");
  const range = await one(
    db,
    `WITH d AS (
       SELECT coalesce($2::date, (now() AT TIME ZONE 'Europe/Copenhagen')::date) AS last_day
     ), r AS (SELECT coalesce($1::date, last_day - 29) AS first_day, last_day FROM d)
     SELECT first_day::text AS "from", last_day::text AS "to", (last_day - first_day + 1)::int AS days,
       first_day::timestamp AT TIME ZONE 'Europe/Copenhagen' AS start,
       (last_day + 1)::timestamp AT TIME ZONE 'Europe/Copenhagen' AS "end" FROM r`,
    [from, to]
  );
  if (range.days < 1) fail("The start date must be before the end date.");
  if (range.days > 1100) fail("Choose a period of up to three years.");
  return { ...range, bucket: range.days > 62 ? "month" : "day" };
}
