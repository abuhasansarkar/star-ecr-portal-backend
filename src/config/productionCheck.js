import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { env } from "./env.js";
import { isMailerConfigured } from "./mailer.js";
import { isEncryptionKey } from "../utils/secretBox.js";

/**
 * Lists settings a real production deployment still needs. "error" items break a feature for
 * merchants (sign-up emails, legal invoices, sign-in cookies); "warning" items are deliberate
 * limitations worth knowing about. Pure function, so it is easy to test.
 */
export function collectConfigIssues(e = env, { mailerConfigured = isMailerConfigured(), saftDir = resolve(process.cwd(), "compliance", "saft") } = {}) {
  const issues = [];
  if (e.NODE_ENV === "production") {
    for (const key of ["ENABLE_MOCK_CVR", "PAYMENT_SIMULATOR_ALLOW_LIVE", "SAFT_ALLOW_DEV_SIGNING_KEY"]) {
      if (e[key]) issues.push({ level: "error", key, message: "Disable this development option in production." });
    }
  }
  const add = (level, key, message) => issues.push({ level, key, message });

  if (!mailerConfigured) {
    add("error", "SMTP", "No email transport (GMAIL_USER/GMAIL_APP_PASSWORD or SMTP_HOST/SMTP_USER/SMTP_PASS): sign-up codes, password reset, receipts and alerts cannot be sent.");
  }
  if (!e.BILLING_SELLER_CVR || !e.BILLING_SELLER_ADDRESS || !e.BILLING_SELLER_NAME) {
    add("error", "BILLING_SELLER_*", "Set BILLING_SELLER_NAME, BILLING_SELLER_CVR and BILLING_SELLER_ADDRESS: Danish invoices must show the seller's legal name, address and CVR.");
  }
  if (e.BILLING_PROVIDER === "manual" && !e.BILLING_BANK_ACCOUNT) {
    add("error", "BILLING_BANK_ACCOUNT", "Invoices are paid by bank transfer, but no BILLING_BANK_ACCOUNT is printed on them.");
  }
  if (!e.BILLING_PRICES_CONFIGURED) {
    add("warning", "BILLING_PRICE_*", "Set BILLING_PRICE_STARTER, BILLING_PRICE_BUSINESS and BILLING_PRICE_PRO (DKK excl. VAT per month); the built-in defaults are placeholders.");
  }
  if (!e.BILLING_SELLER_EMAIL) {
    add("warning", "BILLING_SELLER_EMAIL", "No contact email is printed on invoices.");
  }
  const insecureOrigins = e.CLIENT_ORIGINS.filter((o) => !o.startsWith("https://") || /localhost|127\.0\.0\.1/.test(o));
  if (insecureOrigins.length) {
    add("error", "CLIENT_URL", `Portal origin(s) ${insecureOrigins.join(", ")} are not public https URLs; sign-in cookies (SameSite=None; Secure) need https.`);
  }
  if (!e.BETTER_AUTH_URL.startsWith("https://")) {
    add("error", "BETTER_AUTH_URL", "BETTER_AUTH_URL must be the public https URL of this API.");
  }
  if (!e.CVR_API_TOKEN && !(e.CVR_API_USER && e.CVR_API_PASSWORD)) {
    add("error", "CVR_API_*", "No Virk CVR credentials: new merchants cannot be checked against the company register.");
  }
  if (e.BILLING_PROVIDER === "simulated") {
    add("error", "BILLING_PROVIDER", "BILLING_PROVIDER=simulated marks every subscription invoice paid without any money moving.");
  }
  if (e.PAYMENT_PROVIDER === "simulated") {
    add(
      "warning",
      "PAYMENT_PROVIDER",
      e.PAYMENT_SIMULATOR_ALLOW_LIVE
        ? "PAYMENT_SIMULATOR_ALLOW_LIVE=true: live card sales are approved by the simulator and no money moves. Demos only."
        : "Card payments use the simulator, so only training card sales are possible until a payment provider is integrated."
    );
  } else if (e.PAYMENT_SIMULATOR_ALLOW_LIVE) {
    add("warning", "PAYMENT_SIMULATOR_ALLOW_LIVE", "PAYMENT_SIMULATOR_ALLOW_LIVE is set but has no effect with a real provider; remove it.");
  }
  if (e.ECONOMIC_APP_SECRET_TOKEN || e.ECONOMIC_INSTALLATION_URL) {
    if (!e.ECONOMIC_APP_SECRET_TOKEN || !/^https:\/\//.test(e.ECONOMIC_INSTALLATION_URL || "") || !isEncryptionKey(e.ACCOUNTING_ENCRYPTION_KEY)) {
      add("error", "ECONOMIC_*", "e-conomic needs ECONOMIC_APP_SECRET_TOKEN, ECONOMIC_INSTALLATION_URL (https) and ACCOUNTING_ENCRYPTION_KEY (32 bytes, base64); merchants cannot connect until all three are set.");
    }
    for (const key of ["ECONOMIC_API_BASE_URL", "ECONOMIC_OPENAPI_BASE_URL"]) {
      if (e[key] && !/^https:\/\//.test(e[key])) add("error", key, "Must be https: the access tokens to the merchants' books are sent to it.");
    }
  }
  if (e.DINERO_CLIENT_ID || e.DINERO_CLIENT_SECRET) {
    if (!e.DINERO_CLIENT_ID || !e.DINERO_CLIENT_SECRET || !isEncryptionKey(e.ACCOUNTING_ENCRYPTION_KEY)) {
      add("error", "DINERO_*", "Dinero needs DINERO_CLIENT_ID, DINERO_CLIENT_SECRET and ACCOUNTING_ENCRYPTION_KEY (32 bytes, base64); merchants cannot connect until all three are set.");
    }
    if (!/^https:\/\//.test(e.DINERO_REDIRECT_URI || "")) {
      add("error", "DINERO_REDIRECT_URI", "Must be the public https address of /api/v1/accounting/dinero/callback, exactly as registered in Visma Developer Portal.");
    }
    for (const key of ["DINERO_API_BASE_URL", "DINERO_AUTH_BASE_URL"]) {
      if (e[key] && !/^https:\/\//.test(e[key])) add("error", key, "Must be https: the access tokens to the merchants' books are sent to it.");
    }
  }
  if (!e.GOOGLE_CLIENT_ID || !e.GOOGLE_CLIENT_SECRET) {
    add("warning", "GOOGLE_CLIENT_*", "Google sign-in is not configured (email and password still work).");
  }
  if (e.TRUST_PROXY === 0) {
    add("warning", "TRUST_PROXY", "TRUST_PROXY=0. Behind a load balancer or reverse proxy set it to the number of proxy hops, or every client shares one rate-limit bucket.");
  }
  if (!e.DB_SSL && e.DATABASE_URL && !/sslmode=(require|verify)/.test(e.DATABASE_URL) && !/@(localhost|127\.0\.0\.1|postgres)[:/]/.test(e.DATABASE_URL)) {
    add("warning", "DB_SSL", "The database is remote but TLS is not enabled (DB_SSL=true or sslmode=require).");
  }
  if (!e.SAFT_SIGNING_KEY_PATH || !e.SAFT_SIGNING_CERT_PATH) {
    add(
      "error",
      "SAFT_SIGNING_*",
      e.SAFT_ALLOW_DEV_SIGNING_KEY
        ? "SAFT_ALLOW_DEV_SIGNING_KEY=true: sales are signed with a development key that SKAT does not accept. Set SAFT_SIGNING_KEY_PATH and SAFT_SIGNING_CERT_PATH (OCES3 organisation certificate)."
        : "No OCES3 signing certificate (SAFT_SIGNING_KEY_PATH, SAFT_SIGNING_CERT_PATH): every sale must be digitally signed, so sales are refused until it is set."
    );
  }
  const hasXsd = existsSync(saftDir) && readdirSync(saftDir).some((f) => f.toLowerCase().endsWith(".xsd"));
  if (!hasXsd) {
    add("warning", "SAF-T XSD", "The official SAF-T Cash Register XSD is not in compliance/saft/, so exports are only checked for well-formed XML.");
  }
  if (!e.JOBS_ENABLED) {
    add("warning", "JOBS_ENABLED", "Background jobs are off: renewals, overdue checks and alert emails only run when merchants open the portal.");
  }
  return issues;
}

/**
 * Prints the production readiness of the configuration at start-up. With
 * REQUIRE_COMPLETE_CONFIG=true any "error" item stops the server (recommended for real production).
 */
export function checkProductionConfig() {
  if (env.NODE_ENV !== "production") return [];
  const issues = collectConfigIssues();
  if (!issues.length) {
    console.log("[config] Production configuration complete.");
    return issues;
  }
  for (const i of issues) {
    (i.level === "error" ? console.error : console.warn)(`[config] ${i.level.toUpperCase()} ${i.key}: ${i.message}`);
  }
  const errors = issues.filter((i) => i.level === "error");
  if (errors.length && (env.REQUIRE_COMPLETE_CONFIG || env.ENABLE_MOCK_CVR || env.PAYMENT_SIMULATOR_ALLOW_LIVE || env.SAFT_ALLOW_DEV_SIGNING_KEY)) {
    throw new Error(`Production configuration incomplete (${errors.map((i) => i.key).join(", ")}). Fix the settings above.`);
  }
  if (errors.length) {
    console.warn("[config] Starting anyway. Set REQUIRE_COMPLETE_CONFIG=true to refuse to start with an incomplete configuration.");
  }
  return issues;
}
