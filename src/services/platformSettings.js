import { pool } from "../config/db.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";

/**
 * Non-secret platform configuration that Super Admins change in the console. Each setting here is used
 * by the code; credentials and provider configuration stay in the environment.
 */
export const SETTINGS = {
  support_access_minutes: { default: 30, min: 5, max: 120 },
  support_request_hours: { default: 24, min: 1, max: 72 },
  device_offline_minutes: { default: env.REGISTER_OFFLINE_AFTER_MINUTES, min: 2, max: 1440 },
  certificate_warning_days: { default: 60, min: 7, max: 365 },
  z_report_overdue_hours: { default: 36, min: 12, max: 168 },
  trial_expiring_days: { default: 14, min: 1, max: 60 },
};

export async function getSettings(db = pool) {
  const { rows } = await db.query("SELECT key,value FROM platform_settings");
  const saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return Object.fromEntries(Object.entries(SETTINGS).map(([key, s]) => [key, Number(saved[key] ?? s.default)]));
}

export function parseSetting(key, raw) {
  const setting = Object.hasOwn(SETTINGS, key) ? SETTINGS[key] : null;
  if (!setting) throw new ApiError(404, "Unknown setting.");
  const value = typeof raw === "number" ? raw : NaN;
  if (!Number.isInteger(value) || value < setting.min || value > setting.max) {
    throw new ApiError(400, `Enter a whole number from ${setting.min} to ${setting.max}.`);
  }
  return value;
}
