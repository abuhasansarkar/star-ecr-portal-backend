import { auth } from "../config/auth.js";
import { ApiError } from "../utils/ApiError.js";
import { isCvrVerified } from "../services/cvrVerification.service.js";

/**
 * Express middleware to authenticate requests using Better Auth session cookies/headers.
 */
export async function requireAuth(req, res, next) {
  try {
    const session = await auth.api.getSession({
      headers: req.headers,
    });

    if (!session || !session.user) {
      return next(new ApiError(401, "Unauthorized. Please sign in to access this resource."));
    }

    req.user = session.user;
    req.session = session.session;
    next();
  } catch (error) {
    next(new ApiError(401, error.message || "Invalid or expired session"));
  }
}

/**
 * Express middleware enforcing admin role on protected operational endpoints.
 */
export function requireAdmin(req, res, next) {
  if (!req.user) {
    return next(new ApiError(401, "Unauthorized. Please sign in to access this resource."));
  }
  if (req.user.role !== "admin") {
    return next(new ApiError(403, "Forbidden. Admin privileges are required for this action."));
  }
  return next();
}

/**
 * Ensures the authenticated user has completed CVR onboarding before managing catalog data.
 */
export function requireCompletedMerchant(req, res, next) {
  if (!req.user) {
    return next(new ApiError(401, "Unauthorized. Please sign in to access this resource."));
  }
  if (!req.user.cvr) {
    return next(
      new ApiError(403, "Merchant onboarding incomplete. Please link your CVR number before accessing catalog resources.")
    );
  }
  return next();
}

const CVR_NOT_VERIFIED_MESSAGE =
  "Verify that you own this company (CVR) before recording live sales or exporting SAF-T. Training mode is available meanwhile.";

/** Blocks fiscal output until CVR ownership is proven. Reads the DB, not the cached session. */
export async function requireVerifiedCvr(req, res, next) {
  try {
    if (!(await isCvrVerified(req.user.id))) return next(new ApiError(403, CVR_NOT_VERIFIED_MESSAGE));
    return next();
  } catch (error) {
    return next(error);
  }
}

/** Same, but lets training-mode sales through (they are not fiscal receipts). */
export async function requireVerifiedCvrUnlessTraining(req, res, next) {
  if (req.body?.isTraining === true) return next();
  return requireVerifiedCvr(req, res, next);
}
