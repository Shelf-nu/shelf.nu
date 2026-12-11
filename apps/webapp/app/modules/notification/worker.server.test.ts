/**
 * Tests for the notification queue workers: registration options, what a
 * delivery job does end to end through the real delivery service (the check
 * before delivery and the stamp), how a failure is logged and retried, and
 * the sweep that queues dropped rows again and schedules itself.
 *
 * Only the boundaries are mocked: the database client, pg-boss, the push
 * sender and the mention email sender (each tested on its own).
 *
 * @see {@link file://./worker.server.ts}
 * @see {@link file://./service.server.ts} `deliverNotification`, run for real
 */
import { OrganizationRoles } from "@prisma/client";
import type PgBoss from "pg-boss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { Logger } from "~/utils/logger";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import {
  deliverMentionEmail,
  requeueOverdueMentionEmails,
} from "./mention-email.server";
import type { NotificationJob } from "./types";
import {
  SWEEP_INTERVAL_SECONDS,
  handleNotificationJob,
  handleNotificationSweepJob,
  registerNotificationWorkers,
} from "./worker.server";

// @vitest-environment node

// why: no database in unit tests; each case sets what the queries return
vi.mock("~/database/db.server", () => {
  const db = {
    $queryRaw: vi.fn(),
    notification: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    userOrganization: { findFirst: vi.fn(), findMany: vi.fn() },
    booking: { findFirst: vi.fn() },
    bookingNote: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  };
  // why: runs a transaction callback against the same mocks, and a batch of
  // writes as one Promise.all, so the stamp, its read mark and the hourly
  // count stay assertable
  db.$transaction.mockImplementation(
    (arg: ((tx: typeof db) => unknown) | Promise<unknown>[]) =>
      typeof arg === "function" ? arg(db) : Promise.all(arg)
  );
  return { db };
});

// why: pg-boss needs a live Postgres connection
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: {
    notificationQueue: "notification-queue",
    notificationSweepQueue: "notification-sweep-queue",
  },
  scheduler: { work: vi.fn(), send: vi.fn(), insert: vi.fn() },
}));

// why: sending a push queues its own job and re-checks the recipient; it is
// tested in push/service.server.test.ts
vi.mock("../push/service.server", () => ({ sendPush: vi.fn() }));

// why: the email job body is tested in mention-email.server.test.ts; here
// only the routing of an email job to it matters
vi.mock("./mention-email.server", () => ({
  deliverMentionEmail: vi.fn(),
  requeueOverdueMentionEmails: vi.fn(),
}));

// why: assert on what is logged without printing it
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

/** A job on its given attempt out of three retries. */
const job = (retrycount: number) =>
  ({
    data: { notificationId: "n-1" },
    retrycount,
    retrylimit: 3,
  }) as PgBoss.JobWithMetadata<NotificationJob>;

/** A mention notification waiting for delivery, on an open booking. */
const WAITING = {
  organizationId: "org-1",
  recipientUserId: "user-recipient",
  pushQueuedAt: null,
  readAt: null,
  mention: { authorUserId: "user-author", bookingId: "booking-1" },
};

const OPEN_BOOKING = {
  status: "RESERVED",
  creatorId: "user-author",
  custodianUserId: null,
  custodianTeamMember: null,
};

/** The recipient's membership as the delivery check reads it. */
const membership = (role: OrganizationRoles) => ({
  roles: [role],
  organization: ALL_TOGGLES_OFF,
  user: { notificationPreference: null },
});

/** Every field the job wrote, across its one or two writes. */
const stampData = () =>
  Object.assign(
    {},
    ...vi
      .mocked(db.notification.updateMany)
      .mock.calls.map(([args]) => args.data)
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.notification.findUnique).mockResolvedValue(WAITING as never);
  vi.mocked(db.booking.findFirst).mockResolvedValue(OPEN_BOOKING as never);
  vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });
  vi.mocked(db.userOrganization.findMany).mockResolvedValue([]);
  // First mention from this author to this recipient within the hour.
  vi.mocked(db.$queryRaw).mockResolvedValue([{ count: 1 }] as never);
});

