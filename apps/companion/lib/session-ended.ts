/**
 * Whether a session the server refused has really ended.
 *
 * The server answers 401 when Supabase no longer accepts the access token,
 * most often because the session was ended elsewhere: using a backup code on
 * the web ends every session of that person. The access token itself stays
 * valid until it expires, so the app keeps sending it and nothing takes the
 * person back to the login screen. The auth context asks Supabase about the
 * same token (`getUser(token)`, the check the server makes), and signs out
 * only when Supabase refuses it.
 *
 * The check never uses the live client: a `refreshSession` that fails with a
 * 429 or a 500 makes supabase-js delete the stored session, and its
 * `getUser(token)` deletes it when Supabase says the session is gone, by which
 * time the stored session may be a newer one. `checkAccessToken` in
 * `./supabase.ts` asks through a throwaway client that stores nothing.
 *
 * A failure that says nothing about the session (no network, a server error,
 * a rate limit) never signs anyone out: the next refused request asks again.
 *
 * @see {@link file://./auth-context.tsx} runs the check and signs out
 * @see {@link file://./api/auth-error.ts} where refused requests are heard
 */

/** Shortest time between two checks set off by refused requests. */
export const SESSION_END_CHECK_GAP_MS = 15_000;

/**
 * How close to its expiry an access token counts as expired. An expired token
 * is refused for its age, which the normal token refresh handles; it says
 * nothing about the session.
 */
const EXPIRY_MARGIN_MS = 10_000;

/** The parts of a supabase-js auth error this module reads. */
type AuthErrorLike = { status?: number; name?: string };

/**
 * Supabase's answers to a token that mean the session is gone: the session
 * was ended (`AuthSessionMissingError`), the token is refused (401), or the
 * session or user no longer exists (403, 404).
 */
const ENDED_STATUSES = new Set([401, 403, 404]);

/**
 * Reads Supabase's answer about a token (`checkAccessToken`).
 *
 * @param error - Its `error`, or null when Supabase accepted the token
 * @returns `true` only when Supabase refused the session itself
 */
export function userCheckShowsSessionEnded(
  error: AuthErrorLike | null
): boolean {
  if (!error) return false;
  if (error.name === "AuthSessionMissingError") return true;
  if (error.name === "AuthRetryableFetchError") return false;
  return typeof error.status === "number" && ENDED_STATUSES.has(error.status);
}

/**
 * Whether an access token is expired, or about to be. A refusal of such a
 * token is not checked: Supabase would refuse it for its age alone.
 *
 * @param expiresAt - The session's `expires_at`, in seconds; undefined when
 *   unknown
 * @param now - The current time in milliseconds
 * @returns `true` when the token expires within the margin, or has no expiry
 */
export function accessTokenExpired(
  expiresAt: number | undefined,
  now: number
): boolean {
  if (typeof expiresAt !== "number") return true;
  return expiresAt * 1000 - EXPIRY_MARGIN_MS <= now;
}
