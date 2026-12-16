import { APIError } from "better-auth/api";

/**
 * Better Auth asks for the second factor only after a password sign-in. This adds the two other ways
 * into the portal, emailed sign-in codes and Google, so two-factor login cannot be skipped by
 * choosing another sign-in method.
 *
 * Both reuse the plugin's own check, which removes the new session and sets the short-lived
 * two-factor cookie. Google sign-in is a browser redirect, so the person is sent to
 * `challengeUrl` (the portal's code step) instead of getting a JSON answer.
 */
export function requireTwoFactorOnEverySignIn(plugin, challengeUrl) {
  const original = plugin.hooks?.after?.[0];
  if (!original) throw new Error("Better Auth's twoFactor plugin no longer has its sign-in hook; review twoFactorSignIn.js.");

  const emailCode = {
    matcher: (context) => context.path === "/sign-in/email-otp",
    handler: original.handler,
  };
  const oauth = {
    matcher: (context) => Boolean(context.path?.startsWith("/callback/") && context.context?.newSession?.user?.twoFactorEnabled),
    handler: async (context) => {
      const result = await original.handler(context);
      // A trusted device keeps its session: nothing to change.
      if (!result?.response?.twoFactorRedirect) return result;
      const headers = new Headers(result.headers ?? undefined);
      headers.set("location", challengeUrl);
      return { headers, response: new APIError("FOUND", undefined, { location: challengeUrl }) };
    },
  };
  return { ...plugin, hooks: { ...plugin.hooks, after: [...plugin.hooks.after, emailCode, oauth] } };
}
