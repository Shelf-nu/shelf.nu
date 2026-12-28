/**
 * Whether a session the server refused has really ended.
 *
 * The server answers 401 when it no longer accepts the access token, most
 * often because the session was ended elsewhere: using a backup code on the
 * web ends every session of that person. The access token itself stays valid
 * until it expires, so the app keeps sending it and nothing takes the person
 * back to the login screen. The auth context asks Supabase for a new token
 * instead, and signs out only when Supabase refuses it.
 *
 * A failure that says nothing about the session (no network, a server error,
 * a rate limit) never signs anyone out: the next refused request asks again.
 *
 * @see {@link file://./auth-context.tsx} runs the check and signs out
 * @see {@link file://./api/auth-error.ts} where refused requests are heard
 */

/** Shortest time between two checks set off by refused requests. */
export const SESSION_END_CHECK_GAP_MS = 15_000;

/** The parts of a supabase-js auth error this module reads. */
type RefreshErrorLike = { status?: number; name?: string };

/**
 * Reads the answer to a token refresh.
 *
 * Supabase refuses to refresh a session that was ended (a revoked or
 * already-used refresh token, a session it no longer has) with a 4xx. A
 * network failure (`AuthRetryableFetchError`, status 0 or none), a 5xx and a
 * 429 do not tell.
 *
 * @param error - The `error` of `auth.refreshSession()`, or null when it worked
 * @returns `true` only when Supabase refused the session itself
 */
export function refreshShowsSessionEnded(
  error: RefreshErrorLike | null
): boolean {
  if (!error) return false;
  if (error.name === "AuthRetryableFetchError") return false;
  const { status } = error;
  if (typeof status !== "number") return false;
  return status >= 400 && status < 500 && status !== 429;
}
