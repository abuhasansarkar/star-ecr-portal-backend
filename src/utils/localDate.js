import { env } from "../config/env.js";

/** Calendar day (YYYY-MM-DD) in the shop's time zone, not UTC: Danish midnight is 22:00/23:00 UTC. */
export function localDateString(date = new Date(), timeZone = env.DEFAULT_TIMEZONE) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
