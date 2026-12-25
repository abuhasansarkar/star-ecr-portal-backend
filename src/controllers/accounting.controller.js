import { env } from "../config/env.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import {
  PROVIDERS,
  chooseDineroOrganization,
  disconnect,
  finishConnect,
  finishDineroConnect,
  getOverview,
  listOptions,
  saveMapping,
  saveSettings,
  startConnect,
} from "../services/accounting/connection.js";
import {
  bilagFor,
  confirmDelivery,
  confirmSent,
  deleteDraftAndResend,
  listInventoryDaysForAccounting,
  listZReportsForAccounting,
  resolveClosedPeriod,
  reverseDelivery,
  sendInventoryDay,
  sendZReport,
} from "../services/accounting/deliveries.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { errorFields, log } from "../utils/logger.js";

const actor = (req) => req.actor?.id || req.user.id;
/** Set by the route: "economic" or "dinero". */
const provider = (req) => req.accountingProvider;
const label = (req) => PROVIDERS[provider(req)].label;

/** Wraps `(req) => [data, message]` with the usual JSON envelope. Express 5 passes thrown errors on. */
const handle = (fn) => async (req, res) => {
  const [data, message] = await fn(req);
  return res.status(200).json(new ApiResponse(200, data, message));
};

export const handleOverview = handle(async (req) => [await getOverview(req.user.id, provider(req), actor(req)), label(req)]);
export const handleOptions = handle(async (req) => [await listOptions(req.user.id, provider(req)), `${label(req)} accounts`]);
export const handleListZReports = handle(async (req) => [await listZReportsForAccounting(req.user.id, provider(req), req.validated.query), "Z-reports"]);
export const handleConnect = handle(async (req) => [await startConnect(req.user.id, actor(req), provider(req)), `Continue in ${label(req)}`]);
export const handleDisconnect = handle(async (req) => [await disconnect(req.user.id, actor(req), provider(req)), `${label(req)} disconnected`]);
export const handleSaveMapping = handle(async (req) => [await saveMapping(req.user.id, provider(req), req.validated.body, actor(req)), "Accounts saved"]);
export const handleSend = handle(async (req) => [
  await sendZReport(req.user.id, provider(req), req.validated.params.id, actor(req), { confirmUnknown: req.validated.body?.confirmUnknown === true }),
  `Z-report sent to ${label(req)}`,
]);
export const handleConfirmSent = handle(async (req) => [await confirmSent(req.user.id, "dinero", req.validated.params.id, actor(req)), "Z-report marked as sent"]);
export const handleConfirmDelivery = handle(async (req) => [await confirmDelivery(req.user.id, "dinero", req.validated.params.id, actor(req)), "Voucher marked as sent"]);
export const handleSaveSettings = handle(async (req) => [await saveSettings(req.user.id, provider(req), req.validated.body, actor(req)), "Settings saved"]);
export const handleListInventoryDays = handle(async (req) => [await listInventoryDaysForAccounting(req.user.id, provider(req)), "Stock adjustments"]);
export const handleSendInventoryDay = handle(async (req) => [
  await sendInventoryDay(req.user.id, provider(req), req.validated.params.date, actor(req), { confirmUnknown: req.validated.body?.confirmUnknown === true }),
  `Stock adjustments sent to ${label(req)}`,
]);
export const handleResolvePeriod = handle(async (req) => [
  await resolveClosedPeriod(req.user.id, provider(req), { zReportId: req.validated.params.id }, actor(req), req.validated.body.entryDate),
  `Z-report sent to ${label(req)}`,
]);
export const handleResolveDayPeriod = handle(async (req) => [
  await resolveClosedPeriod(req.user.id, provider(req), { day: req.validated.params.date }, actor(req), req.validated.body.entryDate),
  `Stock adjustments sent to ${label(req)}`,
]);
export const handleReverse = handle(async (req) => [
  await reverseDelivery(req.user.id, provider(req), req.validated.params.id, actor(req), req.validated.body.reason, {
    confirmUnknown: req.validated.body.confirmUnknown === true,
  }),
  `Voucher reversed in ${label(req)}`,
]);
export const handleDeleteDraft = handle(async (req) => [
  await deleteDraftAndResend(req.user.id, provider(req), req.validated.params.id, actor(req), req.validated.body.reason),
  `Draft deleted in ${label(req)}`,
]);

