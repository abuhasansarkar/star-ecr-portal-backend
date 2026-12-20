import { auth } from "../config/auth.js";
import {
  isEmailWhitelisted,
  addToWhitelist,
  getWhitelistedEmails,
  updateWhitelistEntry,
  deleteWhitelistEntry,
} from "../services/whitelist.service.js";
import {
  adminReleaseMerchantCvr,
  adminVerifyMerchantCvr,
  findCvrHolder,
  listUnverifiedMerchants,
  sendCvrOwnershipCode,
  verifyCvrOwnershipCode,
} from "../services/cvrVerification.service.js";
import { lookupCvr } from "../services/cvr.service.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { db, pool } from "../config/db.js";
import { accountRestriction, audit, platformIdentity } from "../services/platformPolicy.js";
import { env } from "../config/env.js";
import { account as accountTable, user as userTable } from "../db/schema.js";
import { and, eq, sql } from "drizzle-orm";
import { recordConfigAudit } from "../utils/audit.js";

async function assertRealCvrEligible(cvr, excludeUserId = null) {
  const cvrRecord = await lookupCvr(cvr);
  if (!cvrRecord.isActive) {
    throw new ApiError(
      400,
      `Company with CVR ${cvr} is inactive (${cvrRecord.statusCode || "Deactive"}) and cannot be registered.`
    );
  }

  // Abandoned sign-ups (email never confirmed) give the CVR back, so they cannot block the company.
  if (await findCvrHolder(cvr, { excludeUserId, releaseAbandoned: true })) {
    throw new ApiError(
      409,
      `A StarPay account is already registered for CVR number ${cvr}. ` +
        "Each company can only have one merchant account. " +
        "Please sign in with the existing account or contact StarPay support."
    );
  }

  return cvrRecord;
}

const EMAIL_TAKEN_MESSAGE = "An account with this email already exists. Sign in, or use “Forgot password” if you no longer know the password.";

/**
 * Removes a sign-up that was started but whose email was never confirmed, so the same person can send
 * corrected details. They prove it is theirs with the password they chose. Such an account has never
 * been signed in to, so there is nothing else to lose.
 */
async function discardUnfinishedSignup({ email, password }) {
  const [row] = await db
    .select({ id: userTable.id, hash: accountTable.password })
    .from(userTable)
    .innerJoin(accountTable, and(eq(accountTable.userId, userTable.id), eq(accountTable.providerId, "credential")))
    .where(and(sql`LOWER(${userTable.email}) = ${email.trim().toLowerCase()}`, eq(userTable.emailVerified, false), eq(userTable.role, "merchant")))
    .limit(1);
  if (!row?.hash) return;
  const context = await auth.$context;
  if (!(await context.password.verify({ hash: row.hash, password }))) return;
  await db.delete(userTable).where(and(eq(userTable.id, row.id), eq(userTable.emailVerified, false)));
}

/**
 * Handles merchant registration with CVR lookup validation and crypto-only whitelist rules.
 */
