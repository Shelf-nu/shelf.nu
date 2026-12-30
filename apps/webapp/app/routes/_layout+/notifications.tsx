/**
 * Notifications inbox
 *
 * The signed-in person's notifications in their current workspace, newest
 * first, a page at a time by cursor: who mentioned them, when, and, while
 * they may read that booking's activity, the booking and a short excerpt of
 * the comment. A row for a booking they can no longer open says so.
 *
 * The list does not reload on its own. When a notification arrives while the
 * page is open, a "New notifications" button offers to reload it.
 *
 * Opening an unread row is one POST to the action, which marks it read and
 * redirects to the comment on the booking's activity; a read row is a plain
 * link to the same place. "Mark all as read" marks every row the reader's
 * list held when it was read, the rows on screen included, never one that
 * arrived after.
 *
 * The loader never writes, so loading or prefetching the page changes
 * nothing. Every write matches only the caller's own rows in the workspace,
 * so an id from someone else's inbox changes nothing.
 *
 * Every member has an inbox, so no matrix grant is asked: the page only ever
 * reads and writes the caller's own rows.
 *
 * @see {@link file://./../../modules/notification/inbox.server.ts}
 * @see {@link file://./../../components/layout/sidebar/notifications-nav-item.tsx}
 */
import type { MouseEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { useAtomValue } from "jotai";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import {
  data,
  Link,
  redirect,
  useActionData,
  useFetcher,
  useFetchers,
  useLoaderData,
  useRouteLoaderData,
  useSubmit,
} from "react-router";
import { z } from "zod";
import Header from "~/components/layout/header";
import type { HeaderData } from "~/components/layout/header/types";
import { ListContentWrapper } from "~/components/list/content-wrapper";
import { EmptyState } from "~/components/list/empty-state";
import PerPageItemsSelect from "~/components/list/pagination/per-page-items-select";
import { Button } from "~/components/shared/button";
import { useSearchParams } from "~/hooks/search-params";
import { useDateFormatter } from "~/hooks/use-date-formatter";
import { useDisabled } from "~/hooks/use-disabled";
import {
  liveUnreadNotificationCountAtom,
  NOTIFICATIONS_PAGE_PATH,
  useUnreadNotificationCount,
} from "~/hooks/use-live-notification-count";
import {
  getNotificationInbox,
  markAllNotificationsRead,
  openNotification,
} from "~/modules/notification/inbox.server";
import { markNotificationsRead } from "~/modules/notification/service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import type { loader as layoutLoader } from "~/routes/_layout+/_layout";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import {
  setCookie,
  updateCookieWithPerPage,
  userPrefs,
} from "~/utils/cookies.server";
import { makeShelfError, notAllowedMethod } from "~/utils/error";
import {
  error,
  getActionMethod,
  getCurrentSearchParams,
  parseData,
  payload,
  safeRedirect,
} from "~/utils/http.server";
import { getParamsValues } from "~/utils/list";
import { timeAgo } from "~/utils/time-ago";
import { tw } from "~/utils/tw";
import { requiredNumberFromString } from "~/utils/zod-numeric";

/**
 * The longest `shownIds` the action reads: a full page of the inbox's largest
 * size (`NOTIFICATION_INBOX_MAX_PER_PAGE`, 100 rows) of ids up to 64
 * characters, with their commas. The route test pins that a full page fits.
 */
const MAX_SHOWN_IDS_LENGTH = 100 * 65;

/**
 * The unread rows a list shows, as "Mark all as read" sends them: their ids,
 * comma separated.
 *
 * @param items - The rows on screen
 * @returns The unread ids, joined by commas; empty when none is unread
 */
export function shownUnreadIds(
  items: readonly { id: string; unread: boolean }[]
): string {
  return items
    .filter((item) => item.unread)
    .map((item) => item.id)
    .join(",");
}

