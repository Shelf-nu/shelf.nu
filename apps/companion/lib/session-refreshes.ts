/**
 * Ties each token refresh to the session it was made for, so a refresh only
 * applies to the session that is still stored.
 *
 * The session storage reports every session it reads, writes and removes here,
 * and the refresh fetch reports which token the server exchanged for which.
 * Together they tell whether a refreshed session continues the stored one.
 *
 * Kept in memory on purpose: the key-value store can fail to answer, and a
 * refresh the server has already counted must not be dropped for that.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./session-storage.ts} reads, writes and removes
 * @see {@link file://./token-refresh-fetch.ts} sends the refreshes
 * @see {@link file://./supabase.test.ts}
 */

/** What {@link createSessionRefreshes} returns. Tokens are refresh tokens. */
export type SessionRefreshes = {
  /** The storage read this value under `key`. */
  read: (key: string, value: string | null) => void;
  /**
   * The storage is about to write this value under `key`.
   *
   * @returns False when it continues an ended session and must not be written
   */
  write: (key: string, value: string) => boolean;
  /** The storage is about to remove the session under `key`: it has ended. */
  remove: (key: string) => void;
  /** The server exchanged the token `used` for `next`. */
  exchanged: (used: string, next: string) => void;
  /** Whether the session this token belongs to was signed out or replaced. */
  hasEnded: (token: string) => boolean;
  /** A sign-out of the session under `key` started. */
  startSignOut: (key: string) => void;
  /** Whether a sign-out of the session this token belongs to started. */
  isSigningOut: (token: string) => boolean;
};

/**
 * Reads the refresh token out of a stored session, a refresh request or its
 * answer: all three are JSON objects with a `refresh_token`.
 *
 * @param json - The JSON text, or anything else (which has no token)
 * @returns The token, or null when there is none
 */
export function refreshTokenIn(json: unknown): string | null {
  if (typeof json !== "string") return null;
  try {
    const token: unknown = JSON.parse(json)?.refresh_token;
    return typeof token === "string" ? token : null;
  } catch {
    return null;
  }
}

/**
 * Builds the record of which refresh token belongs to a session that is still
 * stored. One per app run, shared by every Supabase client, because a client
 * from before a server switch can still have a refresh running.
 *
 * @returns The record
 */
export function createSessionRefreshes(): SessionRefreshes {
  /** The refresh token of the session stored under each key. */
  const stored = new Map<string, string>();
  /** The token each refreshed token was exchanged for. */
  const usedFor = new Map<string, string>();
  const ended = new Set<string>();
  const signingOut = new Set<string>();

  return {
    read(key, value) {
      const token = refreshTokenIn(value);
      if (token) stored.set(key, token);
    },
    write(key, value) {
      const token = refreshTokenIn(value);
      if (!token) return true; // not a session
      const used = usedFor.get(token);
      if (ended.has(token) || (used && ended.has(used))) {
        ended.add(token);
        return false;
      }
      if (used && signingOut.has(used)) signingOut.add(token);
      usedFor.delete(token);
      const previous = stored.get(key);
      if (previous && previous !== token && previous !== used) {
        ended.add(previous); // a sign-in replaced it
      }
      stored.set(key, token);
      return true;
    },
    remove(key) {
      const token = stored.get(key);
      if (token) ended.add(token);
      stored.delete(key);
    },
    exchanged: (used, next) => void usedFor.set(next, used),
    hasEnded: (token) => ended.has(token),
    startSignOut(key) {
      const token = stored.get(key);
      if (token) signingOut.add(token);
    },
    isSigningOut: (token) => signingOut.has(token),
  };
}
