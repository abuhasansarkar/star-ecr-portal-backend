/**
 * POS staff access limits: an optional end date, allowed weekdays and a daily time window,
 * all in Danish time (Europe/Copenhagen). Days are a bitmask: bit 0 = Monday … bit 6 = Sunday.
 */
export const STAFF_TIME_ZONE = "Europe/Copenhagen";
export const ALL_DAYS = 0b1111111;
const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAY_INDEX = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

/** Weekday index (0 = Monday) and minutes since midnight in Danish time. */
export function copenhagenClock(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: STAFF_TIME_ZONE, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  return { day: WEEKDAY_INDEX[parts.weekday], minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

/** "Mon–Fri", "Mon, Wed, Sat", "every day". */
export function describeDays(mask) {
  if (mask == null || (mask & ALL_DAYS) === ALL_DAYS) return "every day";
  const days = DAY_NAMES.map((d, i) => ((mask >> i) & 1 ? i : -1)).filter((i) => i >= 0);
  if (!days.length) return "no days";
  const contiguous = days.every((d, i) => i === 0 || d === days[i - 1] + 1);
  return contiguous && days.length > 2 ? `${DAY_NAMES[days[0]]}–${DAY_NAMES[days.at(-1)]}` : days.map((d) => DAY_NAMES[d]).join(", ");
}

export function describeSchedule(staff) {
  const days = describeDays(staff.loginDays);
  return staff.loginFrom && staff.loginTo ? `${days} ${staff.loginFrom}–${staff.loginTo}` : days;
}

export function hasSchedule(staff) {
  return (staff.loginDays != null && (staff.loginDays & ALL_DAYS) !== ALL_DAYS) || Boolean(staff.loginFrom && staff.loginTo);
}

export function isExpired(staff, now = new Date()) {
  return Boolean(staff.expiresAt && new Date(staff.expiresAt).getTime() <= now.getTime());
}

/**
 * True when `now` is inside the allowed days and hours. A window that crosses midnight
 * (22:00–02:00) belongs to the day it starts on, so Friday 22:00–02:00 allows Saturday 01:00.
 */
export function isWithinSchedule(staff, now = new Date()) {
  const mask = staff.loginDays == null ? ALL_DAYS : staff.loginDays;
  const { day, minutes } = copenhagenClock(now);
  const allowed = (d) => ((mask >> d) & 1) === 1;
  if (!(staff.loginFrom && staff.loginTo)) return allowed(day);
  const from = toMinutes(staff.loginFrom);
  const to = toMinutes(staff.loginTo);
  if (from === to) return allowed(day);
  if (from < to) return allowed(day) && minutes >= from && minutes < to;
  // Crosses midnight: evening part today, or the early-morning part of a window that started yesterday.
  if (minutes >= from) return allowed(day);
  if (minutes < to) return allowed((day + 6) % 7);
  return false;
}

/** Danish date for messages, e.g. 31.12.2026. */
export function formatDanishDate(value) {
  return new Intl.DateTimeFormat("da-DK", { timeZone: STAFF_TIME_ZONE, day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(value));
}

/** "2026-12-31" → the instant that day ends in Danish time (00:00 the next day). Full ISO timestamps pass through. */
export function parseStaffExpiry(value) {
  if (value == null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(value);
  const [y, m, d] = value.split("-").map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d + 1, 0, 0));
  // Offset of Copenhagen from UTC at that moment (+60 or +120 minutes).
  const local = new Date(guess.toLocaleString("en-US", { timeZone: STAFF_TIME_ZONE }));
  const utc = new Date(guess.toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess.getTime() - (local.getTime() - utc.getTime()));
}

/** Last day the account may be used, e.g. 31.12.2026 (the stored expiry is 00:00 the day after). */
export function formatExpiryDay(expiresAt) {
  return formatDanishDate(new Date(new Date(expiresAt).getTime() - 1));
}

/** "2026-12-08" → the instant that day starts in Danish time. */
export function danishDayStart(value) {
  const [y, m, d] = value.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  return parseStaffExpiry(prev);
}
