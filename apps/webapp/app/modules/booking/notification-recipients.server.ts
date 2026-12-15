/**
 * Booking Notification Recipient Resolver
 *
 * Central module for determining who should receive email notifications
 * for any booking-related event. All booking notification paths (immediate
 * actions, scheduled jobs, and update emails) funnel through this resolver
 * to ensure consistent recipient selection and deduplication.
 *
 * Resolution order (first-match wins for dedup):
 *   1. Custodian (always included)
 *   2. Booking creator (if org setting enabled)
 *   3. The workspace booking broadcast audience (RESERVATION events whose
 *      maker's role triggers it, if org setting enabled)
 *   4. Always-notify team members (org-level setting)
 *   5. Per-booking notification recipients
 *
 * After resolution, the editor (user performing the action) is excluded
 * from non-scheduled notifications so they don't email themselves.
 */
import type {
  DateFormatPreference,
  TimeFormatPreference,
  WeekStartPreference,
} from "@prisma/client";
import { db } from "~/database/db.server";
import type { BookingForEmail } from "~/emails/types";
import { getBookingNotificationSettingsForOrg } from "~/modules/booking-settings/service.server";
import { getOrganizationNotificationAudience } from "~/modules/organization/service.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";

/**
 * Discriminated set of booking lifecycle events that trigger notifications.
 *
 * - `RESERVATION`: a new booking is confirmed / reserved. Recipients for a
 *   reservation request are resolved under this event too (the broadcast
 *   fires); the sender then titles it `REQUEST_RECEIVED`
 * - `REQUEST_RECEIVED`: a reservation request was submitted in a workspace
 *   that requires approval; a title, never a recipient-resolution event
 * - `APPROVED`: an administrator or manager approved a pending reservation request
 * - `CHECKOUT_REMINDER` — scheduled reminder before checkout time
 * - `CHECKIN_REMINDER` — scheduled reminder before checkin time
 * - `CHECKIN` — booking assets have been checked in (completed)
 * - `OVERDUE` — booking has passed its end date without checkin
 * - `OVERDUE_REMINDER`: the daily reminder while a booking stays overdue;
 *   resolves the same recipients as `OVERDUE`
 * - `CANCEL` — booking was cancelled by a user
 * - `REVERT_TO_DRAFT` — a reserved booking was sent back to draft
 * - `EXTEND`: booking end date was moved later
 * - `SHORTEN`: booking end date was moved earlier
 * - `DELETE` — booking was permanently deleted
 * - `UPDATE` — booking fields or assets were modified
 */
export type BookingEventType =
  | "RESERVATION"
  | "REQUEST_RECEIVED"
  | "APPROVED"
  | "CHECKOUT_REMINDER"
  | "CHECKIN_REMINDER"
  | "CHECKIN"
  | "OVERDUE"
  | "OVERDUE_REMINDER"
  | "CANCEL"
  | "REVERT_TO_DRAFT"
  | "EXTEND"
  | "SHORTEN"
  | "DELETE"
  | "UPDATE";

/**
 * A resolved notification recipient with contextual reason.
 *
 * @property email - Recipient's email address
 * @property firstName - Recipient's first name (nullable for team-member-only users)
 * @property lastName - Recipient's last name (nullable for team-member-only users)
 * @property userId - The user's database ID, used for editor exclusion matching
 * @property dateFormat - Raw (nullable) date-format preference, carried so the
 *   send loop resolves this recipient's prefs from the already-loaded row via
 *   `resolveFormatPrefs` — avoids a per-recipient DB fetch (N+1)
 * @property timeFormat - Raw (nullable) time-format preference (see `dateFormat`)
 * @property weekStart - Raw (nullable) week-start preference (see `dateFormat`)
 * @property timeZone - Raw (nullable) IANA time zone (see `dateFormat`)
 * @property reason - Why this person receives the notification; drives the
 *   personalized footer in the email template (see `NotificationReasonFooter`)
 */
