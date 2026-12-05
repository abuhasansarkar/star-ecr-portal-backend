/** Escapes text for safe interpolation into HTML (merchant- and customer-controlled values). */
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const dkkFormatter = new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 123450 øre -> "1.234,50" (Danish grouping and decimal comma). */
export function formatOreDa(ore) {
  return dkkFormatter.format(Math.round(Number(ore) || 0) / 100);
}

/** Basis points -> "25" / "12,5" (VAT percentage without trailing zeros). */
export function formatBpsDa(bps) {
  return new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 }).format((Number(bps) || 0) / 100);
}

/** Date -> "05.12.2026 14:03:27" in the given IANA time zone (default Europe/Copenhagen). */
export function formatDateTimeDa(value, timeZone = "Europe/Copenhagen") {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  let zone = timeZone || "Europe/Copenhagen";
  try {
    new Intl.DateTimeFormat("da-DK", { timeZone: zone });
  } catch {
    zone = "Europe/Copenhagen";
  }
  const parts = new Intl.DateTimeFormat("da-DK", {
    timeZone: zone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return `${get("day")}.${get("month")}.${get("year")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

/** "info@company.dk" -> "i***@company.dk" (shown to the merchant without revealing the address). */
export function maskEmail(email) {
  const [local, domain] = String(email || "").split("@");
  if (!domain) return "***";
  return `${local.slice(0, 1)}${"*".repeat(Math.max(2, Math.min(local.length - 1, 6)))}@${domain}`;
}
