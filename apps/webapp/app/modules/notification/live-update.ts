/**
 * Live notification count: the names shared by the server, which says a
 * person's notifications changed, and the browser, which then fetches the
 * unread count again. No server imports, so client code can use it.
 *
 * The server publishes a {@link NotificationsChangedPayload} on the same bus
 * as toasts. `/api/sse/notification` sends it as a
 * {@link NOTIFICATIONS_CHANGED_EVENT} event instead of a toast, to every tab
 * of the person, because it carries no `tabId`.
 *
 * @see {@link file://./live-update.server.ts} the publisher
 * @see {@link file://./../../routes/api+/sse.notification.ts} the stream
 * @see {@link file://./../../hooks/use-live-notification-count.ts} the listener
 */

/** The `type` of the payload that says a person's notifications changed. */
export const NOTIFICATIONS_CHANGED_TYPE = "notificationsChanged";

/** The SSE event name the stream uses for that payload. */
export const NOTIFICATIONS_CHANGED_EVENT = "notifications-changed";

/** The resource route that answers the current workspace's unread count. */
export const NOTIFICATIONS_UNREAD_COUNT_PATH =
  "/api/notifications/unread-count";

/** What the server publishes when a person's notifications change. */
export type NotificationsChangedPayload = {
  type: typeof NOTIFICATIONS_CHANGED_TYPE;
  /** The person whose tabs are told; the stream sends it to no one else. */
  senderId: string;
  /** The workspace the change is in. */
  organizationId: string;
  /** Makes two changes in a row two distinct events. */
  time: number;
};

/**
 * Whether a parsed bus payload says a person's notifications changed.
 *
 * @param payload - A payload read from the bus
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
