/* eslint-disable no-console */
import { BookingStatus } from "@prisma/client";
import type PgBoss from "pg-boss";
import { db } from "~/database/db.server";
import { bookingUpdatesTemplateString } from "~/emails/bookings-updates-template";
import { sendEmail } from "~/emails/mail.server";
import type { BookingForEmail } from "~/emails/types";
import { bookingEmailSubject } from "~/modules/push/messages";
import {
  BOOKING_APPROVAL_SWITCHES_SELECT,
  isBookingApprovalEnabled,
  isBookingPendingApproval,
} from "~/utils/bookings";
import { formatTimeUntil } from "~/utils/date-fns";
import { resolveFormatPrefs } from "~/utils/date-format";
import { isNotFoundError, ShelfError } from "~/utils/error";
import { isLastAttempt } from "~/utils/job-retry";
import { Logger } from "~/utils/logger";
import { wrapBookingStatusForNote } from "~/utils/markdoc-wrappers";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { resolveUserDisplayName } from "~/utils/user";
import {
  BOOKING_INCLUDE_FOR_EMAIL,
  BOOKING_SCHEDULER_EVENTS_ENUM,
} from "./constants";
import {
  checkoutReminderEmailContent,
  overdueBookingEmailContent,
  overdueReminderEmailContent,
  overdueReminderHeading,
  sendCheckinReminder,
} from "./email-helpers";
import { getBookingNotificationRecipients } from "./notification-recipients.server";
import { daysOverdue, nextOverdueReminderAt } from "./overdue-reminder";
import { sendBookingPushToCustodian } from "./push.server";
import {
  createStatusTransitionNote,
  scheduleExpiryArchiveJob,
  scheduleNextBookingJob,
} from "./service.server";
import type { SchedulerData } from "./types";
import { recordEvent } from "../activity-event/service.server";
import { createSystemBookingNote } from "../booking-note/service.server";

/**
 * Logs a failure that ends a booking job without a retry.
 *
 * @param cause - The error the job stopped on
 * @param data - The job's payload
 */
function logJobFailure(cause: unknown, data: SchedulerData) {
  Logger.error(
    new ShelfError({
      cause,
      message: "Something went wrong while executing scheduled work.",
      additionalData: { data, work: data.eventType },
      label: "Booking",
    })
  );
}

const checkoutReminder = async ({ data }: PgBoss.Job<SchedulerData>) => {
  const booking = await db.booking
    .findFirstOrThrow({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job keyed by bookingId from the queue payload (SchedulerData has no user org context); the booking record is the org scope and recipients are resolved from booking.organizationId
      where: { id: data.id },
      include: BOOKING_INCLUDE_FOR_EMAIL,
    })
    .catch((cause) => {
      throw new ShelfError({
        cause,
        message: "Booking not found",
        additionalData: { data, work: data.eventType },
        label: "Booking",
        shouldBeCaptured: !isNotFoundError(cause),
      });
    });

  // Only a reserved booking is waiting to be checked out. Cancelling or
  // checking out cancels this job on a best-effort basis, so a job that still
  // runs for any other status notifies nobody. A request still waiting for
  // approval cannot be checked out either, so it is not reminded to be.
  const approvalSwitches =
    booking.status === BookingStatus.RESERVED
      ? await db.bookingSettings.findUnique({
          where: { organizationId: booking.organizationId },
          select: BOOKING_APPROVAL_SWITCHES_SELECT,
        })
      : null;
  const isPendingApproval = isBookingPendingApproval({
    status: booking.status,
    approvedAt: booking.approvedAt,
    requireBookingApproval: isBookingApprovalEnabled(approvalSwitches),
  });
  if (
    booking.status === BookingStatus.RESERVED &&
    !isPendingApproval &&
    booking.from &&
    booking.to
  ) {
    // Resolve recipients with isScheduledJob: true so no editor is excluded
    // (scheduled jobs have no human actor to filter out)
    const recipients = await getBookingNotificationRecipients({
      booking,
      eventType: "CHECKOUT_REMINDER",
      organizationId: booking.organizationId,
      isScheduledJob: true,
    });

    if (recipients.length > 0) {
      const custodian =
        resolveUserDisplayName(booking.custodianUser) ||
        (booking.custodianTeamMember?.name as string);

      const subject = bookingEmailSubject("CHECKOUT_REMINDER", booking.name);

      for (const recipient of recipients) {
        // Pure resolve from the loaded recipient row; hints as null-field
        // fallback only. No per-recipient DB fetch (avoids an N+1).
        const recipientPrefs = resolveFormatPrefs(recipient, data.hints);

        const text = checkoutReminderEmailContent({
          bookingName: booking.name,
          assetsCount: booking._count.bookingAssets,
          custodian,
          from: booking.from,
          to: booking.to,
          bookingId: booking.id,
          prefs: recipientPrefs,
          customEmailFooter: booking.organization.customEmailFooter,
        });

        const html = await bookingUpdatesTemplateString({
          booking,
          heading: `Your booking is due for checkout ${formatTimeUntil(
            new Date(booking.from),
            new Date()
          )}.`,
          assetCount: booking._count.bookingAssets,
          prefs: recipientPrefs,
          recipientReason: recipient.reason,
          recipientEmail: recipient.email,
        });

        sendEmail({
          to: recipient.email,
          subject,
          text,
          html,
        });
      }

      sendBookingPushToCustodian({
        eventType: "CHECKOUT_REMINDER",
        booking,
        recipients,
        hints: data.hints,
        actorUserId: undefined,
      });
    }
  }
};

