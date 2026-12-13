import { readFileSync } from "node:fs";

/**
 * Backend version from package.json (read once at start-up). Shown on the portal's Settings page via
 * /api/v1/health, returned by the root route and written to SAF-T exports as softwareVersion.
 */
export const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    return String(pkg.version || "1.0.0");
  } catch {
    return "1.0.0";
  }
})();

/** When this server process started. */
export const STARTED_AT = new Date().toISOString();
