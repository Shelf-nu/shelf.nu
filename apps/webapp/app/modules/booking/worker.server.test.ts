import { BookingStatus } from "@prisma/client";
import { db } from "~/database/db.server";
import { bookingUpdatesTemplateString } from "~/emails/bookings-updates-template";
import { sendEmail } from "~/emails/mail.server";
import { sendPush } from "~/modules/push/service.server";
import { Logger } from "~/utils/logger";
import { scheduler } from "~/utils/scheduler.server";
import { BOOKING_SCHEDULER_EVENTS_ENUM } from "./constants";
import {
  overdueReminderEmailContent,
  overdueReminderHeading,
  sendCheckinReminder,
} from "./email-helpers";
import { getBookingNotificationRecipients } from "./notification-recipients.server";
import type * as RecipientsModule from "./notification-recipients.server";
import {
  createStatusTransitionNote,
  scheduleExpiryArchiveJob,
  scheduleNextBookingJob,
} from "./service.server";
import type { SchedulerData } from "./types";
import { registerBookingWorkers } from "./worker.server";
import { recordEvent } from "../activity-event/service.server";
import { createSystemBookingNote } from "../booking-note/service.server";

// @vitest-environment node

// why: a transaction client of its own, so a test can tell a write inside the
// transaction from one on the global client
const tx = vitest.hoisted(() => ({ booking: { update: vitest.fn() } }));

// why: testing worker handlers without executing actual database operations
vitest.mock("~/database/db.server", () => ({
  db: {
    $transaction: vitest.fn((run: (client: typeof tx) => unknown) => run(tx)),
    booking: {
      findFirst: vitest.fn().mockResolvedValue(null),
      findFirstOrThrow: vitest.fn(),
      findUnique: vitest.fn().mockResolvedValue(null),
      update: vitest.fn().mockResolvedValue({}),
    },
    bookingSettings: {
      findUnique: vitest.fn().mockResolvedValue(null),
      upsert: vitest.fn(),
    },
    // Every recipient the resolver asks about is a member of the workspace
    userOrganization: {
      findMany: vitest.fn(
        ({ where }: { where: { userId: { in: string[] } } }) =>
          Promise.resolve(where.userId.in.map((userId) => ({ userId })))
      ),
    },
  },
}));

// why: preventing actual job scheduling during tests
vitest.mock("~/utils/scheduler.server", () => ({
  scheduler: {
    work: vitest.fn(),
    cancel: vitest.fn(),
    sendAfter: vitest.fn(),
  },
  QueueNames: {
    bookingQueue: "booking-queue",
  },
}));

// why: avoiding actual status transition note creation during worker tests
vitest.mock("./service.server", () => ({
  createStatusTransitionNote: vitest.fn().mockResolvedValue(undefined),
  scheduleNextBookingJob: vitest.fn().mockResolvedValue(undefined),
  scheduleExpiryArchiveJob: vitest.fn().mockResolvedValue(undefined),
}));

// why: avoiding actual booking note creation during worker tests
vitest.mock("../booking-note/service.server", () => ({
  createSystemBookingNote: vitest.fn().mockResolvedValue({}),
}));

// why: asserting the BOOKING_ARCHIVED activity event without touching the DB
vitest.mock("../activity-event/service.server", () => ({
  recordEvent: vitest.fn().mockResolvedValue(undefined),
}));

// why: preventing actual email template rendering during tests
vitest.mock("~/emails/bookings-updates-template", () => ({
  bookingUpdatesTemplateString: vitest.fn().mockResolvedValue("<html></html>"),
}));

// why: preventing actual email sending during tests
vitest.mock("~/emails/mail.server", () => ({
  sendEmail: vitest.fn(),
}));

// why: sendPush queues a pg-boss job; the queue and delivery are the push
// module's concern and have their own tests
vitest.mock("~/modules/push/service.server", () => ({
  sendPush: vitest.fn().mockResolvedValue(undefined),
}));

// why: the reminder and overdue pushes below resolve their recipients for
// real; the end-date-change chain tests replace the resolver with an empty
// list to stay on the status transition and the note
vitest.mock("./notification-recipients.server", async (importOriginal) => {
  const actual = await importOriginal<typeof RecipientsModule>();
  return {
    ...actual,
    getBookingNotificationRecipients: vitest.fn(
      actual.getBookingNotificationRecipients
    ),
  };
});

// why: preventing actual email content generation during tests
vitest.mock("./email-helpers", () => ({
  checkoutReminderEmailContent: vitest.fn().mockReturnValue(""),
  overdueBookingEmailContent: vitest.fn().mockReturnValue(""),
  overdueReminderEmailContent: vitest.fn().mockReturnValue(""),
  overdueReminderHeading: vitest.fn().mockReturnValue(""),
  sendCheckinReminder: vitest.fn().mockResolvedValue(undefined),
}));

