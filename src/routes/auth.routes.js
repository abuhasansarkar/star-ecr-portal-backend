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
  checkCvrRegistered,
  completeGoogleOnboarding,
  getMerchantProfile,
} from "../controllers/auth.controller.js";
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

// Protected Merchant Profile Check
router.get("/me", requireAuth, getMerchantProfile);

export default router;
