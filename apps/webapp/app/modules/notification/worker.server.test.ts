/**
 * Tests for the mention queue worker: it runs each kind of job, rethrows a
 * failure so pg-boss retries it, and on the last attempt logs the failure to
 * Sentry with the job's ids first. The job bodies run for real; only the
 * database write they fail on is mocked.
 *
 * @see {@link file://./worker.server.ts}
 */
import type PgBoss from "pg-boss";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { Logger } from "~/utils/logger";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import type { MentionJob } from "./types";
import { handleMentionJob, registerMentionWorkers } from "./worker.server";

// @vitest-environment node

// why: no database in unit tests; each case makes one read or write fail
vi.mock("~/database/db.server", () => ({
  db: {
    roleMention: { findFirst: vi.fn() },
    bookingNote: { findFirst: vi.fn() },
  },
}));

// why: pg-boss needs a live Postgres connection
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: {
    mentionQueue: "mention-queue",
    mentionEmailQueue: "mention-email-queue",
  },
  scheduler: { work: vi.fn(), insert: vi.fn() },
}));

// why: the last-attempt log is what these tests assert on
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

/** A job as pg-boss hands it to the worker, on the given attempt. */
function jobOf(
  data: MentionJob,
  { retrycount, retrylimit }: { retrycount: number; retrylimit: number }
): PgBoss.JobWithMetadata<MentionJob> {
  return {
    id: "job-1",
    name: QueueNames.mentionQueue,
    data,
    retrycount,
    retrylimit,
  } as unknown as PgBoss.JobWithMetadata<MentionJob>;
}

const FAN_OUT: MentionJob = {
  kind: "fanOut",
  roleMentionId: "rm-1",
  organizationId: "org-1",
  bookingNoteId: "note-1",
};

const EMAIL: MentionJob = {
  kind: "email",
  bookingNoteId: "note-1",
  organizationId: "org-1",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("handleMentionJob", () => {
  it("logs a fan-out job on its last attempt with the role mention, the comment and the workspace, then rethrows", async () => {
    vi.mocked(db.roleMention.findFirst).mockRejectedValue(new Error("down"));

    await expect(
      handleMentionJob(jobOf(FAN_OUT, { retrycount: 3, retrylimit: 3 }))
    ).rejects.toThrow("down");

    expect(Logger.error).toHaveBeenCalledTimes(1);
    const [logged] = vi.mocked(Logger.error).mock.calls[0];
    expect(logged).toMatchObject({
      message: "A mention job failed after exhausting all retries.",
      additionalData: {
        kind: "fanOut",
        roleMentionId: "rm-1",
        // The comment the role mention is in, so the failure can be traced.
        bookingNoteId: "note-1",
        organizationId: "org-1",
        retryCount: 3,
        retryLimit: 3,
      },
    });
  });

  it("logs an email job on its last attempt with the comment and the workspace, then rethrows", async () => {
    vi.mocked(db.bookingNote.findFirst).mockRejectedValue(new Error("down"));

    await expect(
      handleMentionJob(jobOf(EMAIL, { retrycount: 3, retrylimit: 3 }))
    ).rejects.toThrow("down");

    expect(Logger.error).toHaveBeenCalledTimes(1);
    const [logged] = vi.mocked(Logger.error).mock.calls[0];
    expect(logged).toMatchObject({
      additionalData: {
        kind: "email",
        bookingNoteId: "note-1",
        organizationId: "org-1",
      },
    });
  });

  it("rethrows an earlier attempt without logging it, so pg-boss retries quietly", async () => {
    vi.mocked(db.roleMention.findFirst).mockRejectedValue(new Error("down"));

    await expect(
      handleMentionJob(jobOf(FAN_OUT, { retrycount: 1, retrylimit: 3 }))
    ).rejects.toThrow("down");
    expect(Logger.error).not.toHaveBeenCalled();
  });

  it("finishes a fan-out job whose comment was deleted without an error", async () => {
    vi.mocked(db.roleMention.findFirst).mockResolvedValue(null);

    await expect(
      handleMentionJob(jobOf(FAN_OUT, { retrycount: 0, retrylimit: 3 }))
    ).resolves.toBeUndefined();
  });
});

describe("registerMentionWorkers", () => {
  it("polls the mention queue every five seconds, with retry metadata", async () => {
    await registerMentionWorkers();

    expect(scheduler.work).toHaveBeenCalledWith(
      QueueNames.mentionQueue,
      expect.objectContaining({
        newJobCheckIntervalSeconds: 5,
        includeMetadata: true,
      }),
      handleMentionJob
    );
  });

  it("runs the email jobs on their own queue, one at a time, fetching a few per poll", async () => {
    await registerMentionWorkers();

    expect(scheduler.work).toHaveBeenCalledWith(
      QueueNames.mentionEmailQueue,
      expect.objectContaining({
        teamSize: 5,
        teamConcurrency: 1,
        includeMetadata: true,
      }),
      handleMentionJob
    );
  });
});