// why: preventing actual markdoc wrapper execution during tests
vitest.mock("~/utils/markdoc-wrappers", () => ({
  wrapBookingStatusForNote: vitest.fn().mockReturnValue("[STATUS]"),
}));

// why: preventing actual date utility execution during tests
vitest.mock("~/utils/date-fns", () => ({
  formatTimeUntil: vitest.fn().mockReturnValue("in 1 hour"),
}));

// why: spying on Logger to verify logging behavior without side effects
vitest.mock("~/utils/logger", () => ({
  Logger: {
    warn: vitest.fn(),
    info: vitest.fn(),
    error: vitest.fn(),
  },
}));

// why: preventing ShelfError from interfering with test assertions
vitest.mock("~/utils/error", () => ({
  ShelfError: class ShelfError extends Error {
    constructor(opts: {
      cause: unknown;
      message: string;
      [key: string]: unknown;
    }) {
      super(opts.message, { cause: opts.cause });
    }
  },
  isNotFoundError: (cause: { code?: string } | null) => cause?.code === "P2025",
}));

/**
 * Helper to register workers and extract the queue's job handler.
 * Since handlers are internal (not exported), we invoke them via
 * the callback registered with scheduler.work.
 */
async function getWorkerHandler(): Promise<
  (job: {
    id?: string;
    data: SchedulerData;
    startedon?: Date;
    retrycount?: number;
    retrylimit?: number;
  }) => Promise<void>
> {
  await registerBookingWorkers();
  // scheduler.work is called with (queueName, options, callback)
  const workMock = scheduler.work as ReturnType<typeof vitest.fn>;
  const callback = workMock.mock.calls[0][2];
  return callback;
}

describe("autoArchiveHandler", () => {
  let workerHandler: (job: {
    id?: string;
    data: SchedulerData;
  }) => Promise<void>;

  beforeAll(async () => {
    workerHandler = await getWorkerHandler();
  });

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  const mockJob = {
    data: {
      id: "booking-1",
      hints: { timeZone: "UTC", locale: "en-US" },
      eventType: BOOKING_SCHEDULER_EVENTS_ENUM.autoArchiveHandler,
    },
  };

  it("should archive a COMPLETE booking", async () => {
    const mockBooking = {
      id: "booking-1",
      status: BookingStatus.COMPLETE,
      custodianUserId: "user-1",
      organizationId: "org-1",
    };

    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveBookings: true,
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.ARCHIVED,
    });

    await workerHandler(mockJob);

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", status: BookingStatus.COMPLETE },
        data: expect.objectContaining({
          status: BookingStatus.ARCHIVED,
          autoArchivedAt: expect.any(Date),
        }),
      })
    );
    expect(createStatusTransitionNote).toHaveBeenCalledWith({
      bookingId: "booking-1",
      organizationId: "org-1",
      fromStatus: BookingStatus.COMPLETE,
      toStatus: BookingStatus.ARCHIVED,
      custodianUserId: "user-1",
    });
    expect(Logger.info).toHaveBeenCalledWith("Auto-archived booking booking-1");
  });

  it("should skip when booking not found", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue(null);

    await workerHandler(mockJob);

    expect(Logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("not found")
    );
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("should skip when booking is no longer COMPLETE", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.ARCHIVED,
      custodianUserId: "user-1",
      organizationId: "org-1",
    });

    await workerHandler(mockJob);

    expect(Logger.info).toHaveBeenCalledWith(
      expect.stringContaining("no longer COMPLETE")
    );
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("should skip when auto-archive is disabled for org", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.COMPLETE,
      custodianUserId: "user-1",
      organizationId: "org-1",
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveBookings: false,
    });

    await workerHandler(mockJob);

    expect(Logger.info).toHaveBeenCalledWith(
      expect.stringContaining("disabled for organization")
    );
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("should skip on concurrent modification", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.COMPLETE,
      custodianUserId: "user-1",
      organizationId: "org-1",
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveBookings: true,
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockRejectedValue(new Error("concurrent modification"));

    await workerHandler(mockJob);

    expect(Logger.info).toHaveBeenCalledWith(
      expect.stringContaining("modified concurrently")
    );
  });

  it("should handle errors gracefully", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockRejectedValue(new Error("DB connection error"));

    await workerHandler(mockJob);

    expect(Logger.error).toHaveBeenCalled();
  });
});

