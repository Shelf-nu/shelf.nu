/**
 * Tells a person's open tabs that their notifications changed, so each tab
 * fetches its unread count again.
 *
 * Call it after a notification row is written, delivered or read, once the
 * write has committed. The payload goes through the notification bus, so a
 * tab connected to another machine hears it too.
 *
 * @see {@link file://./live-update.ts} the payload and the event name
 */
import { publishNotification } from "~/utils/emitter/notification-bus.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { NOTIFICATIONS_CHANGED_TYPE } from "./live-update";
import type { NotificationsChangedPayload } from "./live-update";

/**
 * Publishes that a person's notifications in a workspace changed. Never
 * throws: a missed update only leaves a tab's count stale until its next
 * page load, so it must not fail the write that caused it.
 *
 * @param args.userId - Whose notifications changed
 * @param args.organizationId - The workspace they changed in
 */
export function publishNotificationsChanged({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): void {
  try {
    const payload: NotificationsChangedPayload = {
      type: NOTIFICATIONS_CHANGED_TYPE,
      senderId: userId,
      organizationId,
      time: Date.now(),
    };
    publishNotification(JSON.stringify(payload));
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to publish a notification count update.",
        additionalData: { userId, organizationId },
        label: "Notification",
      })
    );
  }
}
