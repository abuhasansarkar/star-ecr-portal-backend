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

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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