const checkinReminder = async ({ id, data }: PgBoss.Job<SchedulerData>) => {
  const booking = await db.booking
    .findFirstOrThrow({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job keyed by bookingId from the queue payload (SchedulerData has no user org context); the booking record is the org scope and recipients are resolved from booking.organizationId
      where: { id: data.id },
      include: BOOKING_INCLUDE_FOR_EMAIL,
    })
    .catch((cause) => {
      throw new ShelfError({
        cause,
        message: "Booking not found",
        additionalData: { data, work: data.eventType },
        label: "Booking",
        shouldBeCaptured: !isNotFoundError(cause),
      });
    });

  // Schedule the overdue handler before notifying: it is stored only while the
  // booking is still ongoing, ends where it was read, and holds this reminder
  // as its job. A reminder a check-in or extension replaced (its cancel is
  // best-effort) therefore stores nothing and sends nothing, and the newer
  // job stays the booking's only one. Only an ongoing booking gets one: an
  // OVERDUE or still RESERVED booking does not.
  let isCurrentJob = true;
  if (booking.to && booking.status === BookingStatus.ONGOING) {
    const when = new Date(booking.to);
    const stored = await scheduleNextBookingJob({
      data: {
        ...data,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
      },
      when,
      expected: {
        to: booking.to,
        activeSchedulerReference: id,
        status: BookingStatus.ONGOING,
      },
    });
    isCurrentJob = stored !== false;
  }

  // Only an ongoing booking is reminded: a reserved one has nothing out yet.
  if (
    isCurrentJob &&
    booking.from &&
    booking.to &&
    booking.status === BookingStatus.ONGOING
  ) {
    // The overdue job is stored by now, so a failed send is not retried
    await sendCheckinReminder(
      booking,
      booking._count.bookingAssets,
      data.hints,
      booking.organizationId
    ).catch((cause) => logJobFailure(cause, data));
  }
};

/**
 * What happened when queuing the next overdue reminder: `queued` (stored as
 * the booking's job), `dropped` (the booking changed since it was read, so
 * the new job was cancelled) or `failed` (the queue or database call threw).
 */
type OverdueReminderQueueResult = "queued" | "dropped" | "failed";

/**
 * Queues the next daily overdue reminder for a booking, at the next
 * `booking.to + N days` still in the future, and stores it as the booking's
 * `activeSchedulerReference`. The `expected` guard drops the new job when the
 * booking is no longer OVERDUE, or its end or tracked job changed, since it
 * was read (a check-in, cancel or extension; a new chain replacing the
 * reference).
 *
 * Never throws: a failure is logged and reported as `failed`, so the caller
 * still sends the notice it is about to send.
 *
 * @param booking - The overdue booking, with its live end and pending job id
 * @param data - The running job's payload, reused for the next job
 * @returns Whether the next reminder was queued, dropped or failed
 */