/** The options the sweep job is queued with, every time. */
const SWEEP_OPTIONS = {
  singletonKey: "notification-sweep",
  useSingletonQueue: true,
  startAfter: SWEEP_INTERVAL_SECONDS,
};

describe("registerNotificationWorkers", () => {
  it("polls the notification queue every five seconds", async () => {
    await registerNotificationWorkers();

    expect(scheduler.work).toHaveBeenCalledWith(
      QueueNames.notificationQueue,
      expect.objectContaining({
        newJobCheckIntervalSeconds: 5,
        includeMetadata: true,
      }),
      handleNotificationJob
    );
  });

  it("registers the sweep and queues the first one", async () => {
    await registerNotificationWorkers();

    expect(scheduler.work).toHaveBeenCalledWith(
      QueueNames.notificationSweepQueue,
      expect.any(Object),
      handleNotificationSweepJob
    );
    expect(scheduler.send).toHaveBeenCalledWith(
      QueueNames.notificationSweepQueue,
      {},
      expect.objectContaining(SWEEP_OPTIONS)
    );
  });
});

describe("handleNotificationSweepJob", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("queues rows that waited longer than a sweep, then queues the next sweep", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([
      { id: "n-lost" },
    ] as never);
    vi.mocked(scheduler.send).mockResolvedValue("job-id");
    vi.mocked(scheduler.insert).mockResolvedValue(undefined);
    // Frozen clock, so the cutoff is exact rather than a bound.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));

    await handleNotificationSweepJob();

    const where = vi.mocked(db.notification.findMany).mock.calls[0][0]
      ?.where as { pushQueuedAt: null; createdAt: { lt: Date } };
    expect(where.pushQueuedAt).toBeNull();
    expect(where.createdAt.lt.toISOString()).toBe("2026-12-10T11:55:00.000Z");
    expect(scheduler.insert).toHaveBeenCalledWith([
      expect.objectContaining({
        name: QueueNames.notificationQueue,
        data: { kind: "notificationBatch", notificationIds: ["n-lost"] },
      }),
    ]);
    expect(requeueOverdueMentionEmails).toHaveBeenCalledTimes(1);
    expect(vi.mocked(scheduler.send).mock.calls.at(-1)).toEqual([
      QueueNames.notificationSweepQueue,
      {},
      expect.objectContaining(SWEEP_OPTIONS),
    ]);
  });

  it("still queues the next sweep when a sweep fails, and logs the failure", async () => {
    vi.mocked(db.notification.findMany).mockRejectedValue(new Error("db down"));

    await expect(handleNotificationSweepJob()).resolves.toBeUndefined();

    expect(Logger.error).toHaveBeenCalledTimes(1);
    expect(scheduler.send).toHaveBeenCalledWith(
      QueueNames.notificationSweepQueue,
      {},
      expect.objectContaining(SWEEP_OPTIONS)
    );
  });

  it("still re-queues overdue mention emails when the first sweep fails", async () => {
    vi.mocked(db.notification.findMany).mockRejectedValue(new Error("db down"));

    await handleNotificationSweepJob();

    expect(requeueOverdueMentionEmails).toHaveBeenCalledTimes(1);
  });

  it("retries a failed queue of the next sweep, and queues it once it succeeds", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([]);
    vi.mocked(scheduler.send)
      .mockRejectedValueOnce(new Error("queue blip"))
      .mockResolvedValue("job-id");
    vi.useFakeTimers();

    const run = handleNotificationSweepJob();
    await vi.runAllTimersAsync();

    await expect(run).resolves.toBeUndefined();
    expect(scheduler.send).toHaveBeenCalledTimes(2);
    expect(Logger.error).not.toHaveBeenCalled();
  });

  it("logs, and does not throw, when the next sweep cannot be queued after retries", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([]);
    vi.mocked(scheduler.send).mockRejectedValue(new Error("queue down"));
    vi.useFakeTimers();

    const run = handleNotificationSweepJob();
    await vi.runAllTimersAsync();

    await expect(run).resolves.toBeUndefined();
    expect(scheduler.send).toHaveBeenCalledTimes(3);
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });
});

