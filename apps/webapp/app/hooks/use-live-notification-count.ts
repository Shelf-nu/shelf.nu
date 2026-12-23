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
 * share the one fetch. A sync skips the fetch only when the count was read
 * after the stream (re)opened. The count is fetched only on these events, no page loader re-runs,
 * and a failed fetch is ignored: the last good count stays, and no error can
 * reach an error boundary.
 *
 * Of the loader's count and a fetched one, the one the server read last wins
 * (`countedAt`), whichever arrived first.
 *
 * Ignored events: a change in another workspace (the count covers the current
 * one), and a `read` change this tab made itself (it reloads its own data
 * after the request). A `created` change also records its server time in
 * {@link latestNotificationCreatedAtAtom}; the Notifications page shows a
 * "New notifications" button while that is newer than its list, instead of
 * reloading the list on its own.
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

/**
 * Server time, in ms, of the newest notification this tab heard of. The
 * Notifications page compares it with the time its list was read, so there
 * is nothing to reset when the list loads.
 */
export const latestNotificationCreatedAtAtom = atom(0);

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
    const { count, organizationId, countedAt } = body as Record<
      string,
      unknown
    >;
    if (
      typeof count !== "number" ||
      typeof organizationId !== "string" ||
      typeof countedAt !== "number"
    ) {
      return null;
    }
    return { count, organizationId, countedAt };
  } catch {
    return null;
  }
}

/**
 * Picks the count to show: of the loader's and the live one, the one the
 * server read last; a live count for another workspace never shows.
 *
 * @param args.loader - The count the layout loader sent, with its time
 * @param args.live - A count fetched after a change, if any
 * @param args.organizationId - The current workspace
 * @returns The unread count to show
 */
export function pickUnreadNotificationCount({
  loader,
  live,
  organizationId,
}: {
  loader: { count: number; countedAt: number };
  live: UnreadNotificationCount | null;
  organizationId: string;
}): number {
  return live &&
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
  const organizationId = layoutData?.currentOrganizationId;
  const setLive = useSetAtom(liveUnreadNotificationCountAtom);
  const setLatestCreatedAt = useSetAtom(latestNotificationCreatedAtAtom);
  const store = useStore();

  // Same URL as the toast stream, so the tab keeps one connection.
  const tabId = useTabId();
  const streamUrl = `/api/sse/notification${tabId ? `?tabId=${tabId}` : ""}`;
  const changed = useEventSource(streamUrl, {
    event: NOTIFICATIONS_CHANGED_EVENT,
  });
  const synced = useEventSource(streamUrl, { event: NOTIFICATIONS_SYNC_EVENT });

  // Read through `latest`, so the callback keeps one identity.
  const refresh = useCallback(
    async ({ onSync = false }: { onSync?: boolean } = {}) => {
      const answer = await fetchUnreadNotificationCount();
      if (!answer) return;
      const current = store.get(liveUnreadNotificationCountAtom);
      // The newest answer wins: a slow, older one never replaces a newer one.
      if (current && current.countedAt >= answer.countedAt) return;
      if (onSync) {
        // Arrivals while the stream was down sent no change event, so the
        // count is the only sign of them. A rise offers the same "New
        // notifications" button a live `created` event would.
        const { organizationId: orgId, loader } = latest.current;
        const shown = pickUnreadNotificationCount({
          loader,
          live: current,
          organizationId: orgId ?? "",
        });
        // A rise is only measured from a count the server really read. A
        // failed layout read sends 0 with time 0; with no live count for
        // this workspace either, the answer is the first real count, not a
        // rise. It is still stored below, so the sidebar shows it.
        const hasBaseline =
          loader.countedAt > 0 || current?.organizationId === orgId;
        if (
          hasBaseline &&
          answer.organizationId === orgId &&
          answer.count > shown
        ) {
          setLatestCreatedAt((newest) => Math.max(newest, answer.countedAt));
        }
      }
      setLive(answer);
    },
    [setLive, setLatestCreatedAt, store]
  );

  // Read by the effects below, which run once per event, not whenever one of
  // these values changes.
  const latest = useRef({
    organizationId,
    tabId,
    refresh,
    loader: {
      count: layoutData?.unreadNotificationCount ?? 0,
      countedAt: layoutData?.unreadNotificationCountAt ?? 0,
    },
  });
  latest.current = {
    organizationId,
    tabId,
    refresh,
    loader: {
      count: layoutData?.unreadNotificationCount ?? 0,
      countedAt: layoutData?.unreadNotificationCountAt ?? 0,
    },
  };

  // One fetch after a short random wait; events inside the wait share it,
  // and a sync among them still counts as one.
  const pendingFetch = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSync = useRef(false);
  const refreshSoon = useCallback((onSync: boolean) => {
    pendingSync.current = pendingSync.current || onSync;
    if (pendingFetch.current) return;
    pendingFetch.current = setTimeout(() => {
      pendingFetch.current = null;
      const sync = pendingSync.current;
      pendingSync.current = false;
      void latest.current.refresh({ onSync: sync });
    }, countFetchDelayMs());
  }, []);

  useEffect(() => {
    if (!changed) return;
    let payload: unknown;
    try {
      payload = JSON.parse(changed);
    } catch {
      return;
    }
    if (!isNotificationsChangedPayload(payload)) return;
    const current = latest.current;
    if (payload.organizationId !== current.organizationId) return;
    if (payload.originTabId && payload.originTabId === current.tabId) return;
    refreshSoon(false);
    if (payload.reason === "created") {
      const createdAt = payload.time;
      setLatestCreatedAt((current) => Math.max(current, createdAt));
    }
  }, [changed, setLatestCreatedAt, refreshSoon]);

  useEffect(() => {
    if (!synced) return;
    // Both times are the server's, so the browser's clock plays no part.
    const serverNow = Number(synced);
    const { organizationId: orgId, loader: loaded } = latest.current;
    const live = store.get(liveUnreadNotificationCountAtom);
    const newest = Math.max(
      loaded.countedAt,
      live && live.organizationId === orgId ? live.countedAt : 0
    );
    // A count read after the stream opened is current: every change since
    // then reached this tab as an event. One read before it may have missed
    // changes made while the stream was down, so it is fetched again.
    if (Number.isFinite(serverNow) && newest >= serverNow) return;
    refreshSoon(true);
  }, [synced, refreshSoon, store]);

  useEffect(
    () => () => {
      if (pendingFetch.current) clearTimeout(pendingFetch.current);
    },
    []
  );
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
  return pickUnreadNotificationCount({
    loader: {
      count: layoutData?.unreadNotificationCount ?? 0,
      countedAt: layoutData?.unreadNotificationCountAt ?? 0,
    },
    live,
    organizationId: layoutData?.currentOrganizationId ?? "",
  });
}