async function scheduleNextOverdueReminder(
  booking: { to: Date | null; activeSchedulerReference: string | null },
  data: SchedulerData
): Promise<OverdueReminderQueueResult> {
  if (!booking.to) return "dropped";
  try {
    const stored = await scheduleNextBookingJob({
      data: {
        ...data,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueReminder,
      },
      when: nextOverdueReminderAt(booking.to, new Date()),
      expected: {
        to: booking.to,
        activeSchedulerReference: booking.activeSchedulerReference,
        status: BookingStatus.OVERDUE,
      },
    });
    return stored === false ? "dropped" : "queued";
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to queue the next daily overdue reminder",
        additionalData: { data },
        label: "Booking",
      })
    );
    return "failed";
  }
}

/**
 * Moves an ONGOING booking past its end to OVERDUE, writes the transition
 * note, starts the daily reminder chain and sends the first overdue email
 * and push.
 *
 * While a retry is left, the status and the note are one transaction: a run
 * that finds the booking OVERDUE and still tracking this job continues after
 * them.
 */
const overdueHandler = async (job: PgBoss.JobWithMetadata<SchedulerData>) => {
  const { id, data, startedon, retrylimit } = job;
  const hasRetryLeft = retrylimit > 0 && !isLastAttempt(job);
  const moveToOverdue = async (
    client: Pick<typeof db, "booking" | "bookingNote">
  ) => {
    const overdueBooking = await client.booking.update({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job keyed by bookingId from the queue payload (SchedulerData has no user org context); transition is gated on current status and downstream notes/recipients use booking.organizationId
      where: {
        id: data.id,
        status: BookingStatus.ONGOING,
        // An extension may have moved the end. `startedon` comes from the
        // clock that released this job, so the two cannot disagree.
        to: { lte: startedon },
      },
      data: { status: BookingStatus.OVERDUE },
      include: BOOKING_INCLUDE_FOR_EMAIL,
    });

    // Create status transition note for automatic overdue transition
    const fromStatusBadge = wrapBookingStatusForNote(
      "ONGOING",
      overdueBooking.custodianUserId || undefined
    );
    const toStatusBadge = wrapBookingStatusForNote(
      "OVERDUE",
      overdueBooking.custodianUserId || undefined
    );

    await createSystemBookingNote(
      {
        bookingId: overdueBooking.id,
        organizationId: overdueBooking.organizationId,
        content: `Booking became overdue. Status changed from ${fromStatusBadge} to ${toStatusBadge}`,
      },
      client
    ).catch((cause) => {
      if (hasRetryLeft) throw cause;
      // The status is saved and no later run follows, so the reminders and
      // the notice go out without the note
      logJobFailure(cause, data);
    });

    return overdueBooking;
  };

  // The last attempt, or a job queued without retries, has no later run to
  // repeat a rolled back status, so it keeps the status even when the note
  // fails.
  const move = hasRetryLeft
    ? db.$transaction(moveToOverdue)
    : moveToOverdue(db);
  const booking = await move.catch(async (cause) => {
    // An earlier attempt may have moved the booking and then stopped
    const movedEarlier = isNotFoundError(cause)
      ? await db.booking.findFirst({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job keyed by bookingId from the queue payload (SchedulerData has no user org context); the booking record is the org scope and recipients are resolved from booking.organizationId
          where: {
            id: data.id,
            status: BookingStatus.OVERDUE,
            activeSchedulerReference: id,
          },
          include: BOOKING_INCLUDE_FOR_EMAIL,
        })
      : null;
    if (movedEarlier) return movedEarlier;

    throw new ShelfError({
      cause,
      message: "Booking update failed",
      additionalData: { data, work: data.eventType },
      label: "Booking",
    });
  });

  /** Check this just in case  */
  if (booking.status !== BookingStatus.OVERDUE) {
    Logger.warn(
      `ignoring overdueReminder for booking with id ${data.id}, as its not in overdue status`
    );
    return;
  }

  // Start the daily reminder chain. Dropped means that the booking changed or
  // that another attempt of this job started the chain and sends the notice.
  if ((await scheduleNextOverdueReminder(booking, data)) === "dropped") return;

  // Not retried: a retry could repeat the emails already out
  await sendOverdueNotice(booking, data).catch((cause) =>
    logJobFailure(cause, data)
  );
};