export async function signupMerchant(req, res, next) {
  try {
    const {
      email,
      password,
      name,
      cvr,
      companyName,
      addressStreet,
      addressNumber,
      postCode,
      city,
      mobileNo,
      countryCode,
      replaces,
    } = req.body;
    const cleanEmail = email.trim().toLowerCase();
    const isCrypto = cvr === "00000000";

    if (replaces) await discardUnfinishedSignup(replaces);

    // Better Auth answers a sign-up with a known email as if it worked; say what happened instead.
    const [sameEmail] = await db
      .select({ id: userTable.id })
      .from(userTable)
      .where(sql`LOWER(${userTable.email}) = ${cleanEmail}`)
      .limit(1);
    if (sameEmail) throw new ApiError(409, EMAIL_TAKEN_MESSAGE);

    let resolvedCompanyName = companyName;
    if (isCrypto) {
      const allowed = await isEmailWhitelisted(cleanEmail);
      if (!allowed) {
        throw new ApiError(
          403,
          "This email is not approved for signup without a Danish CVR (00000000). Sign up with a valid Danish CVR number or contact StarPay support."
        );
      }
    } else {
      const cvrRecord = await assertRealCvrEligible(cvr);
      resolvedCompanyName = cvrRecord.companyName || companyName;
    }

    const userResult = await auth.api.signUpEmail({
      body: {
        email: cleanEmail,
        password,
        name: name.trim(),
        mobileNo: mobileNo?.trim() || undefined,
        countryCode: countryCode?.trim().toUpperCase() || undefined,
      },
      headers: req.headers,
    });

    // Company fields are server-controlled (input: false in Better Auth), so write them here,
    // only after the CVR / whitelist checks above have passed.
    let merchantUser;
    try {
      [merchantUser] = await db
        .update(userTable)
        .set({
          cvr,
          companyName: isCrypto ? companyName || "Crypto Merchant" : resolvedCompanyName,
          addressStreet: isCrypto ? addressStreet || "N/A" : addressStreet,
          addressNumber: isCrypto ? addressNumber || "N/A" : addressNumber,
          postCode: isCrypto ? postCode || "0000" : postCode,
          city: isCrypto ? city || "Global" : city,
          isCryptoOnly: isCrypto,
          // Crypto-only accounts are approved via the admin whitelist; real CVRs must prove ownership.
          cvrVerifiedAt: isCrypto ? new Date() : null,
          cvrVerificationMethod: isCrypto ? "whitelist" : null,
          termsAcceptedAt: new Date(),
          termsVersion: env.TERMS_VERSION,
          updatedAt: new Date(),
        })
        .where(eq(userTable.id, userResult.user.id))
        .returning();
      // No row: the email was registered by a parallel request, so no account was created here.
      if (!merchantUser) throw new ApiError(409, EMAIL_TAKEN_MESSAGE);
    } catch (linkErr) {
      // e.g. a concurrent signup claimed the same CVR first: don't leave a half-created account behind.
      await db.delete(userTable).where(eq(userTable.id, userResult.user.id)).catch(() => {});
      throw linkErr;
    }

    let otpSent = true;
    try {
      await auth.api.sendVerificationOTP({
        body: {
          email: cleanEmail,
          type: "email-verification",
        },
        headers: req.headers,
      });
    } catch (otpErr) {
      otpSent = false;
      console.warn("Could not auto-send verification OTP:", otpErr.message);
    }

    const message = otpSent
      ? "Merchant registration successful. A verification OTP code has been sent to your email."
      : "Merchant registration successful, but we could not send the verification email automatically. Please request a new OTP code.";

    return res.status(201).json(
      new ApiResponse(
        201,
        {
          user: merchantUser,
          requiresEmailOtpVerification: true,
          otpSent,
          isCryptoOnly: isCrypto,
        },
        message
      )
    );
  } catch (error) {
    next(error);
  }
}

/**
 * Sends OTP code for sign-in, email-verification, or forget-password.
 */
export async function requestOtp(req, res, next) {
  try {
    const { email, type } = req.body;
    const cleanEmail = email.trim().toLowerCase();

    if (type === "change-email") {
      const session = await auth.api.getSession({ headers: req.headers });
      if (!session?.user) {
        throw new ApiError(401, "Authentication is required to request an email change OTP.");
      }
    }

    await auth.api.sendVerificationOTP({
      body: { email: cleanEmail, type },
      headers: req.headers,
    });

    return res.status(200).json(new ApiResponse(200, { email: cleanEmail, type }, `OTP code sent for ${type}`));
  } catch (error) {
    next(error);
  }
}

/**
 * Verifies email using Better Auth's OTP verification.
 */
export async function verifyEmailOtp(req, res, next) {
  try {
    const { email, otp } = req.body;
    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otp.trim();

    const result = await auth.api.verifyEmailOTP({
      body: { email: cleanEmail, otp: cleanOtp },
      headers: req.headers,
    });

    if (!result || result.status === false) {
      throw new ApiError(400, "Invalid or expired verification code. Please check your email or request a new code.");
    }

    return res.status(200).json(new ApiResponse(200, result, "Email verified successfully"));
  } catch (error) {
    next(error);
  }
}

/**
 * Resets user password using the OTP code received via email.
 */
