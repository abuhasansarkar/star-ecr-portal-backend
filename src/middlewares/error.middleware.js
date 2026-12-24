import { env } from "../config/env.js";
import { errorFields, log } from "../utils/logger.js";

// Values Postgres cannot store: bad format, NUL character, too long, or an impossible date.
const BAD_VALUE_CODES = new Set(["22P02", "22P05", "22021", "22001", "22007", "22008"]);

function getPgError(err) {
  const code = err?.code || err?.cause?.code;
  const constraint = err?.constraint || err?.cause?.constraint;
  return { code, constraint };
}

const TEXT_STATUS_MAP = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNPROCESSABLE_ENTITY: 422,
  TOO_MANY_REQUESTS: 429,
};

function normalizeStatusCode(err) {
  const { code } = getPgError(err);
  if (code === "23505") return 409;
  if (code === "23503" && String(err?.detail || err?.cause?.detail || "").includes("still referenced")) return 409;
  if (code === "23503" || code === "22003" || BAD_VALUE_CODES.has(code)) return 400;
  if (code === "P0001" && String(err?.message || err?.cause?.message || "").includes("append-only")) return 409;

  if (typeof err?.status === "string" && TEXT_STATUS_MAP[err.status]) {
    return TEXT_STATUS_MAP[err.status];
  }

  const candidate = Number(err?.statusCode ?? err?.status);
  if (Number.isInteger(candidate) && candidate >= 100 && candidate < 600) {
    return candidate;
  }
  return 500;
}

function conflictMessageFromConstraint(constraint) {
  if (!constraint) return "A record with this value already exists.";
  if (constraint.includes("user_cvr_unique_idx")) return "A StarPay account is already registered for this CVR number.";
  if (constraint.includes("user_email_key")) return "An account with this email already exists.";
  if (constraint.includes("pos_transactions_merchant_client_tx_idx")) {
    return "A transaction with this idempotency key already exists.";
  }
  if (constraint.includes("pos_transactions_merchant_receipt_idx")) {
    return "Receipt number conflict detected. Please retry the transaction.";
  }
  if (constraint.startsWith("uq_skat_")) return "This register has already sent another record with this number.";
  if (constraint.includes("barcode")) return "A product with this barcode already exists.";
  if (constraint.includes("products_merchant_unique_seq_idx")) {
    return "This sequence is already used by another product. Choose another sequence.";
  }
  if (constraint.includes("product_categories")) return "A category with this name already exists.";
  if (constraint.includes("taxes")) return "A tax with this name already exists.";
  if (constraint.includes("revenue_accounts")) return "A revenue account with this code already exists.";
  if (constraint.includes("branches")) return "A branch with this name already exists.";
  if (constraint.includes("pos_roles")) return "A POS role with this name already exists.";
  if (constraint.includes("pos_staff_accounts")) return "A staff account with this username already exists.";
  if (constraint.includes("payment_methods")) return "A payment method with this code already exists.";
  return "A record with this value already exists.";
}

export function errorHandler(err, req, res, next) {
  const statusCode = normalizeStatusCode(err);
  const { code, constraint } = getPgError(err);

  let message = err?.message || "Internal Server Error";
  if (code === "23505") {
    message = conflictMessageFromConstraint(constraint);
  } else if (code === "23503") {
    message = String(err?.detail || err?.cause?.detail || "").includes("still referenced")
      ? "This record is still referenced by other data (for example sales or journal history) and cannot be deleted."
      : "Referenced resource does not exist.";
  } else if (statusCode === 409 && code === "P0001") {
    message = "Fiscal records (sales, payments, journal) are append-only and cannot be changed or deleted.";
  } else if (code === "22001") {
    message = "A text in the request is too long.";
  } else if (BAD_VALUE_CODES.has(code)) {
    message = "Invalid request data.";
  } else if (code === "22003") {
    message = "A number in the request is too large.";
  } else if (statusCode >= 500 && env.NODE_ENV === "production") {
    message = "Internal Server Error";
  }

  const errors = Array.isArray(err?.errors) ? err.errors : [];

  if (statusCode >= 500) {
    log("error", "Unhandled error", { requestId: req.id, method: req.method, path: req.originalUrl?.split("?")[0], ...errorFields(err) });
  }

  if (res.headersSent) return next(err);
  res.status(statusCode).json({
    success: false,
    statusCode,
    message,
    errors,
    ...(req.id && { requestId: req.id }),
    ...(env.NODE_ENV === "development" && { stack: err?.stack }),
  });
}
