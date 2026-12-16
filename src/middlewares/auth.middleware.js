import { checkOperations, platformOnly } from "../services/platformPolicy.js";
import { auth } from "../config/auth.js";
import { ApiError } from "../utils/ApiError.js";
import { isCvrVerified } from "../services/cvrVerification.service.js";
import { isAllowedForTeamRole, resolveTeamMembership } from "../services/team.service.js";
import { runWithRequestContext } from "../utils/requestContext.js";
import { getSecuritySettings } from "../services/settings.service.js";

/**
 * While a company requires two-factor sign-in, a team member without it may only load their own
 * profile (to see the requirement) and sign out; two-factor setup itself runs on /api/auth/*.
 */
const ALLOWED_WITHOUT_2FA = [["GET", /^\/auth\/me$/]];

/**
 * Express middleware to authenticate requests using Better Auth session cookies/headers.
 */
export async function requireAuth(req, res, next) {
  // Already authenticated by a paired POS device token (see device.middleware.js).
  if (req.device && req.user) return checkOperations(req,res,next);

  let session;
  let membership = null;
  try {
    session = await auth.api.getSession({ headers: req.headers });
    if (session?.user?.role === "team") membership = await resolveTeamMembership(session.user.id);
  } catch (error) {
    // Only a refused session means "sign in again". A database hiccup must not sign the user out.
    const status = Number(error?.statusCode ?? error?.status);
    if (status >= 400 && status < 500) return next(new ApiError(401, error.message || "Invalid or expired session"));
    return next(error);
  }

  if (!session || !session.user) {
    return next(new ApiError(401, "Unauthorized. Please sign in to access this resource."));
  }

  if (session.user.role === "team") {
    // A team member acts inside the merchant's account, limited by their role.
    if (!membership) {
      return next(new ApiError(403, "Your access to this company has been removed. Ask the account owner."));
    }
    // Check if member is suspended
    if (membership.suspendedAt) {
      return next(new ApiError(403, "Your access has been temporarily disabled. Contact the account owner."));
    }
    // Check if member's access has expired
    if (membership.accessExpiresAt && new Date(membership.accessExpiresAt).getTime() <= Date.now()) {
      return next(new ApiError(403, "Your access to this company has expired. Contact the account owner."));
    }
    // Express matches the mount path case-insensitively, so "/API/V1/billing" must be stripped too.
    const path = req.originalUrl.split("?")[0].replace(/^\/api\/v1/i, "") || "/";
    let teamTwoFactorRequired = false;
    if (!session.user.twoFactorEnabled) {
      try {
        teamTwoFactorRequired = (await getSecuritySettings(membership.owner.id)).requireTeam2fa;
      } catch (error) {
        return next(error);
      }
      if (teamTwoFactorRequired && !ALLOWED_WITHOUT_2FA.some(([m, re]) => m === req.method && re.test(path))) {
        return next(
          new ApiError(403, "Your company requires two-factor sign-in. Set it up under Settings before you continue.", [
            { code: "TEAM_2FA_REQUIRED" },
          ])
        );
      }
    }
    if (!isAllowedForTeamRole(membership.role, req.method, path)) {
      return next(new ApiError(403, `Your role (${membership.role}) does not allow this. Ask the account owner.`));
    }
    req.teamTwoFactorRequired = teamTwoFactorRequired;
    req.actor = session.user;
    req.teamRole = membership.role;
    req.user = { ...membership.owner, role: `team_${membership.role}` };
    req.session = session.session;
    return runWithRequestContext({ actorUserId: session.user.id }, () => checkOperations(req,res,next));
  }

  req.user = session.user;
  req.session = session.session;
  return checkOperations(req,res,next);
}

/**
 * Express middleware enforcing admin role on protected operational endpoints.
 */
export function requireAdmin(req, res, next) {
  if (!req.user) {
    return next(new ApiError(401, "Unauthorized. Please sign in to access this resource."));
  }
  const path=req.originalUrl.toLowerCase().split("?")[0];
  const permission=path.includes("/billing/") ? (req.method==="GET" ? "invoices" : "invoice")
    : path.includes("/crypto-whitelist") ? "whitelist" : "verify";
  return platformOnly(permission)(req,res,next);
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