describe("autoArchiveExpiredHandler", () => {
  let workerHandler: (job: {
    id?: string;
    data: SchedulerData;
  }) => Promise<void>;

  beforeAll(async () => {
    workerHandler = await getWorkerHandler();
  });

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  const mockJob = {
    data: {
      id: "booking-1",
      hints: { timeZone: "UTC", locale: "en-US" },
      eventType: BOOKING_SCHEDULER_EVENTS_ENUM.autoArchiveExpiredHandler,
    },
  };

  const pastReservedBooking = {
    id: "booking-1",
    status: BookingStatus.RESERVED,
    to: new Date("2020-01-01T00:00:00Z"),
    custodianUserId: "user-1",
    organizationId: "org-1",
  };

  it("archives a past-due RESERVED booking and flags it as never-checked-in", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue(pastReservedBooking);
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveExpiredReservations: true,
      autoArchiveDays: 2,
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...pastReservedBooking,
      status: BookingStatus.ARCHIVED,
    });

    await workerHandler(mockJob);

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", status: BookingStatus.RESERVED },
        data: expect.objectContaining({
          status: BookingStatus.ARCHIVED,
          archivedWithoutCheckin: true,
          autoArchivedAt: expect.any(Date),
        }),
      })
    );
    expect(createStatusTransitionNote).toHaveBeenCalledWith({
      bookingId: "booking-1",
      organizationId: "org-1",
      fromStatus: BookingStatus.RESERVED,
      toStatus: BookingStatus.ARCHIVED,
      custodianUserId: "user-1",
    });
    expect(Logger.info).toHaveBeenCalledWith(
      "Auto-archived expired reservation booking-1"
    );
    // Parity with the manual archiveBooking path: a semantic BOOKING_ARCHIVED
    // event is emitted so reports counting it also see auto-archived
    // reservations. System action → no human actor.
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_ARCHIVED",
        entityType: "BOOKING",
        entityId: "booking-1",
        bookingId: "booking-1",
        organizationId: "org-1",
        actorUserId: null,
      })
    );
  });

  it("skips a booking that is no longer RESERVED (e.g. checked out)", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      ...pastReservedBooking,
      status: BookingStatus.ONGOING,
    });

    await workerHandler(mockJob);

    expect(db.bookingSettings.findUnique).not.toHaveBeenCalled();
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("skips when the setting is disabled for the organization", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue(pastReservedBooking);
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveExpiredReservations: false,
      autoArchiveDays: 2,
    });

    await workerHandler(mockJob);

    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("reschedules (does not archive) when the end date + grace has not elapsed", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      ...pastReservedBooking,
      to: new Date("2999-01-01T00:00:00Z"),
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveExpiredReservations: true,
      autoArchiveDays: 2,
    });

    await workerHandler(mockJob);

    expect(db.booking.update).not.toHaveBeenCalled();
    // dedupe:false is load-bearing — the reschedule runs while this job is still
    // `active` and holds the per-booking singletonKey, so a keyed re-queue would
    // be dropped by pg-boss and the booking would never be auto-archived.
    expect(scheduleExpiryArchiveJob).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "booking-1", dedupe: false })
    );
  });
});

