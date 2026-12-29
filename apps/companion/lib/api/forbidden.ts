/**
 * Listeners for refused (403) API responses.
 *
 * The API client calls {@link notifyForbidden} with the path of every 403; a
 * 401 (signed out) goes through the auth-error listener instead. Two
 * contexts listen:
 *
 * - The workspace context ({@link onWorkspaceRefusal}): a 403 can mean the
 *   open workspace became inactive while the app was open, which only
 *   `/api/mobile/me` can confirm, so it re-reads it. A refusal of `/me`
 *   itself is kept from it (see {@link recheckAfterRefusal}).
 * - The auth context ({@link onForbidden}): a 403 can mean the session still
 *   owes the code from an authenticator app, which it checks against its own
 *   Supabase session. It hears `/me` too: that is the first request a
 *   restored session sends.
 *
 * @see lib/api/client.ts
 * @see lib/org-context.tsx
 * @see lib/auth-context.tsx
 */

type ForbiddenListener = (path: string) => void;
const forbiddenListeners = new Set<ForbiddenListener>();

/**
 * Subscribes to every refused response.
 *
 * @param listener - Called once per 403 response, with the request's path
 *   (query included).
 * @returns A function that unsubscribes.
 */
export function onForbidden(listener: ForbiddenListener): () => void {
  forbiddenListeners.add(listener);
  return () => {
    forbiddenListeners.delete(listener);
  };
}

/**
 * Tells every listener a request was refused with a 403.
 *
 * @param path - The refused request's path, query included.
 */
export function notifyForbidden(path: string): void {
  forbiddenListeners.forEach((listener) => listener(path));
}

/** The workspace context's own read, which the re-check calls. */
const WORKSPACE_READ_PATH = "/api/mobile/me";

/**
 * Whether a refused request should set off the workspace re-check. Not for
 * `/api/mobile/me` itself: that is the re-check's own read, and a refusal
 * there (for one, a session the server no longer accepts) has nothing to do
 * with a workspace becoming inactive, so re-reading it would only repeat
 * the refusal every gap.
 *
 * @param path - The refused request's path, query included.
 * @returns `false` for the workspace context's own read.
 */
export function recheckAfterRefusal(path: string): boolean {
  const [pathname] = path.split("?");
  return pathname !== WORKSPACE_READ_PATH;
}

/**
 * Subscribes to the refusals that should set off the workspace re-check:
 * every 403 except one of `/api/mobile/me` ({@link recheckAfterRefusal}).
 *
 * @param listener - Called once per such refusal.
 * @returns A function that unsubscribes.
 */
export function onWorkspaceRefusal(listener: () => void): () => void {
  return onForbidden((path) => {
    if (recheckAfterRefusal(path)) listener();
  });
}
