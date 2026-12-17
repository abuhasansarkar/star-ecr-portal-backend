import { env } from "../config/env.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { disconnect, finishConnect, getOverview, listOptions, saveMapping, startConnect } from "../services/accounting/connection.js";
import { listZReportsForAccounting, sendZReport } from "../services/accounting/deliveries.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { errorFields, log } from "../utils/logger.js";

const actor = (req) => req.actor?.id || req.user.id;

/** Wraps `(req) => [data, message]` with the usual JSON envelope. Express 5 passes thrown errors on. */
const handle = (fn) => async (req, res) => {
  const [data, message] = await fn(req);
  return res.status(200).json(new ApiResponse(200, data, message));
};

export const handleOverview = handle(async (req) => [await getOverview(req.user.id), "e-conomic"]);
export const handleOptions = handle(async (req) => [await listOptions(req.user.id), "e-conomic accounts"]);
export const handleListZReports = handle(async (req) => [await listZReportsForAccounting(req.user.id, req.validated.query), "Z-reports"]);
export const handleConnect = handle(async (req) => [await startConnect(req.user.id, actor(req)), "Continue in e-conomic"]);
export const handleDisconnect = handle(async (req) => [await disconnect(req.user.id, actor(req)), "e-conomic disconnected"]);
export const handleSaveMapping = handle(async (req) => [await saveMapping(req.user.id, req.validated.body, actor(req)), "Accounts saved"]);
export const handleSend = handle(async (req) => [await sendZReport(req.user.id, req.validated.params.id, actor(req)), "Z-report sent to e-conomic"]);

/** Runs a middleware and turns next(error) or a throw into a rejected promise. */
const run = (middleware, req, res) =>
  new Promise((resolve, reject) => {
    Promise.resolve(middleware(req, res, (error) => (error ? reject(error) : resolve()))).catch(reject);
  });

/**
 * e-conomic sends the browser here with ?token=... after access was given. It is a page visit, so every
 * outcome is a redirect back to the portal, and the token never reaches the portal's address bar.
 */
export async function handleCallback(req, res) {
  let outcome = "connected";
  try {
    await run(requireAuth, req, res);
    await run(requireCompletedMerchant, req, res);
    const token = req.query.token;
    if (typeof token !== "string" || !/^[\w-]{10,200}$/.test(token)) throw new ApiError(400, "No token from e-conomic.");
    await finishConnect(req.user.id, actor(req), token);
  } catch (error) {
    const status = error?.statusCode ?? 500;
    outcome = status === 401 ? "signin" : "failed";
    log(status >= 500 ? "error" : "warn", "Connecting e-conomic failed", { requestId: req.id, ...(status >= 500 ? errorFields(error) : { error: error.message }) });
  }
  res.setHeader("Cache-Control", "no-store");
  return res.redirect(303, `${env.CLIENT_URL}/dashboard/accounting?economic=${outcome}`);
}