export type NotificationRecipient = {
  email: string;
  firstName: string | null;
  lastName: string | null;
  userId: string;
  // Raw (nullable) format prefs, carried so the send loop can resolve prefs
  // from this already-loaded row via resolveFormatPrefs — avoids an N+1.
  dateFormat: DateFormatPreference | null;
  timeFormat: TimeFormatPreference | null;
  weekStart: WeekStartPreference | null;
  timeZone: string | null;
  reason:
    | "custodian"
    | "creator"
    | "admin"
    | "always_notify"
    | "booking_recipient";
};

/**
 * Resolves the list of recipients who should receive an email notification
 * for a given booking event.
 *
 * **Deduplication strategy:** Recipients are collected into a `Map` keyed by
 * email address. The first entry for a given email wins, so the order of
 * resolution (custodian -> creator -> admins -> always-notify -> per-booking)
 * determines which `reason` label a user gets if they appear in multiple
 * categories.
 *
 * **Members only:** a recipient who is no longer a member of the workspace is
 * dropped, whichever link put them on the list.
 *
 * **Editor exclusion:** The user who triggered the action (`editorUserId`)
 * is removed from the final list for immediate (non-scheduled) notifications,
 * so they don't receive an email for their own action. This exclusion is
 * skipped for scheduled jobs (`isScheduledJob: true`) because there is no
 * human editor in that context.
 *
 * **Error handling:** Returns an empty array on failure to avoid blocking
 * the booking flow. Errors are logged via `Logger.error`.
 *
 * @param booking - The booking with included relations (custodianUser, creator, etc.)
 * @param eventType - The booking event triggering the notification
 * @param organizationId - Used to fetch org-level notification settings and admins
 * @param editorUserId - The user performing the action; excluded from recipients
 *   unless this is a scheduled job
 * @param isScheduledJob - When true, skips editor exclusion (no human editor)
 * @returns Deduplicated list of recipients with valid email addresses
 */
