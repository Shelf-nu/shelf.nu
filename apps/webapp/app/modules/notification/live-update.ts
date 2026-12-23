/**
 * Live notification count: the names shared by the server, which says a
 * person's notifications changed, and the browser, which then fetches the
 * unread count again. No server imports, so client code can use it.
 *
 * The server publishes a {@link NotificationsChangedPayload} on the same bus
 * as toasts. `/api/sse/notification` sends it as a
 * {@link NOTIFICATIONS_CHANGED_EVENT} event instead of a toast, to every tab
 * of the person, because it carries no `tabId`. Each time the stream
 * (re)connects it also sends a {@link NOTIFICATIONS_SYNC_EVENT}, so a tab
 * catches up on changes it missed while disconnected.
 *
 * @see {@link file://./live-update.server.ts} the publisher
 * @see {@link file://./../../routes/api+/sse.notification.ts} the stream
 * @see {@link file://./../../hooks/use-live-notification-count.ts} the listener
 */

/** The `type` of the payload that says a person's notifications changed. */
export const NOTIFICATIONS_CHANGED_TYPE = "notificationsChanged";

/** The SSE event name the stream uses for that payload. */
export const NOTIFICATIONS_CHANGED_EVENT = "notifications-changed";

/**
 * The SSE event the stream sends when it (re)connects. Its data is the
 * server's time, in milliseconds.
 */
export const NOTIFICATIONS_SYNC_EVENT = "notifications-sync";

/**
 * How long a tab waits before it fetches the count: a random 1 to 2 seconds.
 * One role mention or one deploy reaches every tab of many people at once,
 * and the wait spreads their fetches out.
 *
 * @returns The wait, in milliseconds
 */
export function countFetchDelayMs(): number {
  return 1000 + Math.random() * 1000;
}

/** The resource route that answers the current workspace's unread count. */
export const NOTIFICATIONS_UNREAD_COUNT_PATH =
  "/api/notifications/unread-count";

/** What the server publishes when a person's notifications change. */
export type NotificationsChangedPayload = {
  type: typeof NOTIFICATIONS_CHANGED_TYPE;
  /**
   * The person a browser's copy is for. Set only by the stream, on the copy
   * it sends one person; never on the bus. A build that predates this signal
   * shows any bus payload naming the signed-in person as a `senderId` as a
   * toast, which this payload cannot render, so the bus copy names nobody
   * there.
   */
  senderId?: string;
  /**
   * Everyone whose tabs are told: one person, or many when one change
   * reaches many at once (a role mention). Set on the bus; the stream sends
   * the payload to each person in it, without the list, and to no one else.
   */
  recipientUserIds?: string[];
  /** The workspace the change is in. */
  organizationId: string;
  /**
   * Server time, in ms, when the change was published. Two changes in a row
   * are two distinct events because of it, and the inbox compares it with
   * the time its list was read to tell whether a notification is new.
   */
  time: number;
  /**
   * What happened: a new notification arrived (`created`), rows were read
   * (`read`), or rows changed otherwise, such as a delivery check or a
   * deleted comment (`updated`).
   */
  reason: NotificationsChangeReason;
  /**
   * The tab whose request read the rows, for `read` changes made in a tab.
   * That tab already reloads its own data after the request, so it ignores
   * the event.
   */
  originTabId?: string;
};

/** Why a person's notifications changed. */
export type NotificationsChangeReason = "created" | "read" | "updated";

/** The unread count as the count route and the layout loader send it. */
export type UnreadNotificationCount = {
  count: number;
  organizationId: string;
  /**
   * Server time, in ms, when the count was read. Of two answers, the one
   * read later wins, whichever arrived first.
   */
  countedAt: number;
  /**
   * Server time, in ms, when the newest unread notification was created;
   * `null` when nothing is unread. A tab that reconnects offers "New
   * notifications" when this is newer than the list it shows.
   */
  newestUnreadAt: number | null;
};

/**
 * Whether a bus payload is for a person: for a "notifications changed"
 * signal, they are in its `recipientUserIds`; for any other payload, such as
 * a toast, they are its `senderId`, whatever list it carries. The stream
 * sends a payload only to its people.
 *
 * @param payload - A parsed bus payload
 * @param userId - The signed-in person the stream is for
 * @returns `true` when the payload is theirs
 */
export function isPayloadFor(
  payload: { senderId?: unknown; recipientUserIds?: unknown },
  userId: string
): boolean {
  if (!isNotificationsChangedPayload(payload)) {
    return payload.senderId === userId;
  }
  return (
    Array.isArray(payload.recipientUserIds) &&
    payload.recipientUserIds.includes(userId)
  );
}

/**
 * Whether a payload read off the bus is the "notifications changed" signal.
 *
 * @param payload - A parsed bus payload
 * @returns `true` for a {@link NotificationsChangedPayload}
 */
export function isNotificationsChangedPayload(
  payload: unknown
): payload is NotificationsChangedPayload {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { type?: unknown }).type === NOTIFICATIONS_CHANGED_TYPE
  );
}