/**
 * Sends the first overdue email and push.
 *
 * @param booking - The booking that became overdue
 * @param data - The running job's payload, for the format hints
 */
async function sendOverdueNotice(
  booking: BookingForEmail,
  data: SchedulerData
) {
  // Resolve recipients with isScheduledJob: true so no editor is excluded
  // (the overdue transition is automatic, not triggered by a user)
  const recipients = await getBookingNotificationRecipients({
    booking,
    eventType: "OVERDUE",
    organizationId: booking.organizationId,
    isScheduledJob: true,
  });

  if (recipients.length > 0) {
    const custodian =
      resolveUserDisplayName(booking.custodianUser) ||
      (booking.custodianTeamMember?.name as string);

    const subject = bookingEmailSubject("OVERDUE", booking.name);

    for (const recipient of recipients) {
      // Pure resolve from the loaded recipient row; hints as null-field
      // fallback only. No per-recipient DB fetch (avoids an N+1).
      const recipientPrefs = resolveFormatPrefs(recipient, data.hints);

      const text = overdueBookingEmailContent({
        bookingName: booking.name,
        assetsCount: booking._count.bookingAssets,
        custodian,
        from: booking.from as Date,
        to: booking.to as Date,
        bookingId: booking.id,
        prefs: recipientPrefs,
        customEmailFooter: booking.organization.customEmailFooter,
      });

      const html = await bookingUpdatesTemplateString({
        booking,
        heading: `You have passed the deadline for checking in your booking "${booking.name}".`,
        assetCount: booking._count.bookingAssets,
        prefs: recipientPrefs,
        recipientReason: recipient.reason,
        recipientEmail: recipient.email,
      });

      sendEmail({
        to: recipient.email,
        subject,
        text,
        html,
      });
    }

    sendBookingPushToCustodian({
      eventType: "OVERDUE",
      booking,
      recipients,
      hints: data.hints,
      actorUserId: undefined,
    });
  }
}

/**
 * The daily reminder while a booking stays OVERDUE. Each run queues the next
 * one before notifying. A booking that is no longer OVERDUE (checked in,
 * cancelled, extended, archived) gets nothing and ends the chain, and so does
 * a job the booking no longer tracks or a booking that changed while the next
 * job was queued. When the queue call fails, today's reminder still goes out
 * and the failure is logged. No booking note is written: the one-time "became
 * overdue" note already marks the event.
 */
