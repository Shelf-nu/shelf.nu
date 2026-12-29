/**
 * The fetch the live Supabase client uses, which keeps a server problem from
 * signing the person out.
 *
 * supabase-js deletes the stored session on every failed token refresh, except
 * a network failure and a few gateway answers such as 503. Supabase Auth
 * refuses a refresh token with a 400, but a 500 or a 429 means it never judged
 * the token. This fetch answers such a refresh with a 503, so supabase-js
 * keeps the session and tries again later. Every other request and answer
 * passes through unchanged, so a refused token still signs the person out and
 * a password sign-in still shows its own error.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./supabase.ts} the wiring
 * @see {@link file://./supabase.test.ts}
 */

/** How supabase-js addresses a token refresh, on every Supabase project. */
const TOKEN_REFRESH = "/auth/v1/token?grant_type=refresh_token";

/**
 * Answers below 500 that say nothing about the refresh token: the request
 * timed out (408), gave way to another refresh of the same session (409), or
 * was rate-limited (429).
 */
const NOT_JUDGED_STATUSES = new Set([408, 409, 429]);

/**
 * How long a rate-limited phone waits before it sends the next refresh. By
 * default Supabase Auth allows one more refresh per IP address every two
 * seconds, so by then there usually is room. supabase-js alone would retry
 * four times within two seconds, and a person opening the app waits for this.
 */
const RATE_LIMIT_PAUSE_MS = 5_000;

/** The answer supabase-js reads as "try again later, keep the session". */
function tryAgainLater(): Response {
  return new Response(null, { status: 503 });
}

/**
 * Builds the fetch for one Supabase client. The rate-limit pause belongs to
 * that client, so switching servers starts without one.
 *
 * @returns A fetch to pass as the client's `global.fetch`
 */
export function createTokenRefreshFetch(): typeof fetch {
  let rateLimitedAt = -Infinity;
  return async (input, init) => {
    if (!String(input).includes(TOKEN_REFRESH)) return fetch(input, init);
    // Below zero when the phone's clock was set back: that ends the pause,
    // which would otherwise last as long as the clock moved.
    const sinceRateLimit = Date.now() - rateLimitedAt;
    if (sinceRateLimit >= 0 && sinceRateLimit < RATE_LIMIT_PAUSE_MS) {
      return tryAgainLater();
    }

    const response = await fetch(input, init);
    if (response.status === 429) rateLimitedAt = Date.now();
    return response.status >= 500 || NOT_JUDGED_STATUSES.has(response.status)
      ? tryAgainLater()
      : response;
  };
}
