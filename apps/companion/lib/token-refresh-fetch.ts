/**
 * The fetch the live Supabase client uses, which keeps a server problem from
 * signing the person out.
 *
 * supabase-js deletes the stored session on every failed token refresh, except
 * a network failure and a few gateway answers such as 503. A network failure, a
 * 408, a 409, a 429 or any 5xx means Supabase Auth never judged the refresh
 * token. This fetch turns each of them into one of two answers:
 *
 * - a 503, so supabase-js keeps the session and tries again later
 * - a 400 while the session is being ended ({@link SessionEnding}), so
 *   supabase-js deletes the session and stops retrying
 *
 * A refresh within {@link RATE_LIMIT_PAUSE_MS} of a 429 gets the same answer
 * without being sent. Every other request and answer passes through unchanged,
 * so a refused token still signs the person out and a password sign-in still
 * shows its own error.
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
 * three times within two seconds, and a person opening the app waits for this.
 */
const RATE_LIMIT_PAUSE_MS = 5_000;

/** The answer supabase-js reads as "try again later, keep the session". */
function tryAgainLater(): Response {
  return new Response(null, { status: 503 });
}

/** The answer supabase-js reads as "refused": it deletes the session. */
function refused(): Response {
  return new Response("{}", { status: 400 });
}

/** How the stored session is being ended, if it is. */
export type SessionEnding = {
  /** supabase-js's sign-out was called: an unanswered refresh is not retried. */
  signingOut: boolean;
  /** Aborted when a sign-in starts: no refresh is sent or waited for. */
  signingIn: AbortController;
};

/**
 * Builds the fetch for one Supabase client. The rate-limit pause belongs to
 * that client, so switching servers starts without one.
 *
 * @param ending - Read at every refresh
 * @returns A fetch to pass as the client's `global.fetch`
 */
export function createTokenRefreshFetch(ending: SessionEnding): typeof fetch {
  let rateLimitedAt = -Infinity;
  return async (input, init) => {
    if (!String(input).includes(TOKEN_REFRESH)) return fetch(input, init);
    const { signal } = ending.signingIn;
    const notJudged = () => (ending.signingOut ? refused() : tryAgainLater());

    // Below zero when the phone's clock was set back: that ends the pause,
    // which would otherwise last as long as the clock moved.
    const sinceRateLimit = Date.now() - rateLimitedAt;
    if (sinceRateLimit >= 0 && sinceRateLimit < RATE_LIMIT_PAUSE_MS) {
      return notJudged();
    }

    const response = await fetch(input, { ...init, signal }).catch(() => null);
    if (response?.status === 429) rateLimitedAt = Date.now();
    return !response ||
      response.status >= 500 ||
      NOT_JUDGED_STATUSES.has(response.status)
      ? notJudged()
      : response;
  };
}