export async function resetPasswordWithOtp(req, res, next) {
  try {
    const { email, otp, password } = req.body;
    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otp.trim();

    const result = await auth.api.resetPasswordEmailOTP({
      body: { email: cleanEmail, otp: cleanOtp, password },
      headers: req.headers,
    });

    if (!result || (result.success === false && result.status === false)) {
      throw new ApiError(400, "Failed to reset password. The verification code is invalid or has expired.");
    }

    return res.status(200).json(
      new ApiResponse(200, { success: true }, "Password reset successfully. You can now log in.")
    );
  } catch (error) {
    next(error);
  }
}

/**
 * Pre-verifies whether a password reset OTP is valid before the user enters a new password.
 */
export async function verifyResetOtp(req, res, next) {
  try {
    const { email, otp } = req.body;
    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otp.trim();

    const checkResult = await auth.api.checkVerificationOTP({
      body: {
        email: cleanEmail,
        type: "forget-password",
        otp: cleanOtp,
      },
      headers: req.headers,
    });

    if (!checkResult || checkResult.success === false) {
      throw new ApiError(400, "Invalid or expired verification code. Please check your email or request a new code.");
    }

    return res.status(200).json(
      new ApiResponse(200, { valid: true, email: cleanEmail }, "Verification code is valid. You can now set your new password.")
    );
  } catch (error) {
    next(error);
  }
}

/**
 * Checks if an email is whitelisted for crypto signup.
 */
export async function checkCryptoWhitelist(req, res, next) {
  try {
    const { email } = req.validated?.query || req.query;
    const whitelisted = await isEmailWhitelisted(email);
    return res.status(200).json(
      new ApiResponse(
        200,
        { email, isWhitelisted: whitelisted },
        whitelisted ? "Email is eligible for crypto-only registration" : "Email is not in crypto whitelist"
      )
    );
  } catch (error) {
    next(error);
  }
}

/**
 * Adds an email to the crypto whitelist.
 */
export async function addCryptoWhitelist(req, res, next) {
  try {
    const { email, merchantName, notes, country, registrationNumber } = req.body;
    const entry = await addToWhitelist({ email, merchantName, notes, country, registrationNumber, approvedByUserId: req.user.id });
    await audit(pool, req, "whitelist_added", { target: String(entry.id), after: { country, registrationNumber } });
    return res.status(201).json(new ApiResponse(201, entry, "Business approved for signup without a Danish CVR"));
  } catch (error) {
    next(error);
  }
}

/**
 * Lists all whitelisted crypto emails.
 */
export async function listCryptoWhitelist(req, res, next) {
  try {
    const list = await getWhitelistedEmails();
    return res.status(200).json(new ApiResponse(200, list, "Approved international merchants fetched"));
  } catch (error) {
    next(error);
  }
}

/**
 * Updates an existing crypto whitelist entry (toggle active status or edit notes/name).
 */
export async function updateCryptoWhitelist(req, res, next) {
  try {
    const id = Number(req.validated?.params?.id ?? req.params.id);
    const updated = await updateWhitelistEntry(id, req.body, req.user.id);
    if (!updated) {
      throw new ApiError(404, "Whitelist entry not found.");
    }
    await audit(pool, req, "whitelist_updated", { target: String(id), details: { fields: Object.keys(req.body) } });
    return res.status(200).json(new ApiResponse(200, updated, "Approved merchant entry updated"));
  } catch (error) {
    next(error);
  }
}

/**
 * Deletes a crypto whitelist entry by ID.
 */
export async function deleteCryptoWhitelist(req, res, next) {
  try {
    const id = Number(req.validated?.params?.id ?? req.params.id);
    const deleted = await deleteWhitelistEntry(id, req.user.id);
    if (!deleted) {
      throw new ApiError(404, "Whitelist entry not found.");
    }
    await audit(pool, req, "whitelist_removed", { target: String(id) });
    return res.status(200).json(new ApiResponse(200, { deleted: true, id: deleted.id }, "Approved merchant entry removed"));
  } catch (error) {
    next(error);
  }
}