/** The writes the page makes. */
export const NotificationsActionSchema = z.discriminatedUnion("intent", [
  // Opening a row: mark it read, then go to its comment.
  z.object({
    intent: z.literal("open"),
    notificationId: z.string().min(1).max(64),
  }),
  z.object({
    intent: z.literal("markRead"),
    notificationId: z.string().min(1).max(64),
  }),
  // `listedAt`: when the list the reader acted on was read; only rows that
  // existed then are marked. `shownIds`: the unread rows that list showed,
  // comma separated, so the newest ones on screen are marked too.
  z.object({
    intent: z.literal("markAll"),
    listedAt: requiredNumberFromString({ fieldName: "List time" }).pipe(
      z.number().int().nonnegative()
    ),
    shownIds: z
      .string()
      .max(MAX_SHOWN_IDS_LENGTH)
      .optional()
      .transform((ids) => (ids ? ids.split(",").filter(Boolean) : [])),
  }),
]);

export const meta: MetaFunction = () => [
  { title: appendToMetaTitle("Notifications") },
];

export const handle = {
  breadcrumb: () => <Link to="/notifications">Notifications</Link>,
};

/**
 * Loads one page of the caller's notifications in their current workspace.
 *
 * @param args.context - Carries the auth session
 * @param args.request - Carries `cursor`, `per_page` and the workspace
 *   cookie; the page size is saved in the preferences cookie like the other
 *   lists
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  const { userId } = context.getSession();

  try {
    const { organizationId } = await getSelectedOrganization({
      userId,
      request,
    });
    const searchParams = getCurrentSearchParams(request);
    const { perPageParam } = getParamsValues(searchParams);
    const cookie = await updateCookieWithPerPage(request, perPageParam);

    const { listedAt, ...inbox } = await getNotificationInbox({
      userId,
      organizationId,
      cursor: searchParams.get("cursor"),
      perPage: cookie.perPage,
    });

    const header: HeaderData = { title: "Notifications" };
    return data(
      payload({
        header,
        modelName: { singular: "notification", plural: "notifications" },
        search: null,
        // When the newest page of the list was read, in ms; a notification
        // created later is new to it.
        listedAt: listedAt.getTime(),
        ...inbox,
      }),
      { headers: [setCookie(await userPrefs.serialize(cookie))] }
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(error(reason), { status: reason.status });
  }
}

/**
 * Opens one of the caller's notifications, marks one read, or marks read
 * every row their list held.
 *
 * @param args.context - Carries the auth session
 * @param args.request - A POST with `intent`: `open` or `markRead` with
 *   `notificationId`, or `markAll`
 * @returns For `open`, a redirect to the row's comment (or back to
 *   the inbox when the reader may not open it); else `{ marked }`, the number of
 *   rows that became read
 */