const overdueReminder = async ({ id, data }: PgBoss.Job<SchedulerData>) => {
  const booking = await db.booking
    .findFirstOrThrow({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job keyed by bookingId from the queue payload (SchedulerData has no user org context); the booking record is the org scope and recipients are resolved from booking.organizationId
      where: { id: data.id },
      include: BOOKING_INCLUDE_FOR_EMAIL,
    })
    .catch((cause) => {
      throw new ShelfError({
        cause,
        message: "Booking not found",
        additionalData: { data, work: data.eventType },
        label: "Booking",
        shouldBeCaptured: !isNotFoundError(cause),
      });
    });

  if (booking.status !== BookingStatus.OVERDUE || !booking.to) {
    Logger.info(
      `Overdue reminder: booking ${data.id} is no longer overdue (status: ${booking.status}), ending the reminders`
    );
    return;
  }

  // A job the booking no longer tracks was superseded (its cancel failed and
  // a newer chain took over), and running it would send a second reminder
  // every day. A null reference is permissive: the state is unknown, so fire.
  if (
    booking.activeSchedulerReference &&
    id &&
    booking.activeSchedulerReference !== id
  ) {
    Logger.warn(
      `Overdue reminder: skipping job ${id} for booking ${data.id}, superseded by ${booking.activeSchedulerReference}`
    );
    return;
  }

  // A dropped job means the booking changed after it was read (checked in or
  // extended), so today's reminder would be stale. A failed queue call still
  // sends today's reminder: it is logged, and it is the last one.
  if ((await scheduleNextOverdueReminder(booking, data)) === "dropped") {
    Logger.info(
      `Overdue reminder: booking ${data.id} changed while queuing the next reminder, sending nothing`
    );
    return;
  }

  const recipients = await getBookingNotificationRecipients({
    booking,
    eventType: "OVERDUE_REMINDER",
    organizationId: booking.organizationId,
    isScheduledJob: true,
  });
  if (recipients.length === 0) return;

  const custodian =
    resolveUserDisplayName(booking.custodianUser) ||
    (booking.custodianTeamMember?.name as string);
  const subject = bookingEmailSubject("OVERDUE_REMINDER", booking.name);
  const days = daysOverdue(booking.to, new Date());

  for (const recipient of recipients) {
    const recipientPrefs = resolveFormatPrefs(recipient, data.hints);

    const text = overdueReminderEmailContent({
      bookingName: booking.name,
      assetsCount: booking._count.bookingAssets,
      custodian,
      from: booking.from as Date,
      to: booking.to,
      bookingId: booking.id,
      prefs: recipientPrefs,
      customEmailFooter: booking.organization.customEmailFooter,
      daysOverdue: days,
    });

    const html = await bookingUpdatesTemplateString({
      booking,
      heading: overdueReminderHeading(booking.name, days),
      assetCount: booking._count.bookingAssets,
      prefs: recipientPrefs,
      recipientReason: recipient.reason,
      recipientEmail: recipient.email,
    });

    sendEmail({ to: recipient.email, subject, text, html });
  }

  sendBookingPushToCustodian({
    eventType: "OVERDUE_REMINDER",
    booking,
    recipients,
    hints: data.hints,
    actorUserId: undefined,
  });
};

const autoArchiveHandler = async ({ data }: PgBoss.Job<SchedulerData>) => {
  try {
    // Fetch the booking to check if it's still in COMPLETE status
    const booking = await db.booking.findUnique({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job keyed by bookingId from the queue payload (SchedulerData has no user org context); org is derived from the fetched booking and used to gate the subsequent archive
      where: { id: data.id },
      select: {
        id: true,
        status: true,
        custodianUserId: true,
        organizationId: true,
      },
    });

    if (!booking) {
      Logger.warn(
        `Auto-archive: Booking ${data.id} not found, skipping archive`
      );
      return;
    }

    // Only archive if the booking is still COMPLETE
    // (user might have manually archived it or reopened it)
    if (booking.status !== BookingStatus.COMPLETE) {
      Logger.info(
        `Auto-archive: Booking ${data.id} is no longer COMPLETE (status: ${booking.status}), skipping archive`
      );
      return;
    }

    // Check if auto-archive is still enabled for this organization
    const bookingSettings = await db.bookingSettings.findUnique({
      where: { organizationId: booking.organizationId },
      select: { autoArchiveBookings: true },
    });

    if (!bookingSettings?.autoArchiveBookings) {
      Logger.info(
        `Auto-archive: Auto-archive is disabled for organization ${booking.organizationId}, skipping booking ${data.id}`
      );
      return;
    }

    // Archive the booking atomically — include status in where clause
    // to prevent race with concurrent manual archive (TOCTOU)
    const now = new Date();
    const updatedBooking = await db.booking
      .update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job; booking.id was just fetched above in this same job and the org's autoArchive setting was checked before this guarded status transition (no user org context exists in SchedulerData)
        where: { id: booking.id, status: BookingStatus.COMPLETE },
        data: {
          status: BookingStatus.ARCHIVED,
          autoArchivedAt: now,
        },
      })
      .catch(() => null);

    if (!updatedBooking) {
      Logger.info(
        `Auto-archive: Booking ${data.id} was modified concurrently, skipping archive`
      );
      return;
    }

    // Create system note for the status transition
    await createStatusTransitionNote({
      bookingId: booking.id,
      organizationId: booking.organizationId,
      fromStatus: BookingStatus.COMPLETE,
      toStatus: BookingStatus.ARCHIVED,
      custodianUserId: booking.custodianUserId || undefined,
    });

    Logger.info(`Auto-archived booking ${booking.id}`);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to auto-archive booking",
        additionalData: { bookingId: data.id },
        label: "Booking",
      })
    );
  }
};