export async function getBookingNotificationRecipients({
  booking,
  eventType,
  organizationId,
  editorUserId,
  isScheduledJob,
  alertsOrgOnReservation,
}: {
  booking: BookingForEmail;
  eventType: BookingEventType;
  organizationId: string;
  editorUserId?: string;
  isScheduledJob?: boolean;
  /**
   * The reserving member's role triggers the workspace booking broadcast
   * (`notifications.reservationAlertsAdmins`): their reservation is a
   * "pickup" request someone else must handle.
   */
  alertsOrgOnReservation?: boolean;
}): Promise<NotificationRecipient[]> {
  try {
    const recipients = new Map<string, NotificationRecipient>();

    // 1. Custodian is always notified — added first so they get the
    //    "custodian" reason label even if they're also an admin or creator.
    if (booking.custodianUser?.email) {
      recipients.set(booking.custodianUser.email, {
        email: booking.custodianUser.email,
        firstName: booking.custodianUser.firstName ?? null,
        lastName: booking.custodianUser.lastName ?? null,
        userId: booking.custodianUser.id,
        dateFormat: booking.custodianUser.dateFormat,
        timeFormat: booking.custodianUser.timeFormat,
        weekStart: booking.custodianUser.weekStart,
        timeZone: booking.custodianUser.timeZone,
        reason: "custodian",
      });
    }

    // 2. Fetch org-level booking notification settings
    const settings = await getBookingNotificationSettingsForOrg(organizationId);

    // 3. Optionally add the booking creator
    if (settings.notifyBookingCreator && booking.creator?.email) {
      if (!recipients.has(booking.creator.email)) {
        recipients.set(booking.creator.email, {
          email: booking.creator.email,
          firstName: booking.creator.firstName ?? null,
          lastName: booking.creator.lastName ?? null,
          userId: booking.creator.id,
          dateFormat: booking.creator.dateFormat,
          timeFormat: booking.creator.timeFormat,
          weekStart: booking.creator.weekStart,
          timeZone: booking.creator.timeZone,
          reason: "creator",
        });
      }
    }

    // 4. On a reservation whose maker's role triggers the broadcast, notify
    //    the broadcast audience (`notifications.orgBookingBroadcasts`) so
    //    someone can handle the pickup.
    if (
      settings.notifyAdminsOnNewBooking &&
      eventType === "RESERVATION" &&
      alertsOrgOnReservation
    ) {
      const admins = await getOrganizationNotificationAudience({
        organizationId,
        audience: "orgBookingBroadcasts",
      });

      for (const admin of admins) {
        if (admin.email && !recipients.has(admin.email)) {
          recipients.set(admin.email, {
            email: admin.email,
            firstName: admin.firstName ?? null,
            lastName: admin.lastName ?? null,
            userId: admin.id,
            dateFormat: admin.dateFormat,
            timeFormat: admin.timeFormat,
            weekStart: admin.weekStart,
            timeZone: admin.timeZone,
            reason: "admin",
          });
        }
      }
    }

    // 5. Add always-notify team members from org settings
    for (const tm of settings.alwaysNotifyTeamMembers) {
      if (tm.user?.email && !recipients.has(tm.user.email)) {
        recipients.set(tm.user.email, {
          email: tm.user.email,
          firstName: tm.user.firstName ?? null,
          lastName: tm.user.lastName ?? null,
          userId: tm.user.id,
          dateFormat: tm.user.dateFormat,
          timeFormat: tm.user.timeFormat,
          weekStart: tm.user.weekStart,
          timeZone: tm.user.timeZone,
          reason: "always_notify",
        });
      }
    }

    // 6. Add per-booking notification recipients
    if (booking.notificationRecipients) {
      for (const tm of booking.notificationRecipients) {
        if (tm.user?.email && !recipients.has(tm.user.email)) {
          recipients.set(tm.user.email, {
            email: tm.user.email,
            firstName: tm.user.firstName ?? null,
            lastName: tm.user.lastName ?? null,
            userId: tm.user.id,
            dateFormat: tm.user.dateFormat,
            timeFormat: tm.user.timeFormat,
            weekStart: tm.user.weekStart,
            timeZone: tm.user.timeZone,
            reason: "booking_recipient",
          });
        }
      }
    }

    // 7. Keep only current members of the workspace. Revoking access unlinks
    //    a user's team members but leaves them as a booking's custodian or
    //    creator, and those links must not keep notifying them.
    const memberships = await db.userOrganization.findMany({
      where: {
        organizationId,
        userId: { in: [...recipients.values()].map(({ userId }) => userId) },
      },
      select: { userId: true },
    });
    const memberIds = new Set(memberships.map(({ userId }) => userId));
    for (const [email, recipient] of recipients) {
      if (!memberIds.has(recipient.userId)) recipients.delete(email);
    }

    // 8. Exclude the editor from immediate (non-scheduled) notifications.
    //    Scheduled jobs (reminders, overdue) have no human editor, so
    //    skipping this step ensures all relevant parties are notified.
    //    Exception: the "creator" reason means the user explicitly opted in
    //    via the workspace setting — don't exclude them even if they're the
    //    editor, because the whole point is to stay informed about bookings
    //    they create for others.
    if (editorUserId && !isScheduledJob) {
      for (const [email, recipient] of recipients) {
        if (
          recipient.userId === editorUserId &&
          recipient.reason !== "creator" &&
          recipient.reason !== "custodian"
        ) {
          recipients.delete(email);
        }
      }
    }

    // 9. Return only entries with valid emails
    return Array.from(recipients.values()).filter(
      (r) => r.email && r.email.length > 0
    );
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message:
          "Failed to resolve booking notification recipients. Returning empty list to avoid blocking the booking flow.",
        additionalData: { organizationId, eventType },
        label: "Booking",
      })
    );
    return [];
  }
}

/**
 * Resolves recipients for the UI preview panel (e.g., the booking form
 * sidebar that shows "Who will be notified").
 *
 * Uses the `RESERVATION` event type because it produces the broadest
 * recipient set (includes admins), giving users the most complete preview.
 * No `editorUserId` is passed so nobody is excluded from the preview.
 *
 * @param booking - The booking (may be a draft with partial data)
 * @param organizationId - Used to look up org-level notification settings
 * @returns The full list of recipients that would be notified
 */
export async function resolveRecipientsForPreview({
  booking,
  organizationId,
}: {
  booking: BookingForEmail;
  organizationId: string;
}): Promise<NotificationRecipient[]> {
  return getBookingNotificationRecipients({
    booking,
    eventType: "RESERVATION",
    organizationId,
  });
}
