/**
 * Mention email preference
 *
 * Reads and writes the one per-person switch for mention emails
 * (`NotificationPreference.mentionEmails`). It sits in the same row as the
 * push switches and follows the same rule: no row means on. It belongs to the
 * person, not to a workspace, so it covers every workspace they are in.
 *
 * The switch is applied at send time by `checkNotificationDelivery`.
 *
 * @see {@link file://./service.server.ts} where the switch is applied
 * @see {@link file://../push/preferences.server.ts} the push switches
 * @see {@link file://../../routes/_layout+/account-details.notifications.tsx} the settings tab
 */
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";

/**
 * Whether a person gets mention emails. On for someone who never changed it.
 *
 * @param userId - The person whose switch to read
 * @returns Whether mention emails are on
 * @throws {ShelfError} If the database read fails
 */
export async function getMentionEmailPreference(
  userId: string
): Promise<boolean> {
  try {
    const row = await db.notificationPreference.findUnique({
      where: { userId },
      select: { mentionEmails: true },
    });
    return row?.mentionEmails ?? true;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while loading your notification settings.",
      additionalData: { userId },
      label: "Notification",
    });
  }
}

/**
 * Turns a person's mention emails on or off and leaves their push switches as
 * they were.
 *
 * @param userId - The person whose switch to change
 * @param enabled - Whether mention emails are on
 * @returns The saved value
 * @throws {ShelfError} If the database write fails
 */
export async function setMentionEmailPreference(
  userId: string,
  enabled: boolean
): Promise<boolean> {
  try {
    const row = await db.notificationPreference.upsert({
      where: { userId },
      create: { userId, mentionEmails: enabled },
      update: { mentionEmails: enabled },
      select: { mentionEmails: true },
    });
    return row.mentionEmails;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while saving your notification settings.",
      additionalData: { userId, enabled },
      label: "Notification",
    });
  }
}
