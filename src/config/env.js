import dotenv from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

dotenv.config({ path: resolve(__dirname, "../../.env") });
dotenv.config();

/** Monthly plan price in DKK excl. VAT ("149" or "149.50") as øre; a wrong value stops start-up. */
function planPriceOre(name, fallbackOre) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallbackOre;
  if (!/^\d+([.,]\d{1,2})?$/.test(raw) || Number(raw.replace(",", ".")) <= 0) {
    throw new Error(`FATAL: ${name} must be a monthly price in DKK excl. VAT, e.g. 149 or 149.50 (got "${raw}").`);
  }
  return Math.round(Number(raw.replace(",", ".")) * 100);
}

// Fail safe: an unset NODE_ENV is treated as production, so a forgotten variable never
// silently enables development behaviour (mock CVR data, OTP logging, LAN CORS origins).
const NODE_ENV = process.env.NODE_ENV?.trim() || "production";
const DEFAULT_DEV_SECRET = "starpay-dev-only-secret-change-before-production-32chars";
const rawSecret = process.env.BETTER_AUTH_SECRET?.trim() || "";

const DB_HOST = process.env.DB_HOST?.trim() || "localhost";
const DB_PORT = Number(process.env.DB_PORT) || 5432;
const DB_USER = process.env.DB_USER?.trim() || "postgres";
const DB_PASSWORD = process.env.DB_PASSWORD ?? "postgres";
const DB_NAME = process.env.DB_NAME?.trim() || "starpay";

const constructedDatabaseUrl = `postgresql://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASSWORD)}@${DB_HOST}:${DB_PORT}/${DB_NAME}`;
const DATABASE_URL = process.env.DATABASE_URL?.trim() || constructedDatabaseUrl;

const hasExplicitDbConfig = Boolean(
  process.env.DATABASE_URL?.trim() ||
    (process.env.DB_HOST?.trim() && process.env.DB_USER?.trim() && process.env.DB_NAME?.trim())
);

if (NODE_ENV === "production") {
  if (!hasExplicitDbConfig) {
    throw new Error("FATAL: DATABASE_URL (or DB_HOST/DB_USER/DB_PASSWORD/DB_NAME) must be set in production.");
  }
  if (
    !rawSecret ||
    rawSecret.length < 32 ||
    rawSecret === DEFAULT_DEV_SECRET ||
    rawSecret === "your_better_auth_secret_minimum_32_characters" ||
    rawSecret === "starpay-default-secret-key-min-32-chars-long"
  ) {
    throw new Error("FATAL: A strong BETTER_AUTH_SECRET (at least 32 chars) must be set in production.");
  }
}

const rawClientUrl = process.env.CLIENT_URL || "http://localhost:3000";
const CLIENT_ORIGINS = rawClientUrl
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

