/**
 * Listeners for requests the app could not authenticate.
 *
 * The API client calls {@link notifyAuthError} when the server answers 401,
 * when there is no access token to send, and when the stored session belongs
 * to another server. A refused (403) response goes through
 * `lib/api/forbidden.ts` instead.
 *
 * The auth context listens: a 401 usually means the session was ended on the
 * server (a backup code used on the web ends every session), and only a
 * sign-out takes the person back to the login screen. It confirms the session
 * is really gone before signing out (see `lib/session-ended.ts`).
 *
 * @see lib/api/client.ts
 * @see lib/auth-context.tsx
 */

type AuthErrorListener = () => void;
const authErrorListeners = new Set<AuthErrorListener>();

/**
 * Subscribes to every request the app could not authenticate.
 *
 * @param listener - Called once per such request.
 * @returns A function that unsubscribes.
 */
export function onAuthError(listener: AuthErrorListener): () => void {
  authErrorListeners.add(listener);
  return () => {
    authErrorListeners.delete(listener);
  };
}

/** Tells every listener a request could not be authenticated. */
export function notifyAuthError(): void {
  authErrorListeners.forEach((listener) => listener());
}
