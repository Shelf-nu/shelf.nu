/**
 * Live unread notification count.
 *
 * The layout loader sends the count with every page. Between page loads, the
 * server says on the SSE stream that a person's notifications changed (a
 * mention arrived, or rows were read in another tab or on the phone). This
 * tab then fetches the count again from a small resource route, so nothing
 * polls and no page loader re-runs. On the Notifications page itself the page
 * is revalidated instead, so new rows show as well, unless a navigation is
 * under way: revalidating would cancel it.
 *
 * {@link useNotificationCountListener} runs once, in the layout. Any component
 * reads the current number with {@link useUnreadNotificationCount}.
 *
 * @see {@link file://./../modules/notification/live-update.ts}
 * @see {@link file://./../routes/api+/notifications.unread-count.ts}
 */
import { useEffect } from "react";
import { atom, useAtomValue, useSetAtom } from "jotai";
import {
  useFetcher,
  useLocation,
  useNavigation,
  useRevalidator,
  useRouteLoaderData,
} from "react-router";
import { useEventSource } from "remix-utils/sse/react";
import {
  NOTIFICATIONS_CHANGED_EVENT,
  NOTIFICATIONS_UNREAD_COUNT_PATH,
} from "~/modules/notification/live-update";
import type { loader } from "~/routes/_layout+/_layout";
import { useTabId } from "./use-tab-id";

/** The fetcher key, listed in `use-nprogress.ts` so the bar stays still. */
export const UNREAD_NOTIFICATION_COUNT_FETCHER_KEY =
  "unread-notification-count";

/** The layout route, whose loader sends the count with every page. */
const LAYOUT_ROUTE_ID = "routes/_layout+/_layout";

/** The path of the Notifications page. */
export const NOTIFICATIONS_PAGE_PATH = "/notifications";

/**
 * A count fetched after a change, newer than the one the layout loader sent.
 * Cleared whenever the layout loader runs again, which is then the newer one.
 */
export const liveUnreadNotificationCountAtom = atom<{
  count: number;
  organizationId: string;
} | null>(null);

/** What the unread count route answers. */
type UnreadCountAnswer = {
  count?: number;
  organizationId?: string;
  error?: unknown;
};

/**
 * Picks the count to show: the live one while it is for the current
 * workspace, else the loader's.
 *
 * @param args.loaderCount - The count the layout loader sent
 * @param args.live - A count fetched after a change, if any
 * @param args.organizationId - The current workspace
 * @returns The unread count to show
 */
export function pickUnreadNotificationCount({
  loaderCount,
  live,
  organizationId,
}: {
  loaderCount: number;
  live: { count: number; organizationId: string } | null;
  organizationId: string;
}): number {
  return live && live.organizationId === organizationId
    ? live.count
    : loaderCount;
}

/**
 * Listens for "notifications changed" on the SSE stream and fetches the
 * count again. Mount it once, inside the layout route.
 */
export function useNotificationCountListener() {
  const layoutData = useRouteLoaderData<typeof loader>(LAYOUT_ROUTE_ID);
  const setLive = useSetAtom(liveUnreadNotificationCountAtom);
  const { pathname } = useLocation();
  const { revalidate } = useRevalidator();
  const navigation = useNavigation();
  const { load, data } = useFetcher<UnreadCountAnswer>({
    key: UNREAD_NOTIFICATION_COUNT_FETCHER_KEY,
  });

  // Same URL as the toast stream, so the tab keeps one connection.
  const tabId = useTabId();
  const changed = useEventSource(
    `/api/sse/notification${tabId ? `?tabId=${tabId}` : ""}`,
    { event: NOTIFICATIONS_CHANGED_EVENT }
  );

  const onNotificationsPage =
    pathname === NOTIFICATIONS_PAGE_PATH ||
    pathname.startsWith(`${NOTIFICATIONS_PAGE_PATH}/`);

  useEffect(() => {
    if (!changed) return;
    // Revalidating while a navigation is under way cancels it (opening a row
    // leaves this page while its mark-read publishes a change). The page the
    // navigation lands on loads fresh data anyway, so only the count is
    // fetched then.
    if (onNotificationsPage && navigation.state === "idle") {
      void revalidate();
      return;
    }
    void load(NOTIFICATIONS_UNREAD_COUNT_PATH);
    // Only a new event triggers a fetch; a route change alone does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changed]);

  useEffect(() => {
    if (typeof data?.count === "number" && data.organizationId) {
      setLive({ count: data.count, organizationId: data.organizationId });
    }
  }, [data, setLive]);

  // A fresh layout loader answer is at least as new as any fetched count.
  useEffect(() => {
    setLive(null);
  }, [layoutData, setLive]);
}

/**
 * The unread notification count to show for the current workspace.
 *
 * @returns The live count when one was fetched since the last page load,
 *   else the layout loader's
 */
export function useUnreadNotificationCount(): number {
  // Read by route id, so a page inside the layout gets the layout's count.
  const layoutData = useRouteLoaderData<typeof loader>(LAYOUT_ROUTE_ID);
  const live = useAtomValue(liveUnreadNotificationCountAtom);
  return pickUnreadNotificationCount({
    loaderCount: layoutData?.unreadNotificationCount ?? 0,
    live,
    organizationId: layoutData?.currentOrganizationId ?? "",
  });
}

/** Mounts {@link useNotificationCountListener}. Renders nothing. */
export function NotificationCountListener() {
  useNotificationCountListener();
  return null;
}
