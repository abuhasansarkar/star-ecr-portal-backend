import { env } from "../config/env.js";

/**
 * The moment a local day starts. Danish days start at 22:00 or 23:00 UTC, so a period given as dates
 * must be converted here and never by adding "T00:00:00Z".
 */
export function startOfLocalDay(day, timeZone = env.DEFAULT_TIMEZONE) {
  const utcMidnight = Date.parse(`${day}T00:00:00Z`);
  const offsetAt = (ms) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
        .formatToParts(new Date(ms))
        .map((x) => [x.type, x.value])
    );
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  };
  // The second pass settles days on which the clock changes.
  const guess = utcMidnight - offsetAt(utcMidnight);
  return new Date(utcMidnight - offsetAt(guess));
}

/** The last millisecond of a local day. */
export function endOfLocalDay(day, timeZone = env.DEFAULT_TIMEZONE) {
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return new Date(startOfLocalDay(next, timeZone).getTime() - 1);
}

/** Calendar day (YYYY-MM-DD) in the shop's time zone, not UTC: Danish midnight is 22:00/23:00 UTC. */
export function localDateString(date = new Date(), timeZone = env.DEFAULT_TIMEZONE) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