/**
 * Auto-archives a RESERVED booking whose end date has passed without it ever
 * being checked out — for teams that use bookings as a reservation calendar and
 * don't check out/in.
 *
 * Scheduled at `to + autoArchiveDays` when a booking is reserved (and for
 * existing reservations when the org enables the setting). The job is
 * deliberately fire-and-forget: it is NOT cancelled on checkout/cancel/extend/
 * delete. Instead it RE-VALIDATES at fire time — still RESERVED, setting still
 * on, and the end-date-plus-grace has actually elapsed against the booking's
 * CURRENT `to` — and no-ops otherwise. So it can never archive a booking that
 * was acted on. If the booking's `to` was pushed out (or the org raised the
 * grace days) the not-yet-due branch re-queues a fresh job for the new time —
 * enqueued WITHOUT the singletonKey, so it isn't suppressed by this
 * still-`active` job that already holds that key.
 *
 * @see {@link autoArchiveHandler} — the completed-booking counterpart.
 */
const autoArchiveExpiredHandler = async ({
  data,
}: PgBoss.Job<SchedulerData>) => {
  try {
    const booking = await db.booking.findUnique({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job keyed by bookingId from the queue payload (SchedulerData has no user org context); org is derived from the fetched booking and used to gate the subsequent archive
      where: { id: data.id },
      select: {
        id: true,
        status: true,
        to: true,
        custodianUserId: true,
        organizationId: true,
      },
    });

    if (!booking) {
      Logger.warn(
        `Auto-archive-expired: Booking ${data.id} not found, skipping`
      );
      return;
    }

    // Only ever archive bookings that are STILL reserved — i.e. never checked
    // out. If it was checked out, cancelled, completed, etc., leave it alone.
    if (booking.status !== BookingStatus.RESERVED) {
      Logger.info(
        `Auto-archive-expired: Booking ${data.id} is no longer RESERVED (status: ${booking.status}), skipping`
      );
      return;
    }

    const bookingSettings = await db.bookingSettings.findUnique({
      where: { organizationId: booking.organizationId },
      select: { autoArchiveExpiredReservations: true, autoArchiveDays: true },
    });

    if (!bookingSettings?.autoArchiveExpiredReservations) {
      Logger.info(
        `Auto-archive-expired: setting disabled for organization ${booking.organizationId}, skipping booking ${data.id}`
      );
      return;
    }

    // Re-validate the delay against the booking's CURRENT end date. If it was
    // pushed out after this job was scheduled, the grace window hasn't elapsed
    // yet — we re-queue for the new time below instead of archiving early.
    const archiveAfter = new Date(booking.to);
    archiveAfter.setDate(
      archiveAfter.getDate() + bookingSettings.autoArchiveDays
    );
    const now = new Date();
    if (archiveAfter > now) {
      // Not due yet: the booking was extended, or the org raised the grace
      // days, after this job was queued. Re-queue for the correct time instead
      // of dropping it — otherwise the booking would never be auto-archived.
      Logger.info(
        `Auto-archive-expired: Booking ${
          data.id
        } not due yet, rescheduling for ${archiveAfter.toISOString()}`
      );
      await scheduleExpiryArchiveJob({
        bookingId: booking.id,
        to: booking.to,
        autoArchiveDays: bookingSettings.autoArchiveDays,
        hints: data.hints,
        // dedupe:false — this reschedule runs while THIS job is still `active`
        // and thus already holds the per-booking singletonKey. A keyed re-queue
        // would collide with pg-boss's unique-incomplete-job index and be
        // silently dropped, leaving the booking never auto-archived. An unkeyed
        // enqueue can't be suppressed; the handler is idempotent, so this costs
        // at most one extra no-op fire.
        dedupe: false,
      });
      return;
    }

    // Archive atomically, guarded on RESERVED to avoid a TOCTOU race with a
    // concurrent checkout / manual archive.
    const updatedBooking = await db.booking
      .update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: background pg-boss scheduler job; booking.id was just fetched above and the org's setting was checked before this guarded status transition (no user org context exists in SchedulerData)
        where: { id: booking.id, status: BookingStatus.RESERVED },
        data: {
          status: BookingStatus.ARCHIVED,
          archivedWithoutCheckin: true,
          autoArchivedAt: now,
        },
      })
      .catch(() => null);

    if (!updatedBooking) {
      Logger.info(
        `Auto-archive-expired: Booking ${data.id} was modified concurrently, skipping`
      );
      return;
    }

    await createStatusTransitionNote({
      bookingId: booking.id,
      organizationId: booking.organizationId,
      fromStatus: BookingStatus.RESERVED,
      toStatus: BookingStatus.ARCHIVED,
      custodianUserId: booking.custodianUserId || undefined,
    });

    /**
     * Semantic BOOKING_ARCHIVED event — parity with the manual `archiveBooking`
     * and `bulkArchiveBookings` paths, so reports that count BOOKING_ARCHIVED
     * also see auto-archived expired reservations. This is a system action with
     * no human actor, so `actorUserId` is null. Best-effort: the archive already
     * committed above, so an event-write failure must not surface as a handler
     * error (which would trigger a pg-boss retry of an already-archived booking).
     */
    try {
      await recordEvent({
        organizationId: booking.organizationId,
        actorUserId: null,
        action: "BOOKING_ARCHIVED",
        entityType: "BOOKING",
        entityId: booking.id,
        bookingId: booking.id,
      });
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message:
            "Failed to record BOOKING_ARCHIVED event for an auto-archived expired reservation",
          additionalData: { bookingId: booking.id },
          label: "Booking",
        })
      );
    }

    Logger.info(`Auto-archived expired reservation ${booking.id}`);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to auto-archive expired reservation",
        additionalData: { bookingId: data.id },
        label: "Booking",
      })
    );
  }
};

