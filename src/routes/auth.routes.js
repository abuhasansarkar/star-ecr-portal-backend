import { Router } from "express";
import {
  signupMerchant,
  requestOtp,
  verifyEmailOtp,
  resetPasswordWithOtp,
  verifyResetOtp,
  checkCryptoWhitelist,
  addCryptoWhitelist,
  listCryptoWhitelist,
  updateCryptoWhitelist,
  deleteCryptoWhitelist,
  checkCvrRegistered,
  completeGoogleOnboarding,
  getMerchantProfile,
  updateMerchantProfile,
  sendCvrVerification,
  confirmCvrVerification,
  adminListUnverifiedMerchants,
  adminVerifyMerchant,
  adminReleaseMerchant,
} from "../controllers/auth.controller.js";
import { adminMerchantIdSchema, verifyCvrCodeSchema } from "../validations/report.validation.js";
import { requireAuth, requireAdmin } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  merchantSignupSchema,
  googleOnboardingSchema,
  checkCvrSchema,
  checkWhitelistQuerySchema,
  sendOtpSchema,
  verifyOtpSchema,
  resetPasswordWithOtpSchema,
  addWhitelistSchema,
  whitelistIdParamSchema,
  updateWhitelistSchema,
  updateMerchantProfileSchema,
} from "../validations/auth.validation.js";

const router = Router();

// Merchant Registration (Standard CVR or 00000000 Crypto Whitelist)
router.post("/signup-merchant", validate(merchantSignupSchema), signupMerchant);

// Pre-check: is a CVR already registered? (used at signup Step 1)
router.get("/check-cvr", validate(checkCvrSchema), checkCvrRegistered);

// Google OAuth onboarding: attach CVR to an authenticated Google account (no CVR yet)
router.post("/complete-google-onboarding", requireAuth, validate(googleOnboardingSchema), completeGoogleOnboarding);

// OTP Endpoints (Email Verification & Forgot Password)
router.post("/otp/send", validate(sendOtpSchema), requestOtp);
router.post("/otp/verify", validate(verifyOtpSchema), verifyEmailOtp);
router.post("/otp/verify-reset-code", validate(verifyOtpSchema), verifyResetOtp);
router.post("/password/reset-with-otp", validate(resetPasswordWithOtpSchema), resetPasswordWithOtp);

// Crypto Whitelist Management
router.get("/crypto-whitelist/check", validate(checkWhitelistQuerySchema), checkCryptoWhitelist);
router.get("/crypto-whitelist", requireAuth, requireAdmin, listCryptoWhitelist);
router.post("/crypto-whitelist", requireAuth, requireAdmin, validate(addWhitelistSchema), addCryptoWhitelist);
router.patch("/crypto-whitelist/:id", requireAuth, requireAdmin, validate(updateWhitelistSchema), updateCryptoWhitelist);
router.delete("/crypto-whitelist/:id", requireAuth, requireAdmin, validate(whitelistIdParamSchema), deleteCryptoWhitelist);

// Protected Merchant Profile Check & Update
router.get("/me", requireAuth, getMerchantProfile);
router.post("/cvr-verification/send", requireAuth, sendCvrVerification);
router.post("/cvr-verification/verify", requireAuth, validate(verifyCvrCodeSchema), confirmCvrVerification);
router.get("/admin/unverified-merchants", requireAuth, requireAdmin, adminListUnverifiedMerchants);
router.post("/admin/merchants/:id/verify-cvr", requireAuth, requireAdmin, validate(adminMerchantIdSchema), adminVerifyMerchant);
router.post("/admin/merchants/:id/release-cvr", requireAuth, requireAdmin, validate(adminMerchantIdSchema), adminReleaseMerchant);
router.patch("/me", requireAuth, validate(updateMerchantProfileSchema), updateMerchantProfile);

export default router;
