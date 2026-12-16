import crypto from "crypto";
import { and, desc, eq, isNull, lt, ne, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { env } from "../config/env.js";
import { cvrVerifications, user } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { recordConfigAudit } from "../utils/audit.js";
import { maskEmail } from "../utils/html.js";
import { isMailerConfigured, sendCvrVerificationEmail } from "../config/mailer.js";
import { lookupCvr } from "./cvr.service.js";

const CODE_TTL_MINUTES = 30;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 60;

function hashCode(code) {
  return crypto.createHmac("sha256", env.BETTER_AUTH_SECRET).update(String(code)).digest("hex");
}

/** An account that never confirmed its email may hold on to a CVR number for this long. */
const ABANDONED_SIGNUP_HOURS = 24;

/**
 * The account that has claimed `cvr`, or null. A sign-up whose email was never confirmed and that is
 * more than a day old does not count: anyone can type somebody else's CVR, and it must not keep the
 * real company out. With `releaseAbandoned` that claim is also removed.
 */
export async function findCvrHolder(cvr, { excludeUserId = null, releaseAbandoned = false } = {}) {
  const [holder] = await db
    .select({ id: user.id, emailVerified: user.emailVerified, cvrVerifiedAt: user.cvrVerifiedAt, createdAt: user.createdAt })
    .from(user)
    .where(excludeUserId ? and(eq(user.cvr, cvr), ne(user.id, excludeUserId)) : eq(user.cvr, cvr))
    .limit(1);
  if (!holder) return null;
  const abandoned =
    !holder.emailVerified && !holder.cvrVerifiedAt && Date.now() - new Date(holder.createdAt).getTime() > ABANDONED_SIGNUP_HOURS * 3_600_000;
  if (!abandoned) return holder;
  if (releaseAbandoned) await releaseCvr(holder.id, cvr, { reason: "email never confirmed" });
  return null;
}

async function releaseCvr(userId, cvr, { reason, actorUserId = userId }) {
  return db.transaction(async (tx) => {
    const [released] = await tx
      .update(user)
      .set({ cvr: null, cvrVerificationMethod: null, updatedAt: new Date() })
      .where(and(eq(user.id, userId), eq(user.cvr, cvr), isNull(user.cvrVerifiedAt)))
      .returning({ id: user.id });
    if (!released) return false;
    await recordConfigAudit(tx, { merchantId: userId, actorUserId, entityType: "cvr_ownership", entityId: cvr, action: "release", oldValues: { cvr }, newValues: { reason } });
    return true;
  });
}

/** Admin: takes an unproven CVR away from an account, e.g. when the real company asks for it. */
export async function adminReleaseMerchantCvr(adminUserId, merchantId) {
  const merchant = await loadMerchant(merchantId);
  if (!merchant.cvr) throw new ApiError(400, "This account has no CVR linked yet.");
  if (merchant.cvrVerifiedAt) throw new ApiError(409, "This account has proven that it owns the company, so the CVR cannot be released.");
  if (!(await releaseCvr(merchantId, merchant.cvr, { reason: "released by StarPay", actorUserId: adminUserId }))) {
    throw new ApiError(409, "The CVR could not be released. Reload the list and try again.");
  }
  return { released: true, cvr: merchant.cvr };
}

async function loadMerchant(userId) {
  const [row] = await db
    .select({
      id: user.id, cvr: user.cvr, companyName: user.companyName, isCryptoOnly: user.isCryptoOnly,
      cvrVerifiedAt: user.cvrVerifiedAt, cvrVerificationMethod: user.cvrVerificationMethod,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!row) throw new ApiError(404, "User account not found.");
  return row;
}

export async function isCvrVerified(userId) {
  const merchant = await loadMerchant(userId);
  return Boolean(merchant.cvrVerifiedAt);
}

/** Sends a one-time code to the email registered for the company in the CVR register (Virk). */
export async function sendCvrOwnershipCode(userId) {
  const merchant = await loadMerchant(userId);
  if (!merchant.cvr) throw new ApiError(400, "Link a CVR number to your account first.");
  if (merchant.cvrVerifiedAt) throw new ApiError(409, "Company ownership is already verified.");
  if (merchant.cvr === "00000000") {
    throw new ApiError(400, "Accounts without a Danish CVR are approved by StarPay and have no CVR to verify.");
  }

  const [recent] = await db
    .select({ createdAt: cvrVerifications.createdAt })
    .from(cvrVerifications)
    .where(eq(cvrVerifications.userId, userId))
    .orderBy(desc(cvrVerifications.createdAt))
    .limit(1);
  if (recent && Date.now() - new Date(recent.createdAt).getTime() < RESEND_COOLDOWN_SECONDS * 1000) {
    throw new ApiError(429, `Please wait a minute before requesting a new code.`);
  }

  const record = await lookupCvr(merchant.cvr);
  const registeredEmail = record?.registeredEmail?.trim().toLowerCase();
  if (!registeredEmail) {
    throw new ApiError(
      422,
      "The CVR register has no email address for this company, so ownership cannot be verified by email. Contact StarPay support for manual verification."
    );
  }

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  await db.transaction(async (tx) => {
    // Only the newest code is valid.
    await tx
      .update(cvrVerifications)
      .set({ consumedAt: new Date() })
      .where(and(eq(cvrVerifications.userId, userId), isNull(cvrVerifications.consumedAt)));
    await tx.insert(cvrVerifications).values({
      userId,
      cvr: merchant.cvr,
      sentTo: registeredEmail,
      codeHash: hashCode(code),
      expiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000),
    });
  });

  const { delivered } = await sendCvrVerificationEmail({
    email: registeredEmail,
    code,
    companyName: record.companyName || merchant.companyName,
    cvr: merchant.cvr,
  });

  return {
    sentTo: maskEmail(registeredEmail),
    delivered,
    expiresInMinutes: CODE_TTL_MINUTES,
    // Only exposed when no mail transport exists outside production (local dev and automated tests).
    ...(env.NODE_ENV !== "production" && !isMailerConfigured() ? { devCode: code } : {}),
  };
}

export async function verifyCvrOwnershipCode(userId, code) {
  const merchant = await loadMerchant(userId);
  if (merchant.cvrVerifiedAt) return { verified: true, alreadyVerified: true };

  const [pending] = await db
    .select()
    .from(cvrVerifications)
    .where(and(eq(cvrVerifications.userId, userId), isNull(cvrVerifications.consumedAt)))
    .orderBy(desc(cvrVerifications.createdAt))
    .limit(1);
  if (!pending || pending.cvr !== merchant.cvr) throw new ApiError(400, "No active verification code. Request a new one.");
  if (new Date(pending.expiresAt).getTime() < Date.now()) throw new ApiError(400, "The code has expired. Request a new one.");
  // Count the attempt before looking at the code, in one statement: many guesses sent at the same time
  // can then never get more than MAX_ATTEMPTS tries between them.
  const [counted] = await db
    .update(cvrVerifications)
    .set({ attempts: sql`${cvrVerifications.attempts} + 1` })
    .where(and(eq(cvrVerifications.id, pending.id), isNull(cvrVerifications.consumedAt), lt(cvrVerifications.attempts, MAX_ATTEMPTS)))
    .returning({ attempts: cvrVerifications.attempts });
  if (!counted) throw new ApiError(429, "Too many wrong attempts. Request a new code.");

  const expected = Buffer.from(pending.codeHash, "hex");
  const actual = Buffer.from(hashCode(String(code).trim()), "hex");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    const left = MAX_ATTEMPTS - counted.attempts;
    throw new ApiError(400, left > 0 ? `Wrong code. ${left} attempt(s) left.` : "Wrong code. Request a new one.");
  }

  await db.transaction(async (tx) => {
    const now = new Date();
    await tx.update(cvrVerifications).set({ consumedAt: now }).where(eq(cvrVerifications.id, pending.id));
    await tx
      .update(user)
      .set({ cvrVerifiedAt: now, cvrVerificationMethod: "virk_email", updatedAt: now })
      .where(eq(user.id, userId));
    await recordConfigAudit(tx, {
      merchantId: userId,
      entityType: "cvr_ownership",
      entityId: merchant.cvr,
      action: "verify",
      newValues: { method: "virk_email", sentTo: maskEmail(pending.sentTo) },
    });
  });
  return { verified: true };
}

/** Admin: merchants with a CVR that is not yet verified (manual review queue). */
export async function listUnverifiedMerchants() {
  return db
    .select({ id: user.id, email: user.email, name: user.name, companyName: user.companyName, cvr: user.cvr, createdAt: user.createdAt })
    .from(user)
    .where(and(sql`${user.cvr} IS NOT NULL`, isNull(user.cvrVerifiedAt)))
    .orderBy(desc(user.createdAt))
    .limit(200);
}

/** Admin: manual verification (e.g. after checking documents when Virk has no email). */
export async function adminVerifyMerchantCvr(adminUserId, merchantId) {
  const merchant = await loadMerchant(merchantId);
  if (!merchant.cvr) throw new ApiError(400, "This account has no CVR linked yet.");
  if (merchant.cvrVerifiedAt) return { verified: true, alreadyVerified: true };
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.update(user).set({ cvrVerifiedAt: now, cvrVerificationMethod: "admin", updatedAt: now }).where(eq(user.id, merchantId));
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId: adminUserId,
      entityType: "cvr_ownership",
      entityId: merchant.cvr,
      action: "verify",
      newValues: { method: "admin" },
    });
  });
  return { verified: true };
}
