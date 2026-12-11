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
 *   has since been re-read would skip or repeat rows);
 * - a row shown as read before the server confirmed it goes back to unread
 *   when the server refuses.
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

/** A request that failed, kept so the screen can show it and send it again. */
export type InboxError = {
  message: string;
  /** The page to read again: null for the newest, else the older page's cursor. */
  cursor: string | null;
};

/** The inbox screen's state. */
export type InboxState = {
  /** The workspace `list` and `error` belong to; null before the first read. */
  orgId: string | null;
  list: InboxList | null;
  error: InboxError | null;
};

/** The inbox before anything was read. */
export const EMPTY_INBOX: InboxState = { orgId: null, list: null, error: null };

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
  /** Show one row as read, ahead of the server. */
  | { type: "read"; orgId: string; id: string }
  /** The server did not mark the row read: show it unread again. */
  | { type: "unread"; orgId: string; id: string; message: string }
  /** Show every row as read, ahead of the server. */
  | { type: "allRead"; orgId: string };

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
      : { orgId: action.orgId, list: null, error: null };
  }
  // An answer or a tap from a workspace the screen has left.
  if (action.orgId !== state.orgId) return state;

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
          unreadCount: page.unreadCount,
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
        error: { message: action.message, cursor: action.cursor },
      };
    case "read":
      return withRow(state, action.id, false);
    case "unread":
      return {
        ...withRow(state, action.id, true),
        error: { message: action.message, cursor: null },
      };
    case "allRead":
      return state.list
        ? {
            ...state,
            list: {
              ...state.list,
              items: state.list.items.map((item) => ({
                ...item,
                unread: false,
              })),
              unreadCount: 0,
            },
          }
        : state;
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

/**
 * Sets one row read or unread and moves the count with it. A row that is
 * already that way, or not in the list, changes nothing, so the count never
 * moves twice for one row.
 */
function withRow(state: InboxState, id: string, unread: boolean): InboxState {
  const { list } = state;
  if (!list?.items.some((item) => item.id === id && item.unread !== unread)) {
    return state;
  }
  return {
    ...state,
    list: {
      ...list,
      items: list.items.map((item) =>
        item.id === id ? { ...item, unread } : item
      ),
      unreadCount: Math.max(0, list.unreadCount + (unread ? 1 : -1)),
    },
  };
}

/**
 * What the inbox screen shows for the open workspace: nothing of another
 * workspace's, also in the moment between the switch and the next read.
 *
 * @param state - The inbox state
 * @param orgId - The open workspace
 * @returns The list and error read for that workspace, else neither
 */
export function inboxFor(
  state: InboxState,
  orgId: string | null
): Pick<InboxState, "list" | "error"> {
  return orgId !== null && state.orgId === orgId
    ? { list: state.list, error: state.error }
    : { list: null, error: null };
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
