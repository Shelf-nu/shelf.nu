/**
 * Tests for the notification queue worker: registration options and how a
 * failing job is logged and retried.
 *
 * @see {@link file://./worker.server.ts}
 */
import type PgBoss from "pg-boss";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Logger } from "~/utils/logger";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { deliverMentionEmail } from "./mention-email.server";
import { deliverNotification } from "./service.server";
import type { NotificationJob } from "./types";
import {
  handleNotificationJob,
  registerNotificationWorkers,
} from "./worker.server";

// @vitest-environment node

// why: pg-boss needs a live Postgres connection
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: { notificationQueue: "notification-queue" },
  scheduler: { work: vi.fn() },
}));

// why: the job body is tested in service.server.test.ts; here only the
// worker's handling of its outcome matters
vi.mock("./service.server", () => ({ deliverNotification: vi.fn() }));

// why: the email job body is tested in mention-email.server.test.ts
vi.mock("./mention-email.server", () => ({ deliverMentionEmail: vi.fn() }));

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

beforeEach(() => {
  vi.clearAllMocks();
});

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
});

describe("handleNotificationJob", () => {
  it("delivers the notification the job names", async () => {
    await handleNotificationJob(job(0));

    expect(deliverNotification).toHaveBeenCalledWith({ notificationId: "n-1" });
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
    expect(deliverNotification).not.toHaveBeenCalled();
  });

  it("rethrows a failure without logging while retries remain", async () => {
    vi.mocked(deliverNotification).mockRejectedValue(new Error("db down"));

    await expect(handleNotificationJob(job(1))).rejects.toThrow("db down");
    expect(Logger.error).not.toHaveBeenCalled();
  });

  it("logs on the last attempt and still rethrows", async () => {
    vi.mocked(deliverNotification).mockRejectedValue(new Error("db down"));

    await expect(handleNotificationJob(job(3))).rejects.toThrow("db down");
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });
});
