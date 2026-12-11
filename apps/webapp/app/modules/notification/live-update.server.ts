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
import { db } from "~/database/db.server";
import { publishNotification } from "~/utils/emitter/notification-bus.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { getTabId } from "~/utils/tab-id.server";
import { NOTIFICATIONS_CHANGED_TYPE } from "./live-update";
import type {
  NotificationsChangedPayload,
  NotificationsChangeReason,
} from "./live-update";

/**
 * Publishes that a person's notifications in a workspace changed. Never
 * throws: a missed update only leaves a tab's count stale until its next
 * page load, so it must not fail the write that caused it.
 *
 * A `read` change made in a request carries the tab that made it, so that
 * tab can ignore the event: it reloads its own data after the request.
 *
 * @param args.userId - Whose notifications changed
 * @param args.organizationId - The workspace they changed in
 * @param args.reason - What happened; see {@link NotificationsChangeReason}
 */
export function publishNotificationsChanged({
  userId,
  organizationId,
  reason,
}: {
  userId: string;
  organizationId: string;
  reason: NotificationsChangeReason;
}): void {
  try {
    const originTabId = reason === "read" ? getTabId() : undefined;
    const payload: NotificationsChangedPayload = {
      type: NOTIFICATIONS_CHANGED_TYPE,
      senderId: userId,
      organizationId,
      time: Date.now(),
      reason,
      ...(originTabId && { originTabId }),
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

/** The records whose notifications a delete is about to remove. */
export type NotificationRecordsToDelete =
  | { bookingIds: readonly string[] }
  | { bookingNoteId: string };

/**
 * Reads who has unread notifications about records that are about to be
 * deleted, and returns a function that tells them once the delete has
 * committed. Deleting a comment or a booking deletes its notifications too
 * (database cascades), and a cascade publishes nothing, so without this the
 * readers' open tabs would keep a count that is too high.
 *
 * Never throws: a failed read returns a function that tells nobody, so a
 * delete is never blocked by it.
 *
 * @param args.organizationId - The workspace the records are in
 * @param args.records - The bookings, or the one comment, being deleted
 * @returns Call it after the delete committed
 */
export async function prepareNotificationsRemovedAnnouncement({
  organizationId,
  records,
}: {
  organizationId: string;
  records: NotificationRecordsToDelete;
}): Promise<() => void> {
  try {
    const mention =
      "bookingNoteId" in records
        ? { bookingNoteId: records.bookingNoteId }
        : { bookingId: { in: [...records.bookingIds] } };
    if ("bookingIds" in records && records.bookingIds.length === 0) {
      return () => {};
    }
    const rows = await db.notification.findMany({
      where: { organizationId, readAt: null, mention },
      select: { recipientUserId: true },
      distinct: ["recipientUserId"],
    });
    return () => {
      for (const { recipientUserId } of rows) {
        publishNotificationsChanged({
          userId: recipientUserId,
          organizationId,
          reason: "updated",
        });
      }
    };
  } catch (cause) {
    Logger.warn(
      new ShelfError({
        cause,
        message: "Could not read who to tell about removed notifications.",
        additionalData: { organizationId },
        label: "Notification",
      })
    );
    return () => {};
  }
}