describe("checkout reminder and overdue pushes", () => {
  let workerHandler: (job: {
    id?: string;
    data: SchedulerData;
  }) => Promise<void>;

  const noPrefs = {
    dateFormat: null,
    timeFormat: null,
    weekStart: null,
    timeZone: null,
  };

  /** An 18-asset booking; its custodian reads dates as DD/MM/YYYY, 24h, in Berlin. */
  const booking = {
    id: "booking-1",
    name: "Field kit",
    organizationId: "org-1",
    from: new Date("2026-10-01T08:00:00Z"),
    to: new Date("2026-10-03T17:00:00Z"),
    custodianUserId: "custodian-1",
    custodianUser: {
      id: "custodian-1",
      email: "custodian@example.com",
      firstName: "Casey",
      lastName: "Custodian",
      displayName: null,
      dateFormat: "DD_MM_YYYY",
      timeFormat: "H24",
      weekStart: "MONDAY",
      timeZone: "Europe/Berlin",
    },
    custodianTeamMember: null,
    creator: {
      id: "creator-1",
      email: "creator@example.com",
      firstName: "Cora",
      lastName: "Creator",
      displayName: null,
      ...noPrefs,
    },
    notificationRecipients: [],
    organization: {
      name: "Test Org",
      customEmailFooter: null,
      owner: { email: "owner@example.com" },
    },
    _count: { bookingAssets: 18 },
  };

  const hints = { timeZone: "UTC", locale: "en-US" };

  beforeAll(async () => {
    workerHandler = await getWorkerHandler();
  });

  beforeEach(() => {
    vitest.clearAllMocks();
    // The workspace emails the creator and an always-notify member as well
    //@ts-expect-error missing vitest type
    db.bookingSettings.upsert.mockResolvedValue({
      notifyBookingCreator: true,
      notifyAdminsOnNewBooking: true,
      alwaysNotifyTeamMembers: [
        {
          user: {
            id: "watcher-1",
            email: "watcher@example.com",
            firstName: "Wes",
            lastName: "Watcher",
            displayName: null,
            ...noPrefs,
          },
        },
      ],
    });
  });

  it.each([
    BookingStatus.CANCELLED,
    BookingStatus.ONGOING,
    BookingStatus.ARCHIVED,
  ])("sends no checkout reminder for a %s booking", async (status) => {
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue({ ...booking, status });

    await workerHandler({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkoutReminder,
      },
    });

    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("sends no checkout reminder for a request still waiting for approval", async () => {
    // why: the server refuses to check out a pending request, so a reminder
    // to do it would ask for something that cannot happen.
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue({
      ...booking,
      status: BookingStatus.RESERVED,
      approvedAt: null,
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValueOnce({
      requireApprovalForBase: true,
      requireApprovalForSelfService: false,
    });

    await workerHandler({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkoutReminder,
      },
    });

    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("pushes the checkout reminder once, to the custodian alone", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue({
      ...booking,
      status: BookingStatus.RESERVED,
    });

    await workerHandler({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkoutReminder,
      },
    });

    expect(vitest.mocked(sendEmail).mock.calls.map(([p]) => p.to)).toEqual([
      "custodian@example.com",
      "creator@example.com",
      "watcher@example.com",
    ]);
    expect(vitest.mocked(sendEmail).mock.calls[0][0].subject).toBe(
      "🔔 Checkout reminder (Field kit) - shelf.nu"
    );
    expect(vitest.mocked(sendPush).mock.calls).toEqual([
      [
        {
          userIds: ["custodian-1"],
          organizationId: "org-1",
          category: "bookings",
          title: "🔔 Checkout reminder (Field kit)",
          body: "Checkout on 01/10/2026, 10:00",
          url: "/bookings/booking-1?orgId=org-1",
        },
      ],
    ]);
  });

  it("pushes the overdue notice once, to the custodian alone", async () => {
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.OVERDUE,
    });

    await workerHandler({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
      },
    });

    expect(sendEmail).toHaveBeenCalledTimes(3);
    expect(vitest.mocked(sendEmail).mock.calls[0][0].subject).toBe(
      "⚠️ Overdue booking (Field kit) - shelf.nu"
    );
    expect(vitest.mocked(sendPush).mock.calls).toEqual([
      [
        {
          userIds: ["custodian-1"],
          organizationId: "org-1",
          category: "bookings",
          title: "⚠️ Overdue booking (Field kit)",
          body: "Checkin was due on 03/10/2026, 19:00",
          url: "/bookings/booking-1?orgId=org-1",
        },
      ],
    ]);
  });
  it("starts the daily reminders one day after the end", async () => {
    // The overdue job runs at the booking's end
    vitest.useFakeTimers({ toFake: ["Date"] });
    vitest.setSystemTime(new Date("2026-10-03T17:00:02Z"));
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.OVERDUE,
      activeSchedulerReference: "job-overdue",
    });

    await workerHandler({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
      },
    });

    expect(scheduleNextBookingJob).toHaveBeenCalledWith({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueReminder,
      },
      when: new Date("2026-10-04T17:00:00Z"),
      expected: {
        to: booking.to,
        activeSchedulerReference: "job-overdue",
        status: BookingStatus.OVERDUE,
      },
    });
    vitest.useRealTimers();
  });

  it("still sends the first overdue email when starting the reminders fails", async () => {
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.OVERDUE,
      activeSchedulerReference: "job-overdue",
    });
    vitest
      .mocked(scheduleNextBookingJob)
      .mockRejectedValueOnce(new Error("queue down"));

    await workerHandler({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
      },
    });

    expect(sendEmail).toHaveBeenCalledTimes(3);
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });

  /**
   * The daily reminder: fires two days and a minute after the booking's end,
   * while the booking is still out.
   */
  describe("daily overdue reminder", () => {
    const reminderJob = {
      id: "job-1",
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueReminder,
      },
    };

    beforeEach(() => {
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(new Date("2026-10-05T17:01:00Z"));
    });

    afterEach(() => {
      vitest.useRealTimers();
    });

    function overdueBooking(overrides: Record<string, unknown> = {}) {
      return {
        ...booking,
        status: BookingStatus.OVERDUE,
        activeSchedulerReference: "job-1",
        ...overrides,
      };
    }

    it("emails every recipient and pushes the custodian while the booking is overdue", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(overdueBooking());

      await workerHandler(reminderJob);

      expect(sendEmail).toHaveBeenCalledTimes(3);
      expect(vitest.mocked(sendEmail).mock.calls[0][0].subject).toBe(
        "⚠️ Still overdue (Field kit) - shelf.nu"
      );
      expect(vitest.mocked(sendPush).mock.calls).toEqual([
        [
          expect.objectContaining({
            userIds: ["custodian-1"],
            title: "⚠️ Still overdue (Field kit)",
            url: "/bookings/booking-1?orgId=org-1",
          }),
        ],
      ]);
      expect(createSystemBookingNote).not.toHaveBeenCalled();
      expect(overdueReminderEmailContent).toHaveBeenCalledWith(
        expect.objectContaining({ bookingName: "Field kit", daysOverdue: 2 })
      );
      expect(overdueReminderHeading).toHaveBeenCalledWith("Field kit", 2);
    });

    it("queues the next reminder at the end's time of day, before notifying anyone", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(overdueBooking());

      await workerHandler(reminderJob);

      expect(scheduleNextBookingJob).toHaveBeenCalledWith({
        data: reminderJob.data,
        when: new Date("2026-10-06T17:00:00Z"),
        expected: {
          to: booking.to,
          activeSchedulerReference: "job-1",
          status: BookingStatus.OVERDUE,
        },
      });
      expect(
        vitest.mocked(scheduleNextBookingJob).mock.invocationCallOrder[0]
      ).toBeLessThan(vitest.mocked(sendEmail).mock.invocationCallOrder[0]);
    });

    it.each([
      BookingStatus.COMPLETE,
      BookingStatus.ONGOING,
      BookingStatus.CANCELLED,
      BookingStatus.ARCHIVED,
    ])("stops the chain once the booking is %s", async (status) => {
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(overdueBooking({ status }));

      await workerHandler(reminderJob);

      expect(sendEmail).not.toHaveBeenCalled();
      expect(sendPush).not.toHaveBeenCalled();
      expect(scheduleNextBookingJob).not.toHaveBeenCalled();
    });

    it("stops when the booking has no end date", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(
        overdueBooking({ to: null })
      );

      await workerHandler(reminderJob);

      expect(sendEmail).not.toHaveBeenCalled();
      expect(sendPush).not.toHaveBeenCalled();
      expect(scheduleNextBookingJob).not.toHaveBeenCalled();
    });

    it("does nothing when the booking now tracks a newer reminder job", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(
        overdueBooking({ activeSchedulerReference: "job-newer" })
      );

      await workerHandler(reminderJob);

      expect(sendEmail).not.toHaveBeenCalled();
      expect(sendPush).not.toHaveBeenCalled();
      expect(scheduleNextBookingJob).not.toHaveBeenCalled();
    });

    it("still sends today's reminder when queuing the next one fails", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(overdueBooking());
      vitest
        .mocked(scheduleNextBookingJob)
        .mockRejectedValueOnce(new Error("queue down"));

      await workerHandler(reminderJob);

      expect(sendEmail).toHaveBeenCalledTimes(3);
      expect(sendPush).toHaveBeenCalledTimes(1);
      expect(Logger.error).toHaveBeenCalledTimes(1);
    });

    it("sends nothing when the booking changed while the next reminder was queued", async () => {
      // The expected-state guard dropped the new job: a check-in or extension
      // landed between this job's read and its queue call.
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(overdueBooking());
      vitest.mocked(scheduleNextBookingJob).mockResolvedValueOnce(false);

      await workerHandler(reminderJob);

      expect(sendEmail).not.toHaveBeenCalled();
      expect(sendPush).not.toHaveBeenCalled();
    });

    it("fires when the booking tracks no job id", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(
        overdueBooking({ activeSchedulerReference: null })
      );

      await workerHandler(reminderJob);

      expect(scheduleNextBookingJob).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledTimes(3);
    });

    it("fires when the job carries no id", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue(overdueBooking());

      await workerHandler({ data: reminderJob.data });

      expect(scheduleNextBookingJob).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledTimes(3);
    });
  });
});

