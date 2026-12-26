import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { toNodeHandler } from "better-auth/node";
import { env, isAllowedOrigin } from "./config/env.js";
import { auth } from "./config/auth.js";
import apiRouter from "./routes/index.js";
import { deviceAuth } from "./middlewares/device.middleware.js";
import { errorHandler } from "./middlewares/error.middleware.js";
import { requestLog } from "./middlewares/requestLog.middleware.js";
import { warnOnAuthHostMismatch } from "./config/authUrlCheck.js";
import { ApiError } from "./utils/ApiError.js";
import { APP_VERSION } from "./utils/version.js";

const app = express();

// Respect reverse proxy headers (Docker / Nginx / Load Balancers) for accurate IP rate limiting
app.set("trust proxy", env.TRUST_PROXY);
app.disable("x-powered-by");

// 0. Request id + access log (first, so even rejected requests are traced)
app.use(requestLog);
// Warn once in the log when the API is used from a non-localhost address while BETTER_AUTH_URL is localhost.
if (env.NODE_ENV !== "test") app.use(warnOnAuthHostMismatch());

// 1. Security & CORS configuration
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);

app.use(
  cors({
    origin(origin, callback) {
      if (isAllowedOrigin(origin)) {
        return callback(null, true);
      }
      return callback(new ApiError(403, "Origin not allowed by CORS policy"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Cookie", "Idempotency-Key", "X-Request-Id"],
    exposedHeaders: ["X-Request-Id", "Content-Disposition"],
  })
);

// 2. Rate limiting
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  // Page loads are not a brute-force target: the session checks, and the two lists staff open in the console.
  skip: (req) => req.method === "GET" && /^\/(get-session|me|crypto-whitelist|admin\/unverified-merchants)\/?$/.test(req.path),
  message: {
    success: false,
    message: "Too many authentication requests, please try again later.",
  },
});

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many OTP attempts, please wait 15 minutes before trying again.",
  },
});

const cvrLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many CVR lookup requests, please try again later.",
  },
});

const catalogWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 180,
  // Writes only: reads (barcode scans, till sync, list pages) are signed-in and cheap, and every till
  // in a shop shares one IP, so counting each scan would stop a busy checkout.
  skip: (req) => req.method === "GET" || req.method === "HEAD",
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many catalog updates in a short time. Please slow down slightly.",
  },
});

// Outbound email the merchant triggers (receipt copies, CVR ownership codes).
const emailSendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many emails sent, please try again later.",
  },
});

// Test alerts go to every configured recipient, so only a handful are allowed.
const testEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many test emails sent, please try again later.",
  },
});

// Per IP: all tills in a shop usually share one address, so this must allow a busy shift change.
// Guessing one cashier's PIN is stopped separately: 5 wrong PINs lock that account for 15 minutes.
const staffLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many POS staff login attempts, please try again later.",
  },
});

app.use("/api/auth/email-otp", otpLimiter);
app.use("/api/v1/auth/otp", otpLimiter);
app.use("/api/v1/auth/password/reset-with-otp", otpLimiter);
app.use("/api/v1/auth/cvr-verification", otpLimiter);
app.use("/api/v1/devices/pair", otpLimiter);
app.use("/api/v1/team/invitations/accept", otpLimiter);
app.use("/api/v1/admin/invitations/accept", otpLimiter);
app.use("/api/v1/admin/invitations/lookup", cvrLimiter);
app.use(/^\/api\/v1\/admin\/(platform-users\/invite|merchants\/(invite|[^/]+\/(recovery|resend-verification)))\/?$/i, emailSendLimiter);
app.use("/api/v1/team/invitations/lookup", cvrLimiter);
app.use("/api/v1/team/invitations", emailSendLimiter);
app.use(/^\/api\/v1\/transactions\/[^/]+\/receipt\/email\/?$/i, emailSendLimiter);
app.use("/api/v1/settings/merchant/test-email", testEmailLimiter);
app.use("/api/v1/cvr", cvrLimiter);
app.use("/api/v1/auth/check-cvr", cvrLimiter);
app.use("/api/v1/auth/crypto-whitelist/check", cvrLimiter);
app.use("/api/v1/staff/sessions/login", staffLoginLimiter);
app.use("/api/v1/products", catalogWriteLimiter);
app.use("/api/v1/categories", catalogWriteLimiter);
app.use("/api/v1/taxes", catalogWriteLimiter);
app.use("/api/v1/revenue-accounts", catalogWriteLimiter);
app.use("/api/auth", authLimiter);
app.use("/api/v1/auth", authLimiter);

// 3. Better Auth catch-all MUST be mounted BEFORE express.json()
// Merchant accounts are created only through POST /api/v1/auth/signup-merchant, which verifies
// the CVR (or crypto whitelist) server-side. Block Better Auth's raw email sign-up so it can't be
// used to skip those checks. (Google OAuth users are onboarded via /complete-google-onboarding.)
app.post("/api/auth/sign-up/email", (req, res, next) => {
  next(new ApiError(404, "Use POST /api/v1/auth/signup-merchant to create a merchant account."));
});
app.all("/api/auth/*splat", toNodeHandler(auth));

// 4. Body parsers (only after Better Auth handler)
// Signed till receipts carry a full snapshot of every line, so long receipts exceed 100 kB.
app.use("/api/v1/skat", express.json({ limit: "1mb" }));
// A batch of up to 200 till log lines.
app.use("/api/v1/devices/logs", express.json({ limit: "1mb" }));
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));
app.use(cookieParser());

// 5. API v1 Routes (paired POS devices authenticate with a bearer token first)
app.use("/api/v1", deviceAuth);
app.use("/api/v1", apiRouter);

// 6. Root Route
app.get("/", (req, res) => {
  res.json({
    name: "StarPay Portal Backend API",
    version: APP_VERSION,
    status: "running",
    docs: "/api/v1/health",
  });
});

// 7. 404 Catch-All Handler
app.use((req, res, next) => {
  next(new ApiError(404, `Endpoint ${req.method} ${req.originalUrl} not found`));
});

// 8. Global Error Handler
app.use(errorHandler);

export default app;
