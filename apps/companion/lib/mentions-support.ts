/**
 * Whether the connected Shelf server has the mention and notification
 * routes.
 *
 * The app connects to Shelf Cloud and to dedicated instances, and an
 * instance (or Cloud before a deploy) can run a Shelf version without them.
 * Such a server answers 404 to `GET /api/mobile/notifications/unread-count`,
 * the same way a server without push answers 404 to the push routes, and
 * its push preferences carry no `mentions` switch. The app then hides the
 * booking's Activity row, the inbox bell and the Mentions switch, instead of
 * opening screens that answer "not found".
 *
 * The answer is kept per server for the app's run, so every screen asks the
 * same question once, and every mounted screen hears it
 * ({@link subscribeMentionsSupport}) whichever of them asked.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./mentions-support.test.ts}
 * @see {@link file://../hooks/use-mentions-support.ts}
 */
import type { NotificationPreferences } from "./push/preferences";
import { PUSH_CATEGORIES, type PushCategory } from "./push/routing";

/** What the app knows about the server's mention routes. */
export type MentionsSupport = "supported" | "unsupported" | "unknown";

/**
 * Reads an answer of the unread-count route.
 *
 * @param answer - What `apiFetch` (through its reader) answered
 * @returns "supported" for a count, "unsupported" for a 404, else "unknown"
 *   (no answer, or an error that says nothing about the route)
 */
export function mentionsSupportFromAnswer(answer: {
  data: unknown;
  status?: number;
}): MentionsSupport {
  if (answer.data !== null && answer.data !== undefined) return "supported";
  return answer.status === 404 ? "unsupported" : "unknown";
}

/** The answers known so far, by server base URL. */
const known = new Map<string, MentionsSupport>();

/** The screens to tell when an answer changes. */
const listeners = new Set<() => void>();

/**
 * Hears every change of a kept answer, whichever screen asked the server.
 * The shape `useSyncExternalStore` takes.
 *
 * @param listener - Called after an answer changes
 * @returns Stops listening
 */
export function subscribeMentionsSupport(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The answer known for a server.
 *
 * @param baseUrl - The server's base URL
 * @returns What is known, "unknown" before the first answer
 */
export function knownMentionsSupport(baseUrl: string): MentionsSupport {
  return known.get(baseUrl) ?? "unknown";
}

/**
 * Remembers what a server answered and tells the subscribed screens when it
 * changed. An "unknown" answer is not kept, so the next screen asks again,
 * and it never replaces a kept answer: a request that failed says nothing
 * about the routes.
 *
 * @param baseUrl - The server's base URL
 * @param support - What it answered
 */
export function rememberMentionsSupport(
  baseUrl: string,
  support: MentionsSupport
): void {
  if (support === "unknown" || known.get(baseUrl) === support) return;
  known.set(baseUrl, support);
  for (const listener of [...listeners]) listener();
}

/**
 * The push categories the server's switches hold, in display order. A server
 * without mentions returns no `mentions` switch, so its row is left out
 * rather than offered and refused on save.
 *
 * @param preferences - The switches as the server answered them
 * @returns The categories with a switch on that server
 */
export function pushCategoriesOnServer(
  preferences: Partial<NotificationPreferences>
): PushCategory[] {
  return PUSH_CATEGORIES.filter(
    (category) => typeof preferences[category] === "boolean"
  );
}