describe("overdue chain jobs that fail", () => {
  let workerHandler: Awaited<ReturnType<typeof getWorkerHandler>>;

  const { checkoutReminder, checkinReminder, overdueHandler, overdueReminder } =
    BOOKING_SCHEDULER_EVENTS_ENUM;
  const databaseError = new Error("connection pool timeout");
  const notFound = Object.assign(new Error("No record"), { code: "P2025" });
  const END = new Date("2026-10-03T17:00:00Z");

  /** The stored booking, which the mocked queries below read and change. */
  let row: ReturnType<typeof lateBooking>;

  /** Fails the next booking update once, on whichever client runs it. */
  let nextUpdateError: Error | null;

  /** An ongoing booking at its end that tracks the running job. */
  function lateBooking() {
    return {
      id: "booking-1",
      name: "Field kit",
      status: BookingStatus.ONGOING as BookingStatus,
      from: new Date("2026-10-01T08:00:00Z"),
      to: END,
      organizationId: "org-1",
      custodianUserId: "custodian-1",
      custodianUser: null,
      custodianTeamMember: { name: "Casey" },
      activeSchedulerReference: "job-1",
      organization: { name: "Test Org", customEmailFooter: null },
      _count: { bookingAssets: 1 },
    };
  }

  /** The conditions the overdue handler puts on the booking. */
  type Conditions = {
    status: BookingStatus;
    to?: { lte: Date };
    activeSchedulerReference?: string;
  };

  /** Whether the stored booking meets the conditions of a query. */
  function matchesRow({ status, to, activeSchedulerReference }: Conditions) {
    return (
      row.status === status &&
      (!to || row.to <= to.lte) &&
      (!activeSchedulerReference ||
        row.activeSchedulerReference === activeSchedulerReference)
    );
  }

  /** A run of the job at the booking's end, queued with two retries. */
  function job(
    eventType: BOOKING_SCHEDULER_EVENTS_ENUM,
    overrides: { id?: string; retrycount?: number; retrylimit?: number } = {}
  ): Parameters<typeof workerHandler>[0] {
    return {
      id: "job-1",
      data: {
        id: "booking-1",
        hints: { timeZone: "UTC", locale: "en-US" },
        eventType,
      },
      startedon: END,
      retrycount: 0,
      retrylimit: 2,
      ...overrides,
    };
  }

  /** Makes the first database call of a job fail once. */
  function failFirstDatabaseCall(
    eventType: BOOKING_SCHEDULER_EVENTS_ENUM,
    error: Error
  ) {
    if (eventType === overdueHandler) {
      nextUpdateError = error;
      return;
    }
    // why: a passing database error, or a booking that is gone
    vitest.mocked(db.booking.findFirstOrThrow).mockRejectedValueOnce(error);
  }

  beforeAll(async () => {
    workerHandler = await getWorkerHandler();
  });

  beforeEach(() => {
    vitest.clearAllMocks();
    row = lateBooking();
    nextUpdateError = null;
    const moveRow = ({ where }: { where: Conditions }) => {
      if (nextUpdateError) {
        const error = nextUpdateError;
        nextUpdateError = null;
        return Promise.reject(error);
      }
      if (!matchesRow(where)) return Promise.reject(notFound);
      row.status = BookingStatus.OVERDUE;
      return Promise.resolve({ ...row });
    };
    // why: a failed transaction puts the stored booking back, as the database would
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation(async (run) => {
      const before = { ...row };
      try {
        return await run(tx);
      } catch (cause) {
        row = before;
        throw cause;
      }
    });
    // why: both clients evaluate the handler's conditions as the database would
    tx.booking.update.mockImplementation(moveRow);
    //@ts-expect-error missing vitest type
    db.booking.update.mockImplementation(moveRow);
    // why: reads the same stored booking as the updates
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockImplementation(({ where }) =>
      Promise.resolve(matchesRow(where) ? { ...row } : null)
    );
    // why: one recipient, so each notice is one email
    vitest.mocked(getBookingNotificationRecipients).mockResolvedValue([
      {
        email: "custodian@example.com",
        firstName: "Casey",
        lastName: null,
        userId: "custodian-1",
        reason: "custodian",
        dateFormat: null,
        timeFormat: null,
        weekStart: null,
        timeZone: null,
      },
    ]);
  });

  describe.each([checkinReminder, overdueHandler])("%s", (eventType) => {
    it("is handed back to the queue without a log while a retry is left", async () => {
      failFirstDatabaseCall(eventType, databaseError);

      await expect(
        workerHandler(job(eventType, { retrycount: 1 }))
      ).rejects.toThrow();

      expect(Logger.error).not.toHaveBeenCalled();
    });

    it("is logged when the last attempt fails", async () => {
      failFirstDatabaseCall(eventType, databaseError);

      await expect(
        workerHandler(job(eventType, { retrycount: 2 }))
      ).rejects.toThrow();

      expect(Logger.error).toHaveBeenCalledTimes(1);
    });

    it("is logged and not retried when the booking was deleted", async () => {
      failFirstDatabaseCall(eventType, notFound);

      await workerHandler(job(eventType));

      expect(Logger.error).toHaveBeenCalledTimes(1);
      expect(scheduleNextBookingJob).not.toHaveBeenCalled();
    });
  });

  it.each([checkoutReminder, overdueReminder])(
    "%s, queued without retries, is logged and completes",
    async (eventType) => {
      failFirstDatabaseCall(eventType, databaseError);

      await workerHandler(job(eventType, { retrylimit: 0 }));

      expect(Logger.error).toHaveBeenCalledTimes(1);
    }
  );

  it("retries the check-in reminder when the overdue job cannot be stored", async () => {
    // why: the reminder reads the ongoing booking that tracks it
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValueOnce(row);
    // why: the database fails before the reminder has sent anything
    vitest.mocked(scheduleNextBookingJob).mockRejectedValueOnce(databaseError);

    await expect(workerHandler(job(checkinReminder))).rejects.toThrow(
      databaseError
    );

    expect(sendCheckinReminder).not.toHaveBeenCalled();
  });

  it("completes the overdue work on the retry after a failed status update", async () => {
    failFirstDatabaseCall(overdueHandler, databaseError);

    await expect(workerHandler(job(overdueHandler))).rejects.toThrow();
    expect(sendEmail).not.toHaveBeenCalled();
    await workerHandler(job(overdueHandler, { retrycount: 1 }));

    expect(row.status).toBe(BookingStatus.OVERDUE);
    expect(createSystemBookingNote).toHaveBeenCalledTimes(1);
    expect(scheduleNextBookingJob).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it("rolls the status back when the note cannot be written, and the retry writes both", async () => {
    // why: the database fails between the status and the note
    vitest.mocked(createSystemBookingNote).mockRejectedValueOnce(databaseError);

    await expect(workerHandler(job(overdueHandler))).rejects.toThrow();

    expect(createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "booking-1" }),
      tx
    );
    // The mocked rollback cannot tell the clients apart, so check which one ran
    expect(tx.booking.update).toHaveBeenCalledTimes(1);
    expect(db.booking.update).not.toHaveBeenCalled();
    expect(row.status).toBe(BookingStatus.ONGOING);
    expect(sendEmail).not.toHaveBeenCalled();

    vitest.mocked(createSystemBookingNote).mockClear();
    await workerHandler(job(overdueHandler, { retrycount: 1 }));

    expect(row.status).toBe(BookingStatus.OVERDUE);
    expect(createSystemBookingNote).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["on the last attempt", { retrycount: 2 }],
    ["of a job queued without retries", { retrylimit: 0 }],
  ])(
    "logs a note that fails %s and still starts the reminders and sends the notice",
    async (_label, attempt) => {
      // why: the database fails between the status and the note
      vitest
        .mocked(createSystemBookingNote)
        .mockRejectedValueOnce(databaseError);

      await workerHandler(job(overdueHandler, attempt));

      expect(db.booking.update).toHaveBeenCalledTimes(1);
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(row.status).toBe(BookingStatus.OVERDUE);
      expect(Logger.error).toHaveBeenCalledTimes(1);
      expect(scheduleNextBookingJob).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(sendPush).toHaveBeenCalledTimes(1);
    }
  );

  it.each([1, 2])(
    "continues after the note on retry %i when an earlier attempt moved the booking",
    async (retrycount) => {
      row.status = BookingStatus.OVERDUE;

      await workerHandler(job(overdueHandler, { retrycount }));

      expect(createSystemBookingNote).not.toHaveBeenCalled();
      expect(scheduleNextBookingJob).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(sendPush).toHaveBeenCalledTimes(1);
    }
  );

  it("sends nothing when another job already took the booking over", async () => {
    Object.assign(row, {
      status: BookingStatus.OVERDUE,
      activeSchedulerReference: "job-2",
    });

    await workerHandler(job(overdueHandler, { retrycount: 1 }));

    expect(scheduleNextBookingJob).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("moves a booking past its end from a job the booking does not track", async () => {
    await workerHandler(job(overdueHandler, { id: "job-untracked" }));

    expect(row.status).toBe(BookingStatus.OVERDUE);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("changes nothing when an untracked job fires at the old end of an extended booking", async () => {
    const extended = {
      ...lateBooking(),
      to: new Date(END.getTime() + 1),
      activeSchedulerReference: "job-2",
    };
    row = { ...extended };

    await workerHandler(job(overdueHandler, { id: "job-untracked" }));

    expect(row).toEqual(extended);
    expect(createSystemBookingNote).not.toHaveBeenCalled();
    expect(scheduleNextBookingJob).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends no first notice when the next reminder is dropped", async () => {
    // why: another attempt of this job stored the next reminder first
    vitest.mocked(scheduleNextBookingJob).mockResolvedValueOnce(false);

    await workerHandler(job(overdueHandler));

    expect(row.status).toBe(BookingStatus.OVERDUE);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("logs a failed check-in reminder without a retry once the overdue job is stored", async () => {
    // why: the reminder reads the ongoing booking that tracks it
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValueOnce(row);
    // why: the send fails after the overdue job is stored
    vitest
      .mocked(sendCheckinReminder)
      .mockRejectedValueOnce(new Error("template failed"));

    await workerHandler(job(checkinReminder));

    expect(scheduleNextBookingJob).toHaveBeenCalledTimes(1);
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });

  it("logs a failed first overdue notice without a retry", async () => {
    // why: the send fails after the booking has moved to OVERDUE
    vitest
      .mocked(bookingUpdatesTemplateString)
      .mockRejectedValueOnce(new Error("template failed"));

    await workerHandler(job(overdueHandler));

    expect(row.status).toBe(BookingStatus.OVERDUE);
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });
});

/**
 * The jobs a booking runs after its end date changes: the check-in reminder
 * fires an hour before the stored end and schedules the overdue job at the end
 * it reads then, and the overdue job moves ONGOING to OVERDUE. These are the
 * only path to OVERDUE, so a shortened booking turns overdue at its new end
 * only through this chain.
 */
describe("check-in reminder and overdue chain after an end-date change", () => {
  let workerHandler: Awaited<ReturnType<typeof getWorkerHandler>>;

  beforeAll(async () => {
    workerHandler = await getWorkerHandler();
  });

  beforeEach(() => {
    vitest.clearAllMocks();
    vitest.mocked(getBookingNotificationRecipients).mockResolvedValue([]);
  });

  const hints = { timeZone: "UTC", locale: "en-US" };
  /** The end the booking was shortened to. */
  const SHORTENED_END = new Date("2030-06-01T15:00:00Z");

  /** The booking as the worker reads it after the end moved earlier. */
  function shortenedBooking(status: BookingStatus) {
    return {
      id: "booking-1",
      name: "Site survey",
      status,
      from: new Date("2030-06-01T09:00:00Z"),
      to: SHORTENED_END,
      organizationId: "org-1",
      custodianUserId: "user-1",
      activeSchedulerReference: "job-checkin-reminder",
      _count: { bookingAssets: 1 },
    };
  }

  it("sends the reminder and schedules the overdue job at the end stored when it fires", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue(
      shortenedBooking(BookingStatus.ONGOING)
    );

    await workerHandler({
      id: "job-checkin-reminder",
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkinReminder,
      },
    });

    expect(sendCheckinReminder).toHaveBeenCalledTimes(1);
    // Stored only while the booking still holds this reminder as its job, so
    // a check-in or extension racing it keeps its own job.
    expect(scheduleNextBookingJob).toHaveBeenCalledWith({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
      },
      when: SHORTENED_END,
      expected: {
        to: SHORTENED_END,
        activeSchedulerReference: "job-checkin-reminder",
        status: BookingStatus.ONGOING,
      },
    });
  });

  it("neither stores nor sends when the booking holds a newer job than this reminder", async () => {
    // An extension stored its own job; this reminder's cancel did not land.
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue({
      ...shortenedBooking(BookingStatus.ONGOING),
      activeSchedulerReference: "job-after-extension",
    });
    vitest.mocked(scheduleNextBookingJob).mockResolvedValueOnce(false);

    await workerHandler({
      id: "job-stale-reminder",
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkinReminder,
      },
    });

    expect(scheduleNextBookingJob).toHaveBeenCalledWith(
      expect.objectContaining({
        expected: {
          to: SHORTENED_END,
          activeSchedulerReference: "job-stale-reminder",
          status: BookingStatus.ONGOING,
        },
      })
    );
    expect(sendCheckinReminder).not.toHaveBeenCalled();
  });

  it("does nothing when a reminder left over from the old, later end fires after the booking is overdue", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue(
      shortenedBooking(BookingStatus.OVERDUE)
    );

    await workerHandler({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkinReminder,
      },
    });

    expect(sendCheckinReminder).not.toHaveBeenCalled();
    expect(scheduleNextBookingJob).not.toHaveBeenCalled();
  });

  it("moves an ONGOING booking to OVERDUE and writes the transition note", async () => {
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(
      shortenedBooking(BookingStatus.OVERDUE)
    );

    await workerHandler({
      startedon: SHORTENED_END,
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
      },
    });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          status: BookingStatus.ONGOING,
          to: { lte: SHORTENED_END },
        },
        data: { status: BookingStatus.OVERDUE },
      })
    );
    expect(createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        content: expect.stringContaining("Booking became overdue."),
      }),
      db
    );
  });

  it("changes nothing when an overdue job left over from the old end fires on an already overdue booking", async () => {
    // The update is gated on ONGOING, so on an OVERDUE booking it matches no
    // row and Prisma throws; the worker logs it and writes no second note.
    //@ts-expect-error missing vitest type
    db.booking.update.mockRejectedValue(
      new Error("Record to update not found")
    );

    await workerHandler({
      data: {
        id: "booking-1",
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
      },
    });

    expect(createSystemBookingNote).not.toHaveBeenCalled();
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });
});
