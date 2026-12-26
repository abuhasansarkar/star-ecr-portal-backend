import { ApiError } from "../utils/ApiError.js";
import { authenticateDeviceToken, DEVICE_TOKEN_PREFIX } from "../services/device.service.js";
import { resolveDeviceStaffSession } from "../services/branch.service.js";

const UUID = "[0-9a-fA-F-]{36}";

/**
 * Endpoints a paired POS device may call (paths relative to /api/v1). Everything else, such as
 * catalog edits, staff management, SAF-T export, settings or other registers' data, stays
 * reserved for the signed-in merchant in the portal.
 */
const DEVICE_ALLOWLIST = [
  ["GET", /^\/devices\/announcements$/],
  ["GET", /^\/devices\/(sync-events|sync-status)$/],
  ["POST", /^\/devices\/(push-token|sync-events\/ack|announcements\/ack)$/],
  ["DELETE", /^\/devices\/push-token$/],
  ["POST", /^\/devices\/logs$/],
  ["GET", /^\/devices\/me$/],
  ["GET", /^\/products$/],
  ["GET", /^\/products\/sync$/],
  // Scanner look-up by barcode (exact match, active products only).
  ["GET", /^\/products\/barcode\/[^/]+$/],
  ["GET", new RegExp(`^/products/${UUID}$`)],
  ["GET", /^\/categories$/],
  ["GET", /^\/taxes$/],
  ["GET", /^\/payment-methods$/],
  ["POST", /^\/registers\/heartbeat$/],
  ["GET", /^\/staff$/],
  ["GET", /^\/staff\/roles$/],
  ["POST", /^\/staff\/sessions\/login$/],
  ["POST", /^\/staff\/sessions\/logout$/],
  ["GET", /^\/shifts$/],
  ["POST", /^\/shifts\/open$/],
  ["POST", new RegExp(`^/shifts/${UUID}/close$`)],
  ["GET", new RegExp(`^/shifts/${UUID}/cash-movements$`)],
  ["POST", new RegExp(`^/shifts/${UUID}/cash-movements$`)],
  ["POST", /^\/transactions$/],
  ["GET", new RegExp(`^/transactions/${UUID}$`)],
  ["POST", new RegExp(`^/transactions/${UUID}/refund$`)],
  ["GET", new RegExp(`^/transactions/${UUID}/receipt$`)],
  ["POST", new RegExp(`^/transactions/${UUID}/receipt/email$`)],
  ["GET", /^\/payments\/config$/],
  ["POST", /^\/payments\/intents$/],
  ["GET", new RegExp(`^/payments/intents/${UUID}$`)],
  ["POST", new RegExp(`^/payments/intents/${UUID}/cancel$`)],
  ["GET", /^\/customers$/],
  ["POST", /^\/customers$/],
  ["GET", new RegExp(`^/customers/${UUID}$`)],
  // Give a reward / correct points from the till: needs a signed-in staff member with customerBalance.
  ["POST", new RegExp(`^/customers/${UUID}/points$`)],
  ["GET", /^\/loyalty\/settings$/],
  ["GET", /^\/reports\/x$/],
  ["POST", /^\/reports\/z$/],
  // Records the till signs itself (SKAT fiscal tables).
  ["GET", /^\/skat\/state$/],
  ["POST", /^\/skat\/(certificates|transactions|journal-events|z-reports)$/],
];

/**
 * Device calls that move money or points: a cashier must be signed in on this till
 * (staffSessionId), and the staff member is taken from that session, never from the request.
 */
const STAFF_SESSION_REQUIRED = [
  // Opening a drawer and closing the day are done by a signed-in cashier, like every cash operation.
  ["POST", /^\/shifts\/open$/],
  ["POST", /^\/reports\/z$/],
  ["POST", /^\/transactions$/],
  ["POST", new RegExp(`^/transactions/${UUID}/refund$`)],
  ["POST", new RegExp(`^/shifts/${UUID}/close$`)],
  ["POST", new RegExp(`^/shifts/${UUID}/cash-movements$`)],
  ["POST", new RegExp(`^/customers/${UUID}/points$`)],
];

/** Express also routes "/transactions/", so every rule below must see the path without trailing slashes. */
function normalizeDevicePath(path) {
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

function needsStaffSession(method, path) {
  return STAFF_SESSION_REQUIRED.some(([m, re]) => m === method && re.test(normalizeDevicePath(path)));
}

function isAllowedForDevice(method, path) {
  return DEVICE_ALLOWLIST.some(([m, re]) => m === method && re.test(normalizeDevicePath(path)));
}

function overrideQuery(req, values) {
  // Express 5 exposes req.query as a getter; shadow it on the request object.
  Object.defineProperty(req, "query", {
    value: { ...req.query, ...values },
    writable: true,
    configurable: true,
    enumerable: true,
  });
}

/** Pins every device request to the device's own register, whatever the client sent. */
function bindToRegister(req) {
  const { registerId, terminalId, branchId } = req.device;
  const path = normalizeDevicePath(req.path);
  if (req.method === "POST" && req.body && typeof req.body === "object") {
    if (/^\/registers\/heartbeat$/.test(path)) req.body.terminalId = terminalId;
    if (/^\/(transactions(\/[^/]+\/refund)?|staff\/sessions\/login|shifts\/open|reports\/z|payments\/intents)$/.test(path)) {
      req.body.deviceId = registerId;
    }
    // A till opens shifts in its own branch only.
    if (path === "/shifts/open" && branchId) req.body.branchId = branchId;
  }
  if (req.method === "GET" && /^\/reports\/x$/.test(path)) overrideQuery(req, { deviceId: registerId });
}

/**
 * Authenticates `Authorization: Bearer spd_...` device tokens. Requests without one fall through to
 * the normal cookie session checks unchanged.
 */
export async function deviceAuth(req, res, next) {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return next();
  const token = header.slice(7).trim();
  if (!token.startsWith(DEVICE_TOKEN_PREFIX)) return next();

  try {
    const ctx = await authenticateDeviceToken(token, req.ip);
    if (!ctx) return next(new ApiError(401, "Invalid or revoked device token. Pair the device again from the portal."));
    if (!isAllowedForDevice(req.method, req.path)) {
      return next(new ApiError(403, "This endpoint is not available to POS devices. Use the merchant portal."));
    }
    // A device acts for its merchant, but never with the merchant's admin rights.
    req.user = { ...ctx.merchant, role: "pos_device" };
    req.device = ctx.device;
    req.session = null;
    bindToRegister(req);
    if (needsStaffSession(req.method, req.path)) {
      if (!req.body || typeof req.body !== "object") req.body = {};
      const staff = await resolveDeviceStaffSession(ctx.merchant.id, ctx.device.registerId, req.body.staffSessionId);
      req.body.staffUserId = staff.staffUserId;
      req.body.staffSessionId = staff.staffSessionId;
      req.staffSession = staff;
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

/** For routes that only a paired register may call. */
export function requireDevice(req, res, next) {
  if (!req.device) return next(new ApiError(403, "Only a paired register can use this endpoint."));
  return next();
}

/** For routes that must only ever be used from the portal (rejects device tokens explicitly). */
export function rejectDevices(req, res, next) {
  if (req.device) return next(new ApiError(403, "This endpoint is not available to POS devices."));
  return next();
}
