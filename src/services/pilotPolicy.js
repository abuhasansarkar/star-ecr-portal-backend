import { createHash } from "node:crypto";
import { ApiError } from "../utils/ApiError.js";

export function checkoutFingerprint(payload) {
  const canonical = JSON.stringify(payload, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
      : value
  );
  return createHash("sha256").update(canonical).digest("hex");
}

export function verifyReplay(row, payload) {
  if (row.checkoutFingerprint && row.checkoutFingerprint !== checkoutFingerprint(payload)) {
    throw new ApiError(409, "This checkout ID already belongs to a different request.");
  }
}

export function isPilotMerchant(merchantId) {
  return Boolean(merchantId) && (process.env.ECR_PILOT_MERCHANT_IDS || "").split(",").some(id => id.trim() === merchantId);
}

export function requirePilotCheckout(device, body, key) {
  if (!device) return;
  if (!device.branchId) throw new ApiError(409, "Assign the register to a branch before checkout.");
  if (body.branchId && body.branchId !== device.branchId) throw new ApiError(409, "Checkout branch must match the register.");
  if (!key || key.length < 8 || key.length > 64) throw new ApiError(400, "Provide a stable clientTransactionId of 8 to 64 characters.");
}

export function requirePilotTender(method, payment) {
  if (method.code === "CASH" && !method.isDigital && !payment.paymentIntentId) return;
  if (method.code === "CARD" && method.isDigital && payment.paymentIntentId) return;
  throw new ApiError(409, "Pilot sales require cash or an integrated card payment.");
}

export function rejectParallelFiscalWrite(req, res, next) {
  if (isPilotMerchant(req.user.id)) {
    return next(new ApiError(409, "This register uses /transactions and /reports/z. Independent fiscal writes are disabled."));
  }
  next();
}