const event2HandlerMap: Record<
  BOOKING_SCHEDULER_EVENTS_ENUM,
  (job: PgBoss.JobWithMetadata<SchedulerData>) => Promise<void>
> = {
  [BOOKING_SCHEDULER_EVENTS_ENUM.checkoutReminder]: checkoutReminder,
  [BOOKING_SCHEDULER_EVENTS_ENUM.checkinReminder]: checkinReminder,
  [BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler]: overdueHandler,
  [BOOKING_SCHEDULER_EVENTS_ENUM.overdueReminder]: overdueReminder,
  [BOOKING_SCHEDULER_EVENTS_ENUM.autoArchiveHandler]: autoArchiveHandler,
  [BOOKING_SCHEDULER_EVENTS_ENUM.autoArchiveExpiredHandler]:
    autoArchiveExpiredHandler,
};

/**
 * Registers the worker that runs every booking job. A failure is rethrown, so
 * that pg-boss retries it, only for a job queued with retries whose booking
 * still exists in the state the job acts on. Any other failure is logged and
 * the job completes.
 */
export const registerBookingWorkers = async () => {
  /** Check-out reminder */
  await scheduler.work<SchedulerData>(
    QueueNames.bookingQueue,
    // Exposes job.retrycount and job.retrylimit
    { includeMetadata: true },
    async (job) => {
      const handler = event2HandlerMap[job.data.eventType];
      if (typeof handler != "function") {
        Logger.error(
          new ShelfError({
            cause: null,
            message: "Wrong event type received for the scheduled worker",
            additionalData: { id: job.id, data: job.data },
            label: "Booking",
          })
        );
        return;
      }
      try {
        await handler(job);
      } catch (cause) {
        // A booking that is gone, or not in the state the job acts on, is not
        // a passing failure
        const canRetry =
          job.retrylimit > 0 &&
          !(cause instanceof ShelfError && isNotFoundError(cause.cause));

        if (!canRetry || isLastAttempt(job)) logJobFailure(cause, job.data);
        // pg-boss retries a job only when its handler throws
        if (canRetry) throw cause;
      }
    }
  );
};
