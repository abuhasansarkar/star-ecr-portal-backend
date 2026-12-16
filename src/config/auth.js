import { env, isAllowedOrigin } from "./env.js";
import { betterAuth } from "better-auth";
import { emailOTP, twoFactor } from "better-auth/plugins";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "./db.js";
import * as schema from "../db/schema.js";
import { eq } from "drizzle-orm";
import { sendOtpEmail } from "./mailer.js";
import { requireTwoFactorOnEverySignIn } from "./twoFactorSignIn.js";

const socialProviders = {};

if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
  socialProviders.google = {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
  };
  if (env.NODE_ENV === "development") {
    console.log("Google OAuth configured.");
  }
} else if (env.NODE_ENV === "development") {
  console.warn("Google OAuth is NOT configured — missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET.");
}

const isHttpsProduction =
  env.NODE_ENV === "production" && env.BETTER_AUTH_URL.startsWith("https://");

const isCrossOriginProd = (() => {
  if (!isHttpsProduction) return false;
  try {
    const authOrigin = new URL(env.BETTER_AUTH_URL).origin;
    return env.CLIENT_ORIGINS.some((o) => new URL(o).origin !== authOrigin);
  } catch {
    return false;
  }
})();

export const auth = betterAuth({
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
      twoFactor: schema.twoFactor,
    },
    usePlural: false,
  }),
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  trustedOrigins: (request) => {
    const origins = new Set(env.CLIENT_ORIGINS);
    const reqOrigin = request?.headers?.get?.("origin");
    if (reqOrigin && isAllowedOrigin(reqOrigin)) {
      origins.add(reqOrigin.replace(/\/+$/, ""));
    }
    return [...origins];
  },
  // Shop computers are often shared: a portal sign-in lasts 12 hours and is renewed (at most once an
  // hour) while it is used, so it ends after 12 hours without activity. Better Auth's default is 7 days.
  session: {
    expiresIn: 60 * 60 * 12,
    updateAge: 60 * 60,
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
  },
  account: {
    accountLinking: {
      enabled: true,
      trustedProviders: ["google"],
    },
  },
  socialProviders,
  // A failed Google sign-in (expired or missing state cookie, cancelled consent...) lands on the
  // portal's login page with ?error=<code> instead of Better Auth's bare error page. The portal also
  // sends its own errorCallbackURL; this is the fallback when the state (and so that URL) is lost.
  onAPIError: { errorURL: `${env.CLIENT_URL}/login` },
  ...(isHttpsProduction && {
    advanced: {
      useSecureCookies: true,
      ...(isCrossOriginProd && {
        defaultCookieAttributes: {
          sameSite: "none",
          secure: true,
        },
      }),
    },
  }),
  plugins: [
    emailOTP({
      async sendVerificationOTP({ email, otp, type }) {
        await sendOtpEmail({ email, otp, type });
      },
      otpLength: 6,
      expiresIn: 900, // 15 minutes
      disableSignUp: true,
    }),
    // TOTP authenticator apps with one-time backup codes. Sign-in then needs a second step
    // (POST /api/auth/two-factor/verify-totp or /verify-backup-code) before a session is issued.
    requireTwoFactorOnEverySignIn(
      twoFactor({
        issuer: "StarPay",
        // Google sign-in accounts have no password; their live session is the proof instead.
        allowPasswordless: true,
        backupCodeOptions: { amount: 10, length: 10 },
      }),
      `${env.CLIENT_URL}/login?twoFactor=1`
    ),
  ],
  user: {
    // Company identity fields are server-controlled (input: false): Better Auth's own endpoints
    // (sign-up, update-user) must never let a client set or change a CVR, company details or the
    // crypto-only exemption. They are written only by our controllers after CVR/whitelist checks.
    additionalFields: {
      cvr: { type: "string", required: false, input: false },
      companyName: { type: "string", required: false, input: false },
      addressStreet: { type: "string", required: false, input: false },
      addressNumber: { type: "string", required: false, input: false },
      postCode: { type: "string", required: false, input: false },
      city: { type: "string", required: false, input: false },
      mobileNo: { type: "string", required: false },
      countryCode: { type: "string", required: false },
      isCryptoOnly: { type: "boolean", defaultValue: false, required: false, input: false },
      role: { type: "string", defaultValue: "merchant", required: false, input: false },
      cvrVerifiedAt: { type: "date", required: false, input: false },
      cvrVerificationMethod: { type: "string", required: false, input: false },
    },
  },
  databaseHooks: {
    session: {
      create: {
        // Better Auth passes the new session row: every sign-in (password, Google, 2FA) records the time.
        after: async (session) => {
          if (!session?.userId) return;
          await db
            .update(schema.user)
            .set({ lastLoginAt: new Date() })
            .where(eq(schema.user.id, session.userId))
            .catch(() => undefined); // never fail a sign-in over the "last login" note
        },
      },
    },
  },
});
