/**
 * State of the Notifications inbox and of the bell's unread count, each tied
 * to the workspace it was read for.
 *
 * Both are read by requests that can still be on their way when the person
 * switches workspace, pulls to refresh or scrolls to the next page, and they
 * do not come back in the order they were sent. Every answer therefore says
 * which workspace (and which page) it is for, and is dropped unless it still
 * fits what the screen shows:
 *
 * - an answer for another workspace than the open one changes nothing, and
 *   rows read for one workspace never show under another;
 * - an older page is appended only while the list still ends where that
 *   page starts (the server's cursor is exclusive, so a page for a list that
 *   has since been re-read would skip or repeat rows), and it adds rows
 *   only: the unread count is the newest page's, moved by the marks the
 *   server confirmed, never an older page's earlier snapshot.
 *
 * Marking read is shown ahead of the server, and kept apart from what the
 * server answered: `list` holds the rows as the server last gave or
 * confirmed them, `pending` the marks made here (a mark all on its way, and
 * every row marked read that the server has not refused). The screen shows
 * the two together ({@link inboxFor}). A mark the server refuses is only
 * taken out of `pending`, so the row shows whatever the server last said,
 * and a refusal that arrives after another mark or a re-read made the row
 * read changes nothing. The refused mark is kept with the error, to send it
 * again.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./notifications-inbox.test.ts}
 * @see {@link file://../app/(tabs)/notifications.tsx}
 * @see {@link file://../components/notifications-bell.tsx}
 */
import type { NotificationItem, NotificationsResponse } from "./api/types";

/** The inbox rows loaded so far. */
export type InboxList = {
  items: NotificationItem[];
  /** Where the next, older page starts; null once the last page is in. */
  nextCursor: string | null;
  unreadCount: number;
  /** When the newest page was read; mark all only marks rows from before it. */
  listedAt: number;
};

/** What to send again after a failure. */
export type InboxRetry =
  /** Read a page: the newest (`cursor` null) or the older one at `cursor`. */
  | { kind: "page"; cursor: string | null }
  /** Mark one row read. */
  | { kind: "markRead"; id: string }
  /** Mark every row read. */
  | { kind: "markAll" };

/** A request that failed, kept so the screen can show it and send it again. */
export type InboxError = { message: string; retry: InboxRetry };

/** The marks made on this screen, shown over the server's rows. */
export type InboxPending = {
  /**
   * The rows marked read one by one: on their way, or confirmed. A
   * confirmed row stays here, so a list the server read before the mark and
   * that arrives after it cannot show the row unread again. Only a refusal
   * takes a row out.
   */
  readIds: readonly string[];
  /**
   * The cutoff of the mark all on its way (the `listedAt` it was sent
   * with), or null when none is. The server marks only rows created up to
   * it, so only those show read.
   */
  allUpTo: number | null;
};

/** The inbox screen's state. */
export type InboxState = {
  /** The workspace everything here belongs to; null before the first read. */
  orgId: string | null;
  /** The rows as the server last gave or confirmed them. */
  list: InboxList | null;
  pending: InboxPending;
  error: InboxError | null;
};

/** No marks on their way. */
const NOTHING_PENDING: InboxPending = { readIds: [], allUpTo: null };

/** The inbox before anything was read. */
export const EMPTY_INBOX: InboxState = {
  orgId: null,
  list: null,
  pending: NOTHING_PENDING,
  error: null,
};

/**
 * A change to the inbox. Every action names the workspace it is about; one
 * about another workspace than the state's is ignored.
 */
export type InboxAction =
  /** The newest page of `orgId` is being read: another workspace's rows go. */
  | { type: "opened"; orgId: string }
  /** A page arrived; `cursor` is the one it was asked with (null: newest). */
  | {
      type: "page";
      orgId: string;
      cursor: string | null;
      page: NotificationsResponse;
    }
  /** Reading the page at `cursor` failed. */
  | { type: "failed"; orgId: string; cursor: string | null; message: string }
  /** One row is being marked read: show it read ahead of the server. */
  | { type: "read"; orgId: string; id: string }
  /** The server marked the row read. */
  | { type: "readDone"; orgId: string; id: string }
  /** The server did not mark the row read. */
  | { type: "readFailed"; orgId: string; id: string; message: string }
  /**
   * Every row listed up to `listedAt` is being marked read: show those read
   * ahead of the server.
   */
  | { type: "allRead"; orgId: string; listedAt: number }
  /** The server marked the rows up to this request's `listedAt` read. */
  | { type: "allReadDone"; orgId: string; listedAt: number }
  /** The server refused the mark all sent with this `listedAt`. */
  | {
      type: "allReadFailed";
      orgId: string;
      listedAt: number;
      message: string;
    };