export async function action({ context, request }: ActionFunctionArgs) {
  const { userId } = context.getSession();

  try {
    const method = getActionMethod(request);
    if (method !== "POST") {
      throw notAllowedMethod(method);
    }

    const { organizationId } = await getSelectedOrganization({
      userId,
      request,
    });
    const parsed = parseData(
      await request.formData(),
      NotificationsActionSchema,
      { additionalData: { userId } }
    );

    // Every intent reads and writes only the caller's own rows in this
    // workspace (each query names both), so the id from the form needs no
    // ownership check of its own.
    if (parsed.intent === "open") {
      // The destination comes from the stored row, never from the request.
      const { path } = await openNotification({
        userId,
        organizationId,
        notificationId: parsed.notificationId,
      });
      return redirect(safeRedirect(path, NOTIFICATIONS_PAGE_PATH));
    }

    const marked =
      parsed.intent === "markAll"
        ? await markAllNotificationsRead({
            userId,
            organizationId,
            listedAt: new Date(parsed.listedAt),
            shownIds: parsed.shownIds,
          })
        : await markNotificationsRead({
            userId,
            organizationId,
            notificationIds: [parsed.notificationId],
          });

    return data(payload({ marked }));
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}

/**
 * The Notifications inbox: one page of the reader's notifications in the
 * current workspace, newest first, with the "New notifications" button,
 * "Mark all as read" and the links to newer and older pages.
 */
export default function NotificationsPage() {
  const { items, isFirstPage } = useLoaderData<typeof loader>();
  // Opening an unread row posts to this page; a refusal comes back here.
  // The refusal shown when a mark starts goes away when that mark ends; one
  // that arrives while a mark is running stays. A later open replaces it.
  const actionData = useActionData<InboxActionResult>();
  const [dismissedFor, setDismissedFor] = useState<unknown>(null);
  const marking = useFetchers().some(
    (fetcher) =>
      (fetcher.key === MARK_ALL_FETCHER_KEY ||
        fetcher.key.startsWith(MARK_ROW_FETCHER_KEY_PREFIX)) &&
      fetcher.state !== "idle"
  );
  const shownAtMarkStart = useRef<unknown>(null);
  const wasMarking = useRef(false);
  useEffect(() => {
    if (marking && !wasMarking.current) shownAtMarkStart.current = actionData;
    if (!marking && wasMarking.current) {
      setDismissedFor(shownAtMarkStart.current);
    }
    wasMarking.current = marking;
  }, [marking, actionData]);
  const openError =
    actionData !== dismissedFor ? actionData?.error?.message : undefined;

  return (
    <>
      <Header hidePageDescription>
        <MarkAllReadButton />
      </Header>
      <ListContentWrapper className="mb-4">
        {/* A fragment: the wrapper takes elements, never a bare null. */}
        <>{openError ? <InboxError message={openError} /> : null}</>
        <NewNotificationsButton />
        <div className="-mx-4 overflow-hidden border border-gray-200 bg-white md:mx-0 md:rounded">
          {/* The true empty state is the newest page only. An older page can
              come back empty when its rows were deleted, and then the pager
              must still offer the way back to the newest page. */}
          {items.length === 0 && isFirstPage ? (
            <EmptyState
              customContent={{
                title: "No notifications yet",
                text: "When a teammate mentions you in a booking comment, it shows up here.",
              }}
            />
          ) : (
            <>
              {items.length > 0 ? (
                /* A plain list, so screen readers announce "list, N items". */
                <ul
                  aria-label="Notifications"
                  className="divide-y divide-gray-200"
                >
                  {items.map((item) => (
                    <li key={item.id}>
                      <NotificationRow item={item} />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-4 py-6 text-sm text-gray-600">
                  No notifications on this page.
                </p>
              )}
              <InboxPagination />
            </>
          )}
        </div>
      </ListContentWrapper>
    </>
  );
}

/**
 * Shown when a notification has arrived since the list was read. It links to
 * the newest page, which reads the list again.
 */
export function NewNotificationsButton() {
  const { listedAt } = useLoaderData<typeof loader>();
  const layoutData = useRouteLoaderData<typeof layoutLoader>(
    "routes/_layout+/_layout"
  );
  const live = useAtomValue(liveUnreadNotificationCountAtom);
  // Server times. Something arrived after the list was read when the last
  // count answer for this person and workspace names a newer notification,
  // read or not:
  // every change event and every reconnect fetches one. A deleted comment's
  // notification drops out of the next answer. A row whose transaction began
  // just before the list was read but committed after it is not offered; it
  // shows on the next load.
  const newestAt =
    live &&
    live.userId === layoutData?.user.id &&
    live.organizationId === layoutData.currentOrganizationId
      ? live.newestAt
      : null;
  const isNew = newestAt !== null && newestAt > listedAt;
  if (!isNew) return null;
  return (
    <div className="mb-2 flex justify-center">
      <Button to={NOTIFICATIONS_PAGE_PATH} variant="secondary" size="sm">
        New notifications
      </Button>
    </div>
  );
}

/**
 * Pages by cursor: back to the newest page, or on to older notifications.
 * The page size is the same choice as on the other lists.
 */
function InboxPagination() {
  const { nextCursor, isFirstPage } = useLoaderData<typeof loader>();
  const [searchParams] = useSearchParams();

  const olderParams = new URLSearchParams(searchParams);
  if (nextCursor) olderParams.set("cursor", nextCursor);
  const newestParams = new URLSearchParams(searchParams);
  newestParams.delete("cursor");
  const newestSearch = newestParams.toString();

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
      <div className="flex items-center gap-2">
        {!isFirstPage ? (
          <Button
            to={`${NOTIFICATIONS_PAGE_PATH}${
              newestSearch ? `?${newestSearch}` : ""
            }`}
            variant="secondary"
            size="sm"
          >
            Newest
          </Button>
        ) : null}
        {nextCursor ? (
          <Button
            to={`${NOTIFICATIONS_PAGE_PATH}?${olderParams.toString()}`}
            variant="secondary"
            size="sm"
          >
            Older notifications
          </Button>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <PerPageItemsSelect />
        <span className="text-sm text-gray-600">per page</span>
      </div>
    </div>
  );
}

/**
 * Marks read every notification the list held when it was read, the unread
 * rows on screen included.
 */
function MarkAllReadButton() {
  const fetcher = useFetcher<InboxActionResult>({
    key: MARK_ALL_FETCHER_KEY,
  });
  const disabled = useDisabled(fetcher);
  const unread = useUnreadNotificationCount();
  const { listedAt, items } = useLoaderData<typeof loader>();
  const shownIds = shownUnreadIds(items);

  return (
    <fetcher.Form method="post" action={NOTIFICATIONS_PAGE_PATH}>
      <input type="hidden" name="intent" value="markAll" />
      <input type="hidden" name="listedAt" value={listedAt} />
      <input type="hidden" name="shownIds" value={shownIds} />
      <Button
        type="submit"
        variant="secondary"
        // The count can be 0 because it could not be read, so an unread row
        // on screen keeps the button usable.
        disabled={disabled || (unread === 0 && shownIds === "")}
      >
        {disabled ? "Marking..." : "Mark all as read"}
      </Button>
      {fetcher.state === "idle" && fetcher.data?.error ? (
        <InboxError message={fetcher.data.error.message} />
      ) : null}
    </fetcher.Form>
  );
}

/** The "Mark all as read" fetcher's key. */
const MARK_ALL_FETCHER_KEY = "mark-all-notifications-read";

/** A row's "Mark as read" fetcher key, followed by the notification's id. */
const MARK_ROW_FETCHER_KEY_PREFIX = "mark-notification-read-";

/** What the page action answers: the rows it marked, or why it refused. */
type InboxActionResult = { error?: { message: string } | null };

/**
 * A refused inbox action, in the server's words.
 *
 * @param props.message - The server's message
 */
function InboxError({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-2 text-sm text-error-500">
      {message}
    </p>
  );
}

/** One inbox row, as the loader sends it. */
export type NotificationRowItem = {
  id: string;
  unread: boolean;
  createdAt: string | Date;
  actorName: string;
  groupName: string | null;
  /** With `path`, the in-app link to the comment on its booking. */
  booking: { id: string; name: string; path: string } | null;
  excerpt: string | null;
};

/**
 * Whether a click on a link is a plain left click, the kind that opens it in
 * this tab. A click with a modifier key or another button keeps the
 * browser's own behaviour (a new tab, for example).
 *
 * @param event - The click
 * @returns `true` for a plain left click
 */
function isPlainLeftClick(event: MouseEvent) {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

/**
 * One notification.
 *
 * While the reader may open its booking, the whole row links to the comment
 * on the booking's activity. A plain click on an unread row is one POST to
 * the page action, which marks it read and redirects there, so marking and
 * moving cannot cancel each other. A read row, or a click that opens a new
 * tab, just follows the link; the activity page marks that booking's rows
 * read itself.
 *
 * Otherwise the row names neither the booking nor the comment, has no link,
 * and can be marked read in place.
 *
 * @param props.item - The row
 */
export function NotificationRow({ item }: { item: NotificationRowItem }) {
  const fetcher = useFetcher<InboxActionResult>({
    key: `${MARK_ROW_FETCHER_KEY_PREFIX}${item.id}`,
  });
  // Shown read while the call is in flight and once it succeeded; a refused
  // call shows the row unread again. `payload()` stamps `error: null` onto a
  // success, so the value is tested, not the key.
  const markedHere =
    fetcher.state !== "idle" ||
    (fetcher.data != null && fetcher.data.error == null);
  const unread = item.unread && !markedHere;

  const submit = useSubmit();

  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!unread || !isPlainLeftClick(event)) return;
    event.preventDefault();
    void submit(
      { intent: "open", notificationId: item.id },
      { method: "post", action: NOTIFICATIONS_PAGE_PATH }
    );
  };

  const markRead = () => {
    if (!unread) return;
    void fetcher.submit(
      { intent: "markRead", notificationId: item.id },
      { method: "post", action: NOTIFICATIONS_PAGE_PATH }
    );
  };

  const content = (
    <>
      <span className="mt-2 flex size-2 shrink-0 items-center">
        {unread ? (
          <span
            data-testid="notification-unread-marker"
            className="size-2 rounded-full bg-primary-500"
          />
        ) : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span
          data-testid="notification-first-line"
          className={tw(
            "break-words text-gray-900",
            unread ? "font-semibold" : "font-normal"
          )}
        >
          {unread ? <span className="sr-only">Unread: </span> : null}
          <span className={tw(!unread && "font-medium")}>
            {item.actorName}
          </span>{" "}
          mentioned{" "}
          {item.groupName ? (
            <span className={tw(!unread && "font-medium")}>
              {item.groupName}
            </span>
          ) : (
            "you"
          )}{" "}
          on{" "}
          {item.booking ? (
            <span className={tw(!unread && "font-medium")}>
              {item.booking.name}
            </span>
          ) : (
            <span className="italic text-gray-600">
              a booking you can no longer open
            </span>
          )}
        </span>
        {item.excerpt ? (
          <span className="line-clamp-2 break-words text-gray-600">
            {item.excerpt}
          </span>
        ) : null}
        <NotificationTime date={item.createdAt} />
      </span>
    </>
  );

  const rowTone = unread
    ? "bg-primary-25 hover:bg-primary-50 focus-visible:bg-primary-50"
    : "bg-white hover:bg-gray-50 focus-visible:bg-gray-50";

  return (
    <div data-testid="notification-row" data-unread={unread}>
      {item.booking ? (
        <Link
          to={item.booking.path}
          onClick={open}
          className={tw("flex gap-3 px-4 py-3", rowTone)}
        >
          {content}
        </Link>
      ) : (
        <div className={tw("flex items-start gap-3 px-4 py-3", rowTone)}>
          {content}
          {unread ? (
            <Button
              type="button"
              variant="link"
              className="shrink-0 text-sm"
              onClick={markRead}
            >
              Mark as read
            </Button>
          ) : null}
        </div>
      )}
      {unread && fetcher.state === "idle" && fetcher.data?.error ? (
        <div className="px-4 pb-3">
          <InboxError message={fetcher.data.error.message} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * When a notification arrived, as the activity log shows it ("52 minutes
 * ago"), with the exact date and time, in the reader's date format, on hover
 * and for screen readers.
 *
 * @param props.date - When the notification was created
 */
export function NotificationTime({ date }: { date: string | Date }) {
  const { formatDate } = useDateFormatter();
  const exact = formatDate(date, { includeTime: true });
  const iso = new Date(date).toISOString();
  return (
    <time dateTime={iso} title={exact} className="text-xs text-gray-500">
      {/* The relative text is computed at render, so server and browser can
          be a minute apart; the browser's value wins without a warning. */}
      <span suppressHydrationWarning>{timeAgo(date)}</span>
      <span className="sr-only">, {exact}</span>
    </time>
  );
}