export const env = {
  PORT: Number(process.env.PORT) || 5000,
  NODE_ENV,
  CLIENT_URL: CLIENT_ORIGINS[0] || "http://localhost:3000",
  CLIENT_ORIGINS: CLIENT_ORIGINS.length > 0 ? CLIENT_ORIGINS : ["http://localhost:3000"],

  // Database Connection & Pool Variables
  DB_HOST,
  DB_PORT,
  DB_USER,
  DB_PASSWORD,
  DB_NAME,
  DATABASE_URL,
  DB_POOL_MAX: Number(process.env.DB_POOL_MAX) || 20,
  DB_IDLE_TIMEOUT_MS: Number(process.env.DB_IDLE_TIMEOUT_MS) || 30000,
  DB_CONNECTION_TIMEOUT_MS: Number(process.env.DB_CONNECTION_TIMEOUT_MS) || 5000,
  DB_SSL: process.env.DB_SSL === "true",

  // Better Auth & OAuth
  BETTER_AUTH_SECRET: rawSecret || DEFAULT_DEV_SECRET,
  BETTER_AUTH_URL: (process.env.BETTER_AUTH_URL || "http://localhost:5000").replace(/\/+$/, ""),
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID?.trim() || "",
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET?.trim() || "",

  // Danish CVR Registry (Virk)
  CVR_API_BASE_URL: (process.env.CVR_API_BASE_URL || "http://distribution.virk.dk").replace(/\/+$/, ""),
  CVR_API_USER: process.env.CVR_API_USER?.trim() || "",
  CVR_API_PASSWORD: process.env.CVR_API_PASSWORD?.trim() || "",
  CVR_API_TOKEN: process.env.CVR_API_TOKEN?.trim() || "",
  CVR_API_TIMEOUT_MS: Number(process.env.CVR_API_TIMEOUT_MS) || 8000,
  ENABLE_MOCK_CVR: process.env.ENABLE_MOCK_CVR === "true",

  // Email / SMTP
  GMAIL_USER: process.env.GMAIL_USER?.trim() || "",
  GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "") || "",
  SMTP_HOST: process.env.SMTP_HOST?.trim() || "",
  SMTP_PORT: Number(process.env.SMTP_PORT) || 587,
  SMTP_USER: process.env.SMTP_USER?.trim() || "",
  SMTP_PASS: process.env.SMTP_PASS || "",
  EMAIL_FROM: process.env.EMAIL_FROM?.trim() || "noreply@starpay.dk",

  // Star ECR / Danish POS & SAF-T Defaults
  DEFAULT_CURRENCY: process.env.DEFAULT_CURRENCY?.trim() || "DKK",
  DEFAULT_TIMEZONE: process.env.DEFAULT_TIMEZONE?.trim() || "Europe/Copenhagen",
  DEFAULT_VAT_RATE_BPS: Number(process.env.DEFAULT_VAT_RATE_BPS) || 2500,
  SAFT_VERSION: process.env.SAFT_VERSION?.trim() || "1.0",
  SAFT_STORAGE_DIR: process.env.SAFT_STORAGE_DIR?.trim() || resolve(process.cwd(), "storage", "saft-exports"),
  // SAF-T digital signature (RSA-SHA512, 3072-bit OCES3 organisation certificate). PEM files; convert a
  // .p12 with `openssl pkcs12 -in cert.p12 -nocerts -out key.pem` and `-clcerts -nokeys -out cert.pem`.
  SAFT_SIGNING_KEY_PATH: process.env.SAFT_SIGNING_KEY_PATH?.trim() || "",
  SAFT_SIGNING_KEY_PASSPHRASE: process.env.SAFT_SIGNING_KEY_PASSPHRASE || "",
  SAFT_SIGNING_CERT_PATH: process.env.SAFT_SIGNING_CERT_PATH?.trim() || "",
  SAFT_KEY_VERSION: process.env.SAFT_KEY_VERSION?.trim() || "",
  // Outside production, a generated development key is used when no certificate is configured.
  // SKAT will not accept those signatures. Set true only for demos running with NODE_ENV=production.
  SAFT_ALLOW_DEV_SIGNING_KEY: process.env.SAFT_ALLOW_DEV_SIGNING_KEY === "true",

  // Card payments. PAYMENT_PROVIDER picks the terminal/PSP adapter (only "simulated" ships today;
  // real adapters plug into src/services/payments/providers). The simulator never moves money, so in
  // production it is limited to training sales unless PAYMENT_SIMULATOR_ALLOW_LIVE=true (demos only).
  PAYMENT_PROVIDER: (process.env.PAYMENT_PROVIDER?.trim() || "simulated").toLowerCase(),
  SIMULATED_TERMINAL_DELAY_MS: Number.isFinite(Number(process.env.SIMULATED_TERMINAL_DELAY_MS))
    ? Math.max(0, Number(process.env.SIMULATED_TERMINAL_DELAY_MS || 2500))
    : 2500,
  PAYMENT_SIMULATOR_ALLOW_LIVE: process.env.PAYMENT_SIMULATOR_ALLOW_LIVE === "true",
  PAYMENT_INTENT_TTL_SECONDS: Number(process.env.PAYMENT_INTENT_TTL_SECONDS) || 180,

  // StarPay subscription billing (phase 5). BILLING_PROVIDER: "manual" (invoice paid by bank
  // transfer, an admin marks it paid) or "simulated" (paid instantly; demos and tests). A card/PSP
  // billing adapter plugs into src/services/billing/providers.
  BILLING_PROVIDER: (process.env.BILLING_PROVIDER?.trim() || "manual").toLowerCase(),
  BILLING_TRIAL_DAYS: Number.isInteger(Number(process.env.BILLING_TRIAL_DAYS)) && process.env.BILLING_TRIAL_DAYS
    ? Math.max(0, Number(process.env.BILLING_TRIAL_DAYS))
    : 30,
  BILLING_PAYMENT_TERMS_DAYS: Number(process.env.BILLING_PAYMENT_TERMS_DAYS) || 14,
  // Version label of the terms of service / privacy policy shown at signup; stored with each
  // merchant's acceptance. Change it whenever the published terms change.
  TERMS_VERSION: (process.env.TERMS_VERSION || "draft-2026-12").trim().slice(0, 40),
  // Monthly plan prices, DKK excl. VAT. Changing them affects new invoices and renewals only.
  BILLING_PRICE_STARTER_ORE: planPriceOre("BILLING_PRICE_STARTER", 14900),
  BILLING_PRICE_BUSINESS_ORE: planPriceOre("BILLING_PRICE_BUSINESS", 34900),
  BILLING_PRICE_PRO_ORE: planPriceOre("BILLING_PRICE_PRO", 79900),
  BILLING_PRICES_CONFIGURED: ["BILLING_PRICE_STARTER", "BILLING_PRICE_BUSINESS", "BILLING_PRICE_PRO"].every((k) => process.env[k]?.trim()),
  // Seller details printed on subscription invoices (fill in the operating company's real details).
  BILLING_SELLER_NAME: process.env.BILLING_SELLER_NAME?.trim() || "StarPay",
  BILLING_SELLER_CVR: process.env.BILLING_SELLER_CVR?.trim() || "",
  BILLING_SELLER_ADDRESS: process.env.BILLING_SELLER_ADDRESS?.trim() || "",
  BILLING_SELLER_EMAIL: process.env.BILLING_SELLER_EMAIL?.trim() || "",
  BILLING_BANK_ACCOUNT: process.env.BILLING_BANK_ACCOUNT?.trim() || "",
  // Registers silent for this long are reported offline in notifications.
  REGISTER_OFFLINE_AFTER_MINUTES: Number(process.env.REGISTER_OFFLINE_AFTER_MINUTES) || 15,

  // Background jobs (started by server.js): subscription renewals and overdue checks, offline
  // registers, trial reminders and alert emails. Safe with several API instances (advisory lock).
  JOBS_ENABLED: process.env.JOBS_ENABLED ? process.env.JOBS_ENABLED === "true" : NODE_ENV !== "test",
  JOBS_INTERVAL_SECONDS: Math.max(30, Number(process.env.JOBS_INTERVAL_SECONDS) || 300),
  // Email the account owner about critical alerts, offline registers, trial reminders and new invoices.
  NOTIFICATION_EMAILS: process.env.NOTIFICATION_EMAILS ? process.env.NOTIFICATION_EMAILS === "true" : true,
  // One log line per request (JSON in production). Query strings are never logged.
  LOG_REQUESTS: process.env.LOG_REQUESTS ? process.env.LOG_REQUESTS === "true" : NODE_ENV !== "test",
  // Refuse to start in production while required settings (email, invoice seller details, ...) are missing.
  REQUIRE_COMPLETE_CONFIG: process.env.REQUIRE_COMPLETE_CONFIG === "true",

  // e-conomic (accounting). From the StarPay app in the e-conomic developer agreement: its AppSecretToken and
  // Installation URL. ACCOUNTING_ENCRYPTION_KEY (32 bytes, base64) encrypts each merchant's access token.
  ECONOMIC_APP_SECRET_TOKEN: process.env.ECONOMIC_APP_SECRET_TOKEN?.trim() || "",
  ECONOMIC_INSTALLATION_URL: process.env.ECONOMIC_INSTALLATION_URL?.trim() || "",
  ECONOMIC_API_BASE_URL: (process.env.ECONOMIC_API_BASE_URL?.trim() || "https://restapi.e-conomic.com").replace(/\/+$/, ""),
  // Journals OpenAPI, used to book entries (JournalBooking). The app must have the Bookkeeping role in e-conomic.
  ECONOMIC_OPENAPI_BASE_URL: (process.env.ECONOMIC_OPENAPI_BASE_URL?.trim() || "https://apis.e-conomic.com/journalsapi/v16.0.1").replace(/\/+$/, ""),
  ACCOUNTING_ENCRYPTION_KEY: process.env.ACCOUNTING_ENCRYPTION_KEY?.trim() || "",

  // Dinero (accounting). From StarPay's application in Visma Developer Portal (Visma Connect): client id "isv_...",
  // client secret, and the redirect URI registered there, which must be this API's /api/v1/accounting/dinero/callback.
  DINERO_CLIENT_ID: process.env.DINERO_CLIENT_ID?.trim() || "",
  DINERO_CLIENT_SECRET: process.env.DINERO_CLIENT_SECRET?.trim() || "",
  DINERO_REDIRECT_URI:
    process.env.DINERO_REDIRECT_URI?.trim() || `${(process.env.BETTER_AUTH_URL || "http://localhost:5000").replace(/\/+$/, "")}/api/v1/accounting/dinero/callback`,
  DINERO_API_BASE_URL: (process.env.DINERO_API_BASE_URL?.trim() || "https://api.dinero.dk").replace(/\/+$/, ""),
  DINERO_AUTH_BASE_URL: (process.env.DINERO_AUTH_BASE_URL?.trim() || "https://connect.visma.com").replace(/\/+$/, ""),

  // Number of reverse-proxy hops to trust for client IPs (rate limiting). 0 = connect directly.
  // Set to 1 behind a single load balancer / Nginx. Trusting a proxy that isn't there lets clients
  // spoof X-Forwarded-For and bypass per-IP rate limits.
  TRUST_PROXY: Number.isInteger(Number(process.env.TRUST_PROXY)) ? Number(process.env.TRUST_PROXY || 0) : 0,
};

if (
  NODE_ENV === "production" &&
  env.CVR_API_BASE_URL.startsWith("http://") &&
  (env.CVR_API_USER || env.CVR_API_TOKEN)
) {
  console.warn(
    "[security] CVR_API_BASE_URL uses plain HTTP, so Virk credentials are sent unencrypted. Use an https:// endpoint if your Virk access supports it."
  );
}

export function isAllowedOrigin(origin) {
  if (!origin) return true;
  const clean = origin.replace(/\/+$/, "");
  if (env.CLIENT_ORIGINS.includes(clean)) return true;

  if (NODE_ENV === "development") {
    try {
      const parsed = new URL(clean);
      const host = parsed.hostname.toLowerCase();
      const isLocalHost =
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host === "[::1]" ||
        /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && isLocalHost) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export default env;
