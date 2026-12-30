/**
 * Live unread notification count.
 *
 * The layout loader sends the count with every page. Between page loads, the
 * SSE stream says when the person's notifications changed: a mention
 * arrived, rows were read somewhere else (another tab, the phone), or a
 * comment or booking with notifications was deleted. The stream also sends
 * a sync event each time it (re)connects.
 * On either, this tab fetches the count with a plain `fetch`, after a random
 * wait of 1 to 2 seconds ({@link countFetchDelayMs}); events inside that wait
 * share the one fetch. The count is fetched only on these events, no page
 * loader re-runs, and a failed fetch is ignored: the last good count stays,
 * and no error can reach an error boundary.
 *
 * Of the loader's count and a fetched one, the one the server read last wins
 * (`countedAt`), whichever arrived first. A page load whose count could not be
 * read sends time 0; the tab then keeps the last count a page load did send.
 *
 * Every count belongs to one person in one workspace and shows only for them:
 * someone else can sign in from another tab while this one stays open.
 *
 * Ignored events: a change in another workspace (the count covers the
 * current one). The answer also says when the newest notification was
 * created (`newestAt`); the Notifications page shows a "New notifications"
 * button while that is newer than its list, instead of reloading the list on
 * its own.
 *
 * {@link useNotificationCountListener} runs once, in the layout. Components
 * read the number with {@link useUnreadNotificationCount}.
 *
 * @see {@link file://./../modules/notification/live-update.ts}
 * @see {@link file://./../routes/api+/notifications.unread-count.ts}
 */
import { useCallback, useEffect, useRef } from "react";
import { atom, useAtomValue, useSetAtom, useStore } from "jotai";
import { useRouteLoaderData } from "react-router";
import { useEventSource } from "remix-utils/sse/react";
import {
  countFetchDelayMs,
  isNotificationsChangedPayload,
  NOTIFICATIONS_CHANGED_EVENT,
  NOTIFICATIONS_SYNC_EVENT,
  NOTIFICATIONS_UNREAD_COUNT_PATH,
} from "~/modules/notification/live-update";
import type { UnreadNotificationCount } from "~/modules/notification/live-update";
import type { loader } from "~/routes/_layout+/_layout";
import { useTabId } from "./use-tab-id";

/** The layout route, whose loader sends the count with every page. */
const LAYOUT_ROUTE_ID = "routes/_layout+/_layout";

/** The path of the Notifications page. */
export const NOTIFICATIONS_PAGE_PATH = "/notifications";

/** The newest count fetched after a change or a reconnect. */
export const liveUnreadNotificationCountAtom =
  atom<UnreadNotificationCount | null>(null);

/** The last count a page load sent, for a later one whose count failed. */
const loadedUnreadNotificationCountAtom = atom<{
  count: number;
  countedAt: number;
  userId: string;
  organizationId: string;
} | null>(null);

/**
 * Fetches the current workspace's unread count. Never throws.
 *
 * @param fetchImpl - The fetch to use; for tests
 * @returns The count, or `null` when the request failed or the answer is not
 *   a count (a rate limit, a deploy, a dropped connection)
 */