/**
 * Completes onboarding for Google OAuth users by attaching a CVR + company details.
 */
export async function completeGoogleOnboarding(req, res, next) {
  try {
    const currentUser = req.user;
    if (!currentUser) {
      throw new ApiError(401, "Unauthorized. Please sign in with Google first.");
    }

    const userId = currentUser.id;
    const userEmail = currentUser.email;

    const existing = await db
      .select({ id: userTable.id, cvr: userTable.cvr })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .limit(1);

    if (!existing.length) {
      throw new ApiError(404, "User account not found.");
    }
    if (existing[0].cvr) {
      throw new ApiError(409, "Your account already has a CVR number attached. Contact support if you need to change it.");
    }

    const { cvr, companyName, addressStreet, addressNumber, postCode, city, mobileNo, countryCode } =
      req.body;
    const isCrypto = cvr === "00000000";

    let resolvedCompanyName = companyName;
    if (isCrypto) {
      const allowed = await isEmailWhitelisted(userEmail);
      if (!allowed) {
        throw new ApiError(
          403,
          "This email is not approved for signup without a Danish CVR (00000000). Use a valid Danish CVR number or contact StarPay support."
        );
      }
    } else {
      const cvrRecord = await assertRealCvrEligible(cvr, userId);
      resolvedCompanyName = cvrRecord.companyName || companyName;
    }

    const [updatedUser] = await db
      .update(userTable)
      .set({
        cvr,
        companyName: isCrypto ? companyName || "Crypto Merchant" : resolvedCompanyName,
        addressStreet: isCrypto ? addressStreet || "N/A" : addressStreet,
        addressNumber: isCrypto ? addressNumber || "N/A" : addressNumber,
        postCode: isCrypto ? postCode || "0000" : postCode,
        city: isCrypto ? city || "Global" : city,
        mobileNo: mobileNo?.trim() || null,
        countryCode: countryCode?.trim().toUpperCase() || null,
        isCryptoOnly: isCrypto,
        cvrVerifiedAt: isCrypto ? new Date() : null,
        cvrVerificationMethod: isCrypto ? "whitelist" : null,
        termsAcceptedAt: new Date(),
        termsVersion: env.TERMS_VERSION,
        updatedAt: new Date(),
      })
      .where(eq(userTable.id, userId))
      .returning();

    return res.status(200).json(
      new ApiResponse(
        200,
        { user: updatedUser },
        "Company CVR successfully linked to your Google account."
      )
    );
  } catch (error) {
    next(error);
  }
}

/**
 * Pre-checks whether a CVR is already registered.
 */
export async function checkCvrRegistered(req, res, next) {
  try {
    const { cvr } = req.validated?.query || req.query;

    if (cvr === "00000000") {
      return res.status(200).json(
        new ApiResponse(
          200,
          { alreadyRegistered: false, companyName: null },
          "Crypto CVR is always available for new registrations"
        )
      );
    }

    const alreadyRegistered = Boolean(await findCvrHolder(cvr));

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          alreadyRegistered,
          companyName: null,
        },
        alreadyRegistered
          ? `CVR ${cvr} is already registered with a StarPay account`
          : `CVR ${cvr} is available for registration`
      )
    );
  } catch (error) {
    next(error);
  }
}

/**
 * Returns the authenticated merchant's full profile from PostgreSQL.
 */