/** Sends a Bilag as a PDF file. */
const pdf = (find) => async (req, res) => {
  const { pdf: body, sha256, filename } = await find(req);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${filename.replace(/[^\w.-]/g, "_")}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-SHA256", sha256);
  return res.status(200).send(body);
};
export const handleZReportBilag = pdf((req) => bilagFor(req.user.id, provider(req), { zReportId: req.validated.params.id }));
export const handleInventoryDayBilag = pdf((req) => bilagFor(req.user.id, provider(req), { day: req.validated.params.date }));
export const handleDeliveryBilag = pdf((req) => bilagFor(req.user.id, provider(req), { deliveryId: req.validated.params.id }));

export const handleChooseOrganization = handle(async (req) => [
  await chooseDineroOrganization(req.user.id, actor(req), req.validated.body.organizationId),
  "Dinero connected",
]);

/** Runs a middleware and turns next(error) or a throw into a rejected promise. */
const run = (middleware, req, res) =>
  new Promise((resolve, reject) => {
    Promise.resolve(middleware(req, res, (error) => (error ? reject(error) : resolve()))).catch(reject);
  });

/** Back to the portal's accounting page with the outcome in the address, and nothing else. */
function backToPortal(res, key, outcome) {
  res.setHeader("Cache-Control", "no-store");
  return res.redirect(303, `${env.CLIENT_URL}/dashboard/accounting?${key}=${outcome}`);
}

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
  return backToPortal(res, "economic", outcome);
}

/**
 * Visma Connect sends the browser here after the person decided: ?code=...&state=... when access was given,
 * ?error=access_denied when not. The code is exchanged here, so no token reaches the portal's address bar.
 * Outcomes: connected | choose (several companies: pick one in the portal) | cancelled | signin | failed, or one of
 * DINERO_OUTCOMES. The log line has what Visma or Dinero answered.
 */
const DINERO_OUTCOMES = {
  DINERO_NO_PRO: "nopro",
  CONNECT_EXPIRED: "expired", // no matching request: too late, another person, or already used
  DINERO_REFUSED: "refused", // Visma sent the browser back with an error instead of a code
  DINERO_TOKEN: "token", // Visma did not exchange the code
  DINERO_NO_REFRESH: "norefresh", // no refresh token: offline access is off in the Visma application
  DINERO_COMPANIES: "companies", // Dinero did not list the companies
  DINERO_NO_COMPANY: "nocompany",
};
const shortText = (value) => (typeof value === "string" ? value.replace(/[^\x20-\x7e]/g, " ").slice(0, 200) : undefined);
export async function handleDineroCallback(req, res) {
  let outcome;
  try {
    await run(requireAuth, req, res);
    await run(requireCompletedMerchant, req, res);
    const { code, state, error } = req.query;
    if (error === "access_denied") {
      outcome = "cancelled";
    } else if (error) {
      throw new ApiError(400, `Visma refused: ${[shortText(error), shortText(req.query.error_description)].filter(Boolean).join(": ")}`, [{ code: "DINERO_REFUSED" }]);
    } else {
      if (typeof code !== "string" || !/^[\w.~-]{8,2048}$/.test(code) || typeof state !== "string" || !/^[\w-]{20,128}$/.test(state)) {
        throw new ApiError(400, "No answer from Dinero.");
      }
      outcome = await finishDineroConnect(req.user.id, actor(req), { code, state });
    }
  } catch (error) {
    const status = error?.statusCode ?? 500;
    const known = Array.isArray(error?.errors) ? error.errors.map((e) => DINERO_OUTCOMES[e?.code]).find(Boolean) : undefined;
    outcome = status === 401 ? "signin" : known ?? "failed";
    log(status >= 500 ? "error" : "warn", "Connecting Dinero failed", {
      requestId: req.id,
      outcome,
      ...(status >= 500 ? errorFields(error) : { error: error.message, answer: error.cause?.message, answerStatus: error.cause?.status || undefined }),
    });
  }
  return backToPortal(res, "dinero", outcome);
}