/**
 * Applies one change to the inbox.
 *
 * @param state - The current state
 * @param action - What happened
 * @returns The next state; the same object when the action no longer fits
 */
export function inboxReducer(
  state: InboxState,
  action: InboxAction
): InboxState {
  if (action.type === "opened") {
    return state.orgId === action.orgId
      ? state
      : { ...EMPTY_INBOX, orgId: action.orgId };
  }
  // An answer or a tap from a workspace the screen has left.
  if (action.orgId !== state.orgId) return state;
  const { pending } = state;

  switch (action.type) {
    case "page": {
      const { page, cursor } = action;
      if (cursor === null) {
        return { ...state, error: null, list: toList(page) };
      }
      // The list was re-read since this page was asked for.
      if (state.list?.nextCursor !== cursor) return state;
      return {
        ...state,
        error: null,
        list: {
          ...state.list,
          items: [...state.list.items, ...page.items],
          nextCursor: page.nextCursor,
          // The count stays: this page counted before any mark made since
          // it was asked for.
        },
      };
    }
    case "failed":
      // A failed older page of a list that has moved on says nothing.
      if (action.cursor !== null && state.list?.nextCursor !== action.cursor) {
        return state;
      }
      return {
        ...state,
        error: {
          message: action.message,
          retry: { kind: "page", cursor: action.cursor },
        },
      };
    case "read":
      if (pending.readIds.includes(action.id)) return state;
      return {
        ...state,
        pending: { ...pending, readIds: [...pending.readIds, action.id] },
        // Sending the same mark again takes its error down.
        error: isRetryOf(state.error, { kind: "markRead", id: action.id })
          ? null
          : state.error,
      };
    case "readDone":
      // The mark stays in `pending.readIds`: see {@link InboxPending}.
      return withRowRead(state, action.id);
    case "readFailed":
      return {
        ...state,
        pending: withoutRead(pending, action.id),
        // A row that another mark or a re-read made read has nothing left
        // to send again.
        error: isUnread(state.list, action.id)
          ? {
              message: action.message,
              retry: { kind: "markRead", id: action.id },
            }
          : state.error,
      };
    case "allRead":
      return {
        ...state,
        pending: { ...pending, allUpTo: action.listedAt },
        error: isRetryOf(state.error, { kind: "markAll" }) ? null : state.error,
      };
    case "allReadDone":
      return {
        ...state,
        // The request's own cutoff is confirmed, whatever a later mark all
        // still on its way was sent with.
        pending: withoutAllUpTo(pending, action.listedAt),
        list: state.list && readUpTo(state.list, action.listedAt),
      };
    case "allReadFailed":
      return {
        ...state,
        pending: withoutAllUpTo(pending, action.listedAt),
        error: { message: action.message, retry: { kind: "markAll" } },
      };
  }
}

/** The list a newest page starts. */
function toList(page: NotificationsResponse): InboxList {
  return {
    items: page.items,
    nextCursor: page.nextCursor,
    unreadCount: page.unreadCount,
    listedAt: page.listedAt,
  };
}

/** A row, read. The same object when it already is. */
function asRead(item: NotificationItem): NotificationItem {
  return item.unread ? { ...item, unread: false } : item;
}

/**
 * The list after a mark all with this cutoff: every row created up to it is
 * read, as the server marks them. A row that arrived after the cutoff (a
 * refresh brought it in while the mark was on its way) stays unread, and
 * such rows are all that is left to count: the mark covers every older row,
 * loaded or not.
 *
 * @param list - The rows
 * @param cutoff - The mark all's `listedAt` (epoch ms, server clock)
 * @returns The list with the rows up to the cutoff read
 */
