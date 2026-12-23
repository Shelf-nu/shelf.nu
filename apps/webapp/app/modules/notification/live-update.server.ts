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
import {
  MAX_NOTIFY_PAYLOAD_BYTES,
  publishNotification,
} from "~/utils/emitter/notification-bus.server";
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
      recipientUserIds: [userId],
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

/**
 * Tells many people at once that their notifications in a workspace changed,
 * with as few bus messages as fit: each payload lists as many recipients as
 * stay under {@link MAX_NOTIFY_PAYLOAD_BYTES} (about 250 ids). A role mention
 * reaching hundreds of people is a few messages, not one per person. Never
 * throws, like {@link publishNotificationsChanged}.
 *
 * @param args.userIds - Whose notifications changed
 * @param args.organizationId - The workspace they changed in
 * @param args.reason - What happened; see {@link NotificationsChangeReason}
 */
export function publishNotificationsChangedToMany({
  userIds,
  organizationId,
  reason,
}: {
  userIds: readonly string[];
  organizationId: string;
  reason: Exclude<NotificationsChangeReason, "read">;
}): void {
  const recipients = [...new Set(userIds)];
  if (recipients.length === 0) return;
  try {
    const build = (chunk: string[]): string =>
      JSON.stringify({
        type: NOTIFICATIONS_CHANGED_TYPE,
        recipientUserIds: chunk,
        organizationId,
        time: Date.now(),
        reason,
      } satisfies NotificationsChangedPayload);
    const encoder = new TextEncoder();
    // The payload with no ids, then each id's quoted length and its comma.
    const baseBytes = encoder.encode(build([])).length;
    let chunk: string[] = [];
    let bytes = baseBytes;
    for (const userId of recipients) {
      const idBytes = encoder.encode(JSON.stringify(userId)).length + 1;
      if (chunk.length > 0 && bytes + idBytes > MAX_NOTIFY_PAYLOAD_BYTES) {
        publishNotification(build(chunk));
        chunk = [];
        bytes = baseBytes;
      }
      chunk.push(userId);
      bytes += idBytes;
    }
    if (chunk.length > 0) publishNotification(build(chunk));
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to publish a notification count update.",
        additionalData: { organizationId, recipients: recipients.length },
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
 * deleted, and returns a function that tells them, in as few bus messages as
 * fit, once the delete has committed. Deleting a comment or a booking deletes its notifications too
 * (database cascades), and a cascade publishes nothing, so without this the
 * readers' open tabs would keep a count that is too high.
 *
 * Never throws: a failed read returns a function that tells nobody, so a
 * delete is never blocked by it.
 *
 * @param args.organizationId - The workspace the records are in
 * @param args.records - The bookings, or the one comment, being deleted
 * @param args.client - The delete's transaction, when the read must see
 *   what that transaction's locks hold still; the plain client otherwise
 * @returns Call it after the delete committed
 */
export async function prepareNotificationsRemovedAnnouncement({
  organizationId,
  records,
  client = db,
}: {
  organizationId: string;
  records: NotificationRecordsToDelete;
  client?: Pick<typeof db, "notification">;
}): Promise<() => void> {
  try {
    const mention =
      "bookingNoteId" in records
        ? { bookingNoteId: records.bookingNoteId }
        : { bookingId: { in: [...records.bookingIds] } };
    if ("bookingIds" in records && records.bookingIds.length === 0) {
      return () => {};
    }
    const rows = await client.notification.findMany({
      where: { organizationId, readAt: null, mention },
      select: { recipientUserId: true },
      distinct: ["recipientUserId"],
    });
    return () =>
      publishNotificationsChangedToMany({
        userIds: rows.map(({ recipientUserId }) => recipientUserId),
        organizationId,
        reason: "updated",
      });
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