export async function fetchUnreadNotificationCount(
  fetchImpl: typeof fetch = fetch
): Promise<UnreadNotificationCount | null> {
  try {
    const response = await fetchImpl(NOTIFICATIONS_UNREAD_COUNT_PATH, {
      headers: { Accept: "application/json" },
      credentials: "same-origin",
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return null;
    const { count, userId, organizationId, countedAt, newestAt } =
      body as Record<string, unknown>;
    if (
      typeof count !== "number" ||
      typeof userId !== "string" ||
      typeof organizationId !== "string" ||
      typeof countedAt !== "number" ||
      (newestAt !== null && typeof newestAt !== "number")
    ) {
      return null;
    }
    return { count, userId, organizationId, countedAt, newestAt };
  } catch {
    return null;
  }
}

/**
 * Picks the count to show: of the loader's and the live one, the one the
 * server read last; a live count for another person or workspace never shows.
 *
 * @param args.loader - The count the layout loader sent, with its time
 * @param args.live - A count fetched after a change, if any
 * @param args.userId - The person the page was loaded for
 * @param args.organizationId - The current workspace
 * @returns The unread count to show
 */
export function pickUnreadNotificationCount({
  loader,
  live,
  userId,
  organizationId,
}: {
  loader: { count: number; countedAt: number };
  live: UnreadNotificationCount | null;
  userId: string;
  organizationId: string;
}): number {
  return live &&
    live.userId === userId &&
    live.organizationId === organizationId &&
    live.countedAt > loader.countedAt
    ? live.count
    : loader.count;
}

/**
 * Listens on the SSE stream and fetches the count when it changed or the
 * stream (re)connected. Mount it once, inside the layout route.
 */
export function useNotificationCountListener() {
  const layoutData = useRouteLoaderData<typeof loader>(LAYOUT_ROUTE_ID);
  const userId = layoutData?.user.id;
  const organizationId = layoutData?.currentOrganizationId;
  const loadedCount = layoutData?.unreadNotificationCount ?? 0;
  const loadedCountAt = layoutData?.unreadNotificationCountAt ?? 0;
  const setLive = useSetAtom(liveUnreadNotificationCountAtom);
  const setLoaded = useSetAtom(loadedUnreadNotificationCountAtom);
  const store = useStore();

  useEffect(() => {
    // Time 0 is a failed read: keep the count of the load before it.
    if (!userId || !organizationId || loadedCountAt === 0) return;
    setLoaded({
      count: loadedCount,
      countedAt: loadedCountAt,
      userId,
      organizationId,
    });
  }, [loadedCount, loadedCountAt, userId, organizationId, setLoaded]);

  // Same URL as the toast stream, so the tab keeps one connection.
  const tabId = useTabId();
  const streamUrl = `/api/sse/notification${tabId ? `?tabId=${tabId}` : ""}`;
  const changed = useEventSource(streamUrl, {
    event: NOTIFICATIONS_CHANGED_EVENT,
  });
  const synced = useEventSource(streamUrl, { event: NOTIFICATIONS_SYNC_EVENT });

  // Whom the page is for, read when an event or an answer arrives.
  const shownFor = useRef({ userId, organizationId });
  shownFor.current = { userId, organizationId };

  // False once the layout is gone, for a fetch that answers after that.
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    const answer = await fetchUnreadNotificationCount();
    if (!answer || !mounted.current) return;
    // The answer is about whoever the cookies name by now. One for someone
    // else, or for another workspace, must not replace this page's count.
    const isShown = (count: UnreadNotificationCount) =>
      count.userId === shownFor.current.userId &&
      count.organizationId === shownFor.current.organizationId;
    if (!isShown(answer)) return;
    const current = store.get(liveUnreadNotificationCountAtom);
    // The newest answer wins, with its newest time: a slow, older one never
    // replaces a newer one, and a newer one replaces both.
    if (current && isShown(current) && current.countedAt >= answer.countedAt) {
      return;
    }
    setLive(answer);
  }, [setLive, store]);

  // One fetch after a short random wait; events inside the wait share it.
  const pendingFetch = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshSoon = useCallback(() => {
    if (pendingFetch.current) return;
    pendingFetch.current = setTimeout(() => {
      pendingFetch.current = null;
      void refresh();
    }, countFetchDelayMs());
  }, [refresh]);

  useEffect(() => {
    if (!changed) return;
    let payload: unknown;
    try {
      payload = JSON.parse(changed);
    } catch {
      return;
    }
    if (!isNotificationsChangedPayload(payload)) return;
    if (payload.organizationId !== shownFor.current.organizationId) return;
    // Every change is fetched, a read this tab made too: one extra fetch is
    // cheaper than a stale count in a duplicated tab that shares the tab id.
    refreshSoon();
  }, [changed, refreshSoon]);

  useEffect(() => {
    // Every (re)connect catches up: changes made while the stream was down
    // sent no event. The wait before the fetch spreads the tabs out.
    if (synced) refreshSoon();
  }, [synced, refreshSoon]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pendingFetch.current) clearTimeout(pendingFetch.current);
      // Signing out leaves the layout, and someone else may sign in on this
      // tab: neither count may outlive it.
      setLive(null);
      setLoaded(null);
    };
  }, [setLive, setLoaded]);
}

/** Mounts {@link useNotificationCountListener}. Renders nothing. */
export function NotificationCountListener() {
  useNotificationCountListener();
  return null;
}

/**
 * The unread notification count to show for the current workspace.
 *
 * @returns The newest of the layout loader's count and a live one
 */
export function useUnreadNotificationCount(): number {
  // Read by route id, so a page inside the layout gets the layout's count.
  const layoutData = useRouteLoaderData<typeof loader>(LAYOUT_ROUTE_ID);
  const live = useAtomValue(liveUnreadNotificationCountAtom);
  const loaded = useAtomValue(loadedUnreadNotificationCountAtom);
  const userId = layoutData?.user.id ?? "";
  const organizationId = layoutData?.currentOrganizationId ?? "";
  const countedAt = layoutData?.unreadNotificationCountAt ?? 0;
  // This page load's count, or the last one sent when its read failed.
  const pageCount =
    countedAt === 0 &&
    loaded?.userId === userId &&
    loaded.organizationId === organizationId
      ? loaded
      : { count: layoutData?.unreadNotificationCount ?? 0, countedAt };
  return pickUnreadNotificationCount({
    loader: pageCount,
    live,
    userId,
    organizationId,
  });
}