function readUpTo(list: InboxList, cutoff: number): InboxList {
  const items = list.items.map((item) =>
    Date.parse(item.createdAt) <= cutoff ? asRead(item) : item
  );
  return {
    ...list,
    items,
    unreadCount: items.filter((item) => item.unread).length,
  };
}

/** Whether the server's rows hold this one as unread. */
function isUnread(list: InboxList | null, id: string): boolean {
  return list?.items.some((item) => item.id === id && item.unread) ?? false;
}

/**
 * The pending marks once the mark all sent with `listedAt` has answered. A
 * later mark all still on its way keeps its own cutoff.
 */
function withoutAllUpTo(pending: InboxPending, listedAt: number): InboxPending {
  return pending.allUpTo === listedAt ? { ...pending, allUpTo: null } : pending;
}

/** The pending marks without one row's. */
function withoutRead(pending: InboxPending, id: string): InboxPending {
  return pending.readIds.includes(id)
    ? { ...pending, readIds: pending.readIds.filter((held) => held !== id) }
    : pending;
}

/** Whether an error is about the request `retry` sends. */
function isRetryOf(error: InboxError | null, retry: InboxRetry): boolean {
  if (!error || error.retry.kind !== retry.kind) return false;
  return (
    error.retry.kind !== "markRead" ||
    (retry.kind === "markRead" && error.retry.id === retry.id)
  );
}

/**
 * Sets one of the server's rows read and moves the count with it. A row
 * that is read already, or not in the list, changes nothing, so the count
 * never moves twice for one row.
 */
function withRowRead(state: InboxState, id: string): InboxState {
  const { list } = state;
  if (!list || !isUnread(list, id)) return state;
  return {
    ...state,
    list: {
      ...list,
      items: list.items.map((item) => (item.id === id ? asRead(item) : item)),
      unreadCount: Math.max(0, list.unreadCount - 1),
    },
  };
}

/**
 * What the inbox screen shows for the open workspace: the server's rows with
 * the marks still on their way applied, and nothing of another workspace's,
 * also in the moment between the switch and the next read.
 *
 * @param state - The inbox state
 * @param orgId - The open workspace
 * @returns The list to show and the error for that workspace, else neither
 */
export function inboxFor(
  state: InboxState,
  orgId: string | null
): Pick<InboxState, "list" | "error"> {
  if (orgId === null || state.orgId !== orgId) {
    return { list: null, error: null };
  }
  const { pending, error } = state;
  if (!state.list) return { list: null, error };
  const list =
    pending.allUpTo === null
      ? state.list
      : readUpTo(state.list, pending.allUpTo);
  const marked = list.items.filter(
    (item) => item.unread && pending.readIds.includes(item.id)
  ).length;
  if (marked === 0) return { list, error };
  return {
    list: {
      ...list,
      items: list.items.map((item) =>
        pending.readIds.includes(item.id) ? asRead(item) : item
      ),
      unreadCount: Math.max(0, list.unreadCount - marked),
    },
    error,
  };
}

/** The bell's unread count and the workspace it was read for. */
export type WorkspaceUnread = { orgId: string; count: number } | null;

/**
 * The bell's count after an answer of the unread-count route.
 *
 * @param held - The count held so far
 * @param answer - The workspace the count was asked for, and the count (null
 *   when the read failed)
 * @param openOrgId - The workspace open now
 * @returns The answer's count when it is for the open workspace; otherwise
 *   what was held (a failed read keeps the last count, and an earlier
 *   workspace's answer never replaces the open one's)
 */
export function unreadAfterAnswer(
  held: WorkspaceUnread,
  answer: { orgId: string; count: number | null },
  openOrgId: string | null
): WorkspaceUnread {
  if (answer.orgId !== openOrgId || answer.count === null) return held;
  return { orgId: answer.orgId, count: answer.count };
}

/**
 * The count the bell shows: the held one when it was read for the open
 * workspace, else zero.
 *
 * @param held - The count held
 * @param openOrgId - The workspace open now
 * @returns The count to show
 */
export function unreadShown(
  held: WorkspaceUnread,
  openOrgId: string | null
): number {
  return held && held.orgId === openOrgId ? held.count : 0;
}
