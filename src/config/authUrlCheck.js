import { env } from "./env.js";

/**
 * Google sign-in returns to BETTER_AUTH_URL. When that is a localhost address, the sign-in only
 * works for a browser on this same machine using "localhost": from another device, a LAN IP,
 * 127.0.0.1 or a public domain, the state cookie sits on a different host and the callback fails
 * with state_mismatch. These helpers make that visible in the server log.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackHost(hostname) {
  if (!hostname) return false;
  const h = String(hostname).toLowerCase().replace(/\.$/, "");
  return LOOPBACK_HOSTS.has(h) || h.endsWith(".localhost") || /^127\./.test(h);
}

function urlHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export function isLoopbackAuthUrl(authUrl = env.BETTER_AUTH_URL) {
  return isLoopbackHost(urlHostname(authUrl));
}

/** Start-up messages ([] when BETTER_AUTH_URL is a real address). */
export function authUrlStartupWarnings(e = env) {
  if (!isLoopbackAuthUrl(e.BETTER_AUTH_URL)) return [];
  const google = Boolean(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET);
  if (e.NODE_ENV === "production") {
    return [
      `BETTER_AUTH_URL is ${e.BETTER_AUTH_URL}, a localhost address. Sign-in cookies and ${google ? "Google sign-in" : "OAuth callbacks"} will not work for anyone outside this machine. Set it to the public https URL of this API.`,
    ];
  }
  if (!google) return [];
  const portal = e.CLIENT_URL || "http://localhost:3000";
  return [
    `Google sign-in returns to ${e.BETTER_AUTH_URL}, so it only works when the portal is opened at ${portal} on this machine. From 127.0.0.1, a LAN IP or another device it fails with state_mismatch.`,
  ];
}

/**
 * Message for a request that reached the API under another host name than BETTER_AUTH_URL,
 * or null when nothing is wrong (BETTER_AUTH_URL is not localhost, or the request is local too).
 */
export function authHostMismatchWarning(requestHost, authUrl = env.BETTER_AUTH_URL) {
  if (!requestHost || !isLoopbackAuthUrl(authUrl)) return null;
  const host = String(requestHost).replace(/:\d+$/, "");
  if (isLoopbackHost(host)) return null;
  return `The API was reached at "${requestHost}", but BETTER_AUTH_URL is ${authUrl}. Google sign-in started from this address will fail with state_mismatch, and other devices cannot complete it. Set BETTER_AUTH_URL (and the Google redirect URI) to the address people really use.`;
}

/** Express middleware: logs the mismatch once, on the first non-localhost request. */
export function warnOnAuthHostMismatch({ logger = console.warn, authUrl = env.BETTER_AUTH_URL } = {}) {
  let warned = false;
  return (req, _res, next) => {
    if (!warned) {
      const message = authHostMismatchWarning(req.headers.host, authUrl);
      if (message) {
        warned = true;
        logger(`[config] WARNING ${message}`);
      }
    }
    next();
  };
}

export function logAuthUrlStartupWarnings(e = env, logger = console.warn) {
  const messages = authUrlStartupWarnings(e);
  for (const m of messages) logger(`[config] WARNING BETTER_AUTH_URL: ${m}`);
  return messages;
}