describe("handleNotificationJob", () => {
  it("delivers to a recipient who still qualifies and stamps the row, leaving it unread", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership(OrganizationRoles.ADMIN) as never
    );

    await handleNotificationJob(job(0));

    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "n-1", pushQueuedAt: null, readAt: null },
      data: { pushQueuedAt: expect.any(Date) },
    });
    expect(Logger.error).not.toHaveBeenCalled();
  });

  it("delivers every row of a batch job, the shape a comment's notifications are queued in", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership(OrganizationRoles.ADMIN) as never
    );

    await handleNotificationJob({
      ...job(0),
      data: { kind: "notificationBatch", notificationIds: ["n-1", "n-2"] },
    } as never);

    const stamped = vi
      .mocked(db.notification.updateMany)
      .mock.calls.map(([args]) => (args.where as { id: string }).id);
    expect(stamped).toEqual(["n-1", "n-2"]);
  });

  it("hands a delayed mention email job to the email sender", async () => {
    const data = {
      kind: "mentionEmail" as const,
      organizationId: "org-1",
      recipientUserId: "user-1",
      bookingId: "booking-1",
    };

    await handleNotificationJob({ ...job(0), data });

    expect(deliverMentionEmail).toHaveBeenCalledWith(data);
    // Not treated as a delivery job: no notification row is read.
    expect(db.notification.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    [
      "has left the workspace",
      () => vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null),
    ],
    [
      "may no longer read the booking",
      () =>
        vi
          .mocked(db.userOrganization.findFirst)
          .mockResolvedValue(membership(OrganizationRoles.BASE) as never),
    ],
  ])(
    "stamps the row and marks it read when the recipient %s",
    async (_case, arrange) => {
      arrange();

      await handleNotificationJob(job(0));

      expect(stampData()).toEqual({
        pushQueuedAt: expect.any(Date),
        readAt: expect.any(Date),
      });
      expect(Logger.error).not.toHaveBeenCalled();
    }
  );

  it("leaves a row another run already stamped alone", async () => {
    vi.mocked(db.notification.findUnique).mockResolvedValue({
      ...WAITING,
      pushQueuedAt: new Date(),
    } as never);

    await handleNotificationJob(job(0));

    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it("fails a row it cannot check instead of marking it read", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership(OrganizationRoles.ADMIN) as never
    );
    vi.mocked(db.notification.findUnique).mockResolvedValue({
      ...WAITING,
      mention: { authorUserId: "user-author", bookingId: null },
    } as never);

    await expect(handleNotificationJob(job(3))).rejects.toThrow(
      "no mention rule"
    );
    expect(db.notification.updateMany).not.toHaveBeenCalled();
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });

  it("stamps a row the recipient already read without sending", async () => {
    vi.mocked(db.notification.findUnique).mockResolvedValue({
      ...WAITING,
      readAt: new Date(),
    } as never);

    await handleNotificationJob(job(0));

    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
    expect(stampData()).toEqual({ pushQueuedAt: expect.any(Date) });
  });

  it("rethrows a database failure without logging while retries remain", async () => {
    vi.mocked(db.notification.findUnique).mockRejectedValue(
      new Error("db down")
    );

    await expect(handleNotificationJob(job(1))).rejects.toThrow("db down");
    expect(Logger.error).not.toHaveBeenCalled();
  });

  it("logs a database failure on the last attempt and still rethrows", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership(OrganizationRoles.ADMIN) as never
    );
    vi.mocked(db.notification.updateMany).mockRejectedValue(
      new Error("db down")
    );

    await expect(handleNotificationJob(job(3))).rejects.toThrow("db down");
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });
});
