import nodemailer from "nodemailer";
import { env } from "./env.js";
import { ApiError } from "../utils/ApiError.js";

let transporter = null;

// 1. Google Gmail SMTP configuration
if (env.GMAIL_USER && env.GMAIL_APP_PASSWORD) {
  transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: env.GMAIL_USER,
      pass: env.GMAIL_APP_PASSWORD,
    },
  });
}
// 2. Generic SMTP fallback configuration
else if (env.SMTP_HOST && env.SMTP_USER) {
  transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    auth: {
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
    },
  });
}

import { escapeHtml } from "../utils/html.js";

export function isMailerConfigured() {
  return transporter !== null;
}

let verified = { at: 0, ok: false };
/** Signs in to the mail server without sending anything. Cached for five minutes. */
export async function verifyMailer() {
  if (!transporter) return null;
  if (Date.now() - verified.at > 5 * 60_000) {
    const ok = await Promise.race([
      transporter.verify().then(() => true, () => false),
      new Promise((resolve) => setTimeout(resolve, 5000, false).unref()),
    ]);
    verified = { at: Date.now(), ok };
  }
  return verified.ok;
}

/**
 * Generic transactional email. Returns { delivered } so callers can tell the user when email is
 * not configured in development. In production a missing or failing transport is an error.
 */
export async function sendMail({ to, subject, html, text }) {
  if (!transporter) {
    if (env.NODE_ENV === "production") {
      throw new ApiError(500, "Email transport is not configured.");
    }
    if (env.NODE_ENV === "development") {
      console.log(`
[DEV STARPAY EMAIL] (not sent: no transport configured) To: ${to} | Subject: ${subject}
`);
    }
    return { delivered: false };
  }
  try {
    await transporter.sendMail({ from: env.EMAIL_FROM || env.GMAIL_USER, to, subject, html, text });
    return { delivered: true };
  } catch (err) {
    console.error("Failed to send email via SMTP/Gmail:", err.message);
    if (env.NODE_ENV === "production") {
      throw new ApiError(502, "Failed to deliver the email. Please try again shortly.");
    }
    return { delivered: false };
  }
}

/** Sends the CVR ownership code to the email registered for the company on Virk. */
export async function sendCvrVerificationEmail({ email, code, companyName, cvr }) {
  if (env.NODE_ENV === "development") {
    console.log(`
[DEV STARPAY CVR VERIFICATION] CVR ${cvr} -> ${email} | code [ ${code} ]
`);
  }
  const safeCompany = escapeHtml(companyName || "");
  return sendMail({
    to: email,
    subject: `StarPay: bekræft ejerskab af CVR ${cvr}`,
    text: `Nogen har oprettet en StarPay-konto for ${companyName || "virksomheden"} (CVR ${cvr}). Koden er: ${code}. Den udløber om 30 minutter. Hvis det ikke var jer, kan I ignorere denne mail.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
        <h2 style="color:#1a1a1a;">Bekræft ejerskab af CVR ${escapeHtml(cvr)}</h2>
        <p>Nogen har oprettet en StarPay-konto for <strong>${safeCompany}</strong>. Denne mail er sendt til den e-mailadresse, der er registreret for virksomheden i CVR-registeret.</p>
        <div style="font-size:28px;font-weight:bold;letter-spacing:4px;color:#2563eb;background:#eff6ff;padding:12px;text-align:center;border-radius:6px;margin:20px 0;">${escapeHtml(code)}</div>
        <p style="color:#666;font-size:14px;">Koden udløber om 30 minutter. Hvis det ikke var jer, så ignorer denne mail. Kontoen kan ikke registrere salg uden koden.</p>
      </div>`,
  });
}

/**
 * Sends OTP verification emails for sign-in, account verification, and password reset.
 */
export async function sendOtpEmail({ email, otp, type }) {
  const subjects = {
    "sign-in": "Your StarPay Login Code",
    "email-verification": "Verify Your StarPay Account",
    "forget-password": "Reset Your StarPay Password",
    "change-email": "Confirm Your Email Change",
  };

  const subject = subjects[type] || "Your StarPay Verification Code";

  // Log OTP codes only in development so secrets never leak to production logs
  if (env.NODE_ENV === "development") {
    console.log("\n=======================================================");
    console.log(`[DEV STARPAY EMAIL] ${subject}`);
    console.log(`To:   ${email}`);
    console.log(`Type: ${type}`);
    console.log(`OTP:  [ ${otp} ] (Valid for 15 minutes)`);
    console.log("=======================================================\n");
  }

  if (!transporter) {
    if (env.NODE_ENV === "production") {
      throw new ApiError(500, "Email transport is not configured.");
    }
    return;
  }

  const safeType = escapeHtml(type);
  const safeOtp = escapeHtml(otp);

  try {
    await transporter.sendMail({
      from: env.EMAIL_FROM || env.GMAIL_USER,
      to: email,
      subject,
      text: `Your StarPay verification code is: ${otp}. It will expire in 15 minutes.`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
          <h2 style="color: #1a1a1a;">StarPay Verification</h2>
          <p>You requested a code for <strong>${safeType}</strong>.</p>
          <div style="font-size: 28px; font-weight: bold; letter-spacing: 4px; color: #2563eb; background: #eff6ff; padding: 12px; text-align: center; border-radius: 6px; margin: 20px 0;">
            ${safeOtp}
          </div>
          <p style="color: #666; font-size: 14px;">This code is valid for 15 minutes. If you did not request this, please ignore this email.</p>
        </div>
      `,
    });
  } catch (err) {
    console.error("Failed to send email via SMTP/Gmail:", err.message);
    if (env.NODE_ENV === "production") {
      throw new ApiError(502, "Failed to deliver verification email. Please try again shortly.");
    }
  }
}