export async function getMerchantProfile(req, res, next) {
  try {
    const userId = req.user.id;
    const records = await db
      .select()
      .from(userTable)
      .where(eq(userTable.id, userId))
      .limit(1);

    let userProfile = records[0] || req.user;
    if (req.actor) {
      // Team member: their own identity, plus the company they work for.
      const owner = userProfile;
      userProfile = {
        id: req.actor.id,
        email: req.actor.email,
        name: req.actor.name,
        image: req.actor.image ?? null,
        emailVerified: req.actor.emailVerified,
        twoFactorEnabled: req.actor.twoFactorEnabled ?? false,
        role: "team",
        teamRole: req.teamRole,
        // The company requires two-factor sign-in and this member has not set it up yet.
        twoFactorSetupRequired: Boolean(req.teamTwoFactorRequired),
        merchantId: owner.id,
        cvr: owner.cvr,
        companyName: owner.companyName,
        addressStreet: owner.addressStreet,
        addressNumber: owner.addressNumber,
        postCode: owner.postCode,
        city: owner.city,
        isCryptoOnly: owner.isCryptoOnly,
        cvrVerifiedAt: owner.cvrVerifiedAt,
        cvrVerificationMethod: owner.cvrVerificationMethod,
        createdAt: req.actor.createdAt,
      };
    } else if (userProfile.role === "admin") {
      // StarPay staff: decides where the portal starts. null = no active membership.
      userProfile = { ...userProfile, platformRole: (await platformIdentity(userProfile))?.role ?? null };
    }
    const safeSession = req.session
      ? {
          id: req.session.id,
          userId: req.session.userId,
          expiresAt: req.session.expiresAt,
          ipAddress: req.session.ipAddress ?? null,
          userAgent: req.session.userAgent ?? null,
        }
      : undefined;

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          user: userProfile,
          session: safeSession,
          // Set while StarPay has suspended or closed the account; the portal shows the reason.
          restriction: req.user.role === "admin" ? null : await accountRestriction(userId),
        },
        "Merchant profile retrieved successfully"
      )
    );
  } catch (error) {
    next(error);
  }
}

/**
 * Updates editable contact fields on the authenticated merchant profile.
 */
export async function updateMerchantProfile(req, res, next) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new ApiError(401, "Unauthorized");
    }

    const { name, mobileNo, countryCode } = req.body;
    const patch = { updatedAt: new Date() };
    if (name !== undefined) patch.name = name;
    if (mobileNo !== undefined) patch.mobileNo = mobileNo || null;
    if (countryCode !== undefined) patch.countryCode = countryCode || null;

    const profile = (u) => ({ name: u.name, mobileNo: u.mobileNo ?? null, countryCode: u.countryCode ?? null });
    const updatedUser = await db.transaction(async (tx) => {
      const [before] = await tx.select().from(userTable).where(eq(userTable.id, userId)).limit(1);
      if (!before) throw new ApiError(404, "User account not found.");
      const [row] = await tx.update(userTable).set(patch).where(eq(userTable.id, userId)).returning();
      await recordConfigAudit(tx, { merchantId: userId, entityType: "merchant_profile", entityId: userId, action: "update", oldValues: profile(before), newValues: profile(row) });
      return row;
    });

    return res.status(200).json(
      new ApiResponse(200, { user: updatedUser }, "Merchant profile updated successfully")
    );
  } catch (error) {
    next(error);
  }
}

// ---------------- CVR ownership verification ----------------

export async function sendCvrVerification(req, res, next) {
  try {
    const result = await sendCvrOwnershipCode(req.user.id);
    return res.status(200).json(new ApiResponse(200, result, `Verification code sent to ${result.sentTo}`));
  } catch (error) {
    next(error);
  }
}

export async function confirmCvrVerification(req, res, next) {
  try {
    const result = await verifyCvrOwnershipCode(req.user.id, req.body.code);
    return res.status(200).json(new ApiResponse(200, result, "Company ownership verified"));
  } catch (error) {
    next(error);
  }
}

export async function adminListUnverifiedMerchants(req, res, next) {
  try {
    return res.status(200).json(new ApiResponse(200, await listUnverifiedMerchants(), "Unverified merchants retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function adminReleaseMerchant(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await adminReleaseMerchantCvr(req.user.id, id);
    await audit(pool, req, "cvr_released", { merchant: id, target: id, before: { cvr: result.cvr } });
    return res.status(200).json(new ApiResponse(200, result, "CVR released so the company can register"));
  } catch (error) {
    next(error);
  }
}

export async function adminVerifyMerchant(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await adminVerifyMerchantCvr(req.user.id, id);
    if (!result.alreadyVerified) await audit(pool, req, "cvr_verified", { merchant: id, target: id, after: { method: "admin" } });
    return res.status(200).json(new ApiResponse(200, result, "Merchant CVR marked as verified"));
  } catch (error) {
    next(error);
  }
}
