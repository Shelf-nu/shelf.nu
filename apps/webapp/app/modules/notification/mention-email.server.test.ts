/**
 * Tests for the delayed mention email job: who it emails, what one email
 * lists, the claim on `emailQueuedAt`, and what it does when sending fails.
 *
 * The job reads the rows as they are when it runs, so every case arranges
 * what the database holds at that moment and asserts on the email handed to
 * `triggerEmail`. That two jobs running at once never list the same row is
 * pinned against a real database in
 * `test/db/notification-mention-email.db.test.ts`.
 *
 * @see {@link file://./mention-email.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { triggerEmail } from "~/emails/email.worker.server";
import { HARDCODED_DEFAULT_PREFS } from "~/utils/date-format";
import { wrapTagForNote } from "~/utils/markdoc-wrappers";
import { buildMentionTag } from "~/utils/mention-markdoc";
import {
  deliverMentionEmail,
  MAX_RECIPIENTS_PER_EMAIL_JOB,
  MENTION_EMAIL_SEND_INTERVAL_MS,
} from "./mention-email.server";
import {
  checkNotificationDelivery,
  getMentionNamesForNotes,
  queueMentionJobs,
} from "./service.server";
import type * as ServiceModule from "./service.server";

// @vitest-environment node

// why: no database in unit tests; each case sets what the queries return
vi.mock("~/database/db.server", () => ({
  db: {
    notification: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
      updateManyAndReturn: vi.fn(),
    },
    user: { findUnique: vi.fn() },
    booking: { findFirst: vi.fn() },
    bookingNote: { findFirst: vi.fn(), findMany: vi.fn() },
  },
}));

// why: sending talks to the mail server; the email handed to triggerEmail is
// the assertion
vi.mock("~/emails/email.worker.server", () => ({ triggerEmail: vi.fn() }));

// why: the job builders are imported by the real service module, which
// names the queue; pg-boss itself is never reached
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: {
    mentionQueue: "mention-queue",
    mentionEmailQueue: "mention-email-queue",
  },
  scheduler: { insert: vi.fn() },
}));

// why: queueing writes to pg-boss, so the jobs handed to it are the
// assertion; the eligibility check is tested in service.server.test.ts and
// each case here sets its answer; the name helpers read the membership table,
// which this file does not model. The job builders stay real.
vi.mock("./service.server", async (importOriginal) => ({
  ...(await importOriginal<typeof ServiceModule>()),
  queueMentionJobs: vi.fn(() => Promise.resolve(true)),
  checkNotificationDelivery: vi.fn(),
  getMentionNames: vi.fn(() =>
    Promise.resolve({ "user-author": "Robin Example", "user-other": "Zoe" })
  ),
  getMentionNamesForNotes: vi.fn(() =>
    Promise.resolve({ "user-recipient": "Sam" })
  ),
}));

// why: the recipient's date preferences come from the user table
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn(() =>
    Promise.resolve(HARDCODED_DEFAULT_PREFS)
  ),
}));

// why: keep the info lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const ORG = "org-1";
const JOB = { organizationId: ORG, bookingNoteId: "note-1" };
const RUNS = new Date("2026-12-01T10:10:00.000Z");

/** An unread, not yet emailed mention of the recipient on the booking. */
const pending = (
  id: string,
  noteId: string,
  { authorUserId = "user-author", viaRole = null as string | null } = {}
) => ({
  id,
  mention: { authorUserId, bookingNoteId: noteId, viaRole },
});

/**
 * The database as the job finds it: the comment's waiting recipients, each
 * recipient's pending mentions on the booking, and the comments' text.
 */
function arrange({
  waiting = [
    { recipientUserId: "user-recipient", authorUserId: "user-author" },
  ],
  rows = [pending("n-1", "note-1")],
  claimed,
}: {
  waiting?: { recipientUserId: string; authorUserId: string }[];
  rows?: ReturnType<typeof pending>[];
  /** The ids the claim gets; all of `rows` by default. */
  claimed?: string[];
} = {}) {
  vi.mocked(db.bookingNote.findFirst).mockResolvedValue({
    bookingId: "booking-1",
  } as never);
  // Reset, so a case that never reached the second read leaves no queued
  // answer behind for the next case.
  vi.mocked(db.notification.findMany)
    .mockReset()
    .mockResolvedValueOnce(
      waiting.map(({ recipientUserId, authorUserId }) => ({
        recipientUserId,
        mention: { authorUserId },
      })) as never
    )
    .mockResolvedValue(rows as never);
  vi.mocked(db.notification.updateManyAndReturn).mockResolvedValue(
    (claimed ?? rows.map(({ id }) => id)).map((id) => ({ id })) as never
  );
  vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });
  vi.mocked(db.user.findUnique).mockResolvedValue({
    email: "sam@example.com",
    firstName: "Sam",
    lastName: "Example",
    displayName: null,
  } as never);
  vi.mocked(db.booking.findFirst).mockResolvedValue({
    name: "Shoot day",
    organization: { name: "ZZ Test Workspace", customEmailFooter: null },
  } as never);
  vi.mocked(db.bookingNote.findMany).mockResolvedValue([
    { id: "note-1", content: "first comment", type: "COMMENT" },
    {
      id: "note-2",
      content: `second, for ${buildMentionTag("user-recipient")}`,
      type: "COMMENT",
    },
  ] as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(checkNotificationDelivery).mockResolvedValue({
    deliver: true,
    email: true,
  });
  vi.mocked(triggerEmail).mockResolvedValue(undefined);
});

describe("deliverMentionEmail", () => {
  it("pauses after each email it sends, so one machine sends at most four a second", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    /** Lets the job's awaited reads and writes settle. */
    const settle = async () => {
      for (let step = 0; step < 50; step += 1) await Promise.resolve();
    };
    try {
      arrange({
        waiting: [
          { recipientUserId: "user-a", authorUserId: "user-author" },
          { recipientUserId: "user-b", authorUserId: "user-author" },
        ],
      });

      const run = deliverMentionEmail(JOB, RUNS);
      await settle();
      expect(triggerEmail).toHaveBeenCalledTimes(1);

      // The second email waits for the whole pause.
      await vi.advanceTimersByTimeAsync(MENTION_EMAIL_SEND_INTERVAL_MS - 1);
      await settle();
      expect(triggerEmail).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(triggerEmail).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(MENTION_EMAIL_SEND_INTERVAL_MS);
      expect(await run).toBe(2);
      expect(MENTION_EMAIL_SEND_INTERVAL_MS).toBe(250);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses after a refused send too, before the next email", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const settle = async () => {
      for (let step = 0; step < 50; step += 1) await Promise.resolve();
    };
    try {
      arrange({
        waiting: [
          { recipientUserId: "user-a", authorUserId: "user-author" },
          { recipientUserId: "user-b", authorUserId: "user-author" },
        ],
      });
      vi.mocked(triggerEmail)
        .mockRejectedValueOnce(new Error("The mail server refused it."))
        .mockResolvedValueOnce(undefined);

      const run = deliverMentionEmail(JOB, RUNS).catch((error) => error);
      await settle();
      expect(triggerEmail).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(MENTION_EMAIL_SEND_INTERVAL_MS - 1);
      await settle();
      expect(triggerEmail).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(triggerEmail).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(MENTION_EMAIL_SEND_INTERVAL_MS);
      expect(await run).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends one email listing every unread mention of the person on the booking", async () => {
    arrange({ rows: [pending("n-1", "note-1"), pending("n-2", "note-2")] });

    expect(await deliverMentionEmail(JOB, RUNS)).toBe(1);

    expect(triggerEmail).toHaveBeenCalledTimes(1);
    const [email] = vi.mocked(triggerEmail).mock.calls[0];
    expect(email.to).toBe("sam@example.com");
    expect(email.subject).toContain("Shoot day");
    expect(email.text).toContain("first comment");
    expect(email.text).toContain("second, for @Sam");
    // The rows of the whole booking are read, not only this comment's.
    expect(vi.mocked(db.notification.findMany).mock.calls[1][0]).toMatchObject({
      where: {
        organizationId: ORG,
        recipientUserId: "user-recipient",
        readAt: null,
        emailQueuedAt: null,
        mention: { bookingId: "booking-1" },
      },
    });
  });

  it("lists the comments oldest first, also when the older one's notification was written last", async () => {
    // The rows as a role mention leaves them: the newer comment's came first.
    arrange({ rows: [pending("n-2", "note-2"), pending("n-1", "note-1")] });

    await deliverMentionEmail(JOB, RUNS);

    const [email] = vi.mocked(triggerEmail).mock.calls[0];
    const text = email.text ?? "";
    expect(text.indexOf("first comment")).toBeGreaterThan(-1);
    expect(text.indexOf("first comment")).toBeLessThan(
      text.indexOf("second, for")
    );
    expect(vi.mocked(db.bookingNote.findMany).mock.calls[0][0]).toMatchObject({
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  });

  it("prints the names of people and records as saved, each a word of its own", async () => {
    arrange();
    const tag = wrapTagForNote({ name: 'CAM_01 "A" &amp; [x] kit' });
    const sam = buildMentionTag("user-recipient");
    vi.mocked(getMentionNamesForNotes).mockResolvedValueOnce({
      "user-recipient": "S_M &amp; &quot;Q&quot;",
    });
    vi.mocked(db.bookingNote.findMany).mockResolvedValue([
      {
        id: "note-1",
        content: `**Ask** ${tag}${sam}${sam}now, \`${tag} *a*\`\n\n\`\`\`\n${sam} *b*\n\`\`\``,
        type: "COMMENT",
      },
    ] as never);

    await deliverMentionEmail(JOB, RUNS);

    const [email] = vi.mocked(triggerEmail).mock.calls[0];
    expect(email.text).toContain(
      'Ask CAM_01 "A" &amp; [x] kit @S_M &amp; &quot;Q&quot; @S_M &amp; &quot;Q&quot; now, CAM_01 "A" &amp; [x] kit *a*\n\n@S_M &amp; &quot;Q&quot; *b*'
    );
    // Escaped once by React, so a mail reader shows the same characters.
    expect(email.html).toContain("@S_M &amp;amp; &amp;quot;Q&amp;quot;");
  });

  it("claims the rows on emailQueuedAt, only while unread and not yet emailed, before sending", async () => {
    arrange();

    await deliverMentionEmail(JOB, RUNS);

    expect(db.notification.updateManyAndReturn).toHaveBeenCalledWith({
      where: {
        id: { in: ["n-1"] },
        organizationId: ORG,
        readAt: null,
        emailQueuedAt: null,
      },
      data: { emailQueuedAt: RUNS },
      select: { id: true },
    });
    expect(
      vi.mocked(db.notification.updateManyAndReturn).mock.invocationCallOrder[0]
    ).toBeLessThan(vi.mocked(triggerEmail).mock.invocationCallOrder[0]);
  });

  it("lists only the rows its claim got, so a row another job took is not emailed twice", async () => {
    arrange({
      rows: [pending("n-1", "note-1"), pending("n-2", "note-2")],
      claimed: ["n-2"],
    });

    await deliverMentionEmail(JOB, RUNS);

    const [email] = vi.mocked(triggerEmail).mock.calls[0];
    expect(email.text).not.toContain("first comment");
    expect(email.text).toContain("second, for @Sam");
  });

  it("sends nothing when another job claimed every row first", async () => {
    arrange({ claimed: [] });

    expect(await deliverMentionEmail(JOB, RUNS)).toBe(0);
    expect(triggerEmail).not.toHaveBeenCalled();
  });

  it("says a mention reached them through a role", async () => {
    arrange({ rows: [pending("n-1", "note-1", { viaRole: "BASE" })] });

    await deliverMentionEmail(JOB, RUNS);

    const [email] = vi.mocked(triggerEmail).mock.calls[0];
    expect(email.text).toContain("Base users");
  });

  it("skips a person who may no longer read the booking, without claiming anything", async () => {
    arrange();
    vi.mocked(checkNotificationDelivery).mockResolvedValue({
      deliver: false,
      reason: "notEligible",
    });

    expect(await deliverMentionEmail(JOB, RUNS)).toBe(0);
    expect(db.notification.updateManyAndReturn).not.toHaveBeenCalled();
    expect(triggerEmail).not.toHaveBeenCalled();
  });

  it("skips a person who switched mention emails off", async () => {
    arrange();
    vi.mocked(checkNotificationDelivery).mockResolvedValue({
      deliver: true,
      email: false,
    });

    expect(await deliverMentionEmail(JOB, RUNS)).toBe(0);
    expect(triggerEmail).not.toHaveBeenCalled();
  });

  it("does nothing when everyone read the comment already", async () => {
    arrange({ waiting: [] });

    expect(await deliverMentionEmail(JOB, RUNS)).toBe(0);
    expect(checkNotificationDelivery).not.toHaveBeenCalled();
  });

  it("emails nobody who read this comment, even when a newer mention of theirs waits", async () => {
    // Mentioned at 10:00, read at 10:01, mentioned again at 10:09. At 10:10
    // this comment's job must not email the one-minute-old mention: it has
    // its own ten minutes and its own job.
    arrange({ rows: [pending("n-2", "note-2")] });
    const thisComment = [
      {
        recipientUserId: "user-recipient",
        mention: { authorUserId: "user-author" },
        readAt: new Date("2026-12-23T10:01:00Z"),
        emailQueuedAt: null,
      },
    ];
    // The job's own filter, applied to the rows of this comment; then the
    // person's rows on the booking, as arranged.
    vi.mocked(db.notification.findMany)
      .mockReset()
      .mockResolvedValue([pending("n-2", "note-2")] as never)
      .mockImplementationOnce(((args: {
        where: { readAt?: null; emailQueuedAt?: null };
      }) =>
        Promise.resolve(
          thisComment.filter(
            (row) =>
              (!("readAt" in args.where) || row.readAt === null) &&
              (!("emailQueuedAt" in args.where) || row.emailQueuedAt === null)
          )
        )) as never);

    expect(await deliverMentionEmail(JOB, RUNS)).toBe(0);
    expect(triggerEmail).not.toHaveBeenCalled();
  });

  it("does nothing for a deleted comment", async () => {
    arrange();
    vi.mocked(db.bookingNote.findFirst).mockResolvedValue(null);

    expect(await deliverMentionEmail(JOB, RUNS)).toBe(0);
    expect(db.notification.findMany).not.toHaveBeenCalled();
  });

  it("releases the claim and throws when the email cannot be sent, after emailing the others", async () => {
    arrange({
      waiting: [
        { recipientUserId: "user-recipient", authorUserId: "user-author" },
        { recipientUserId: "user-other", authorUserId: "user-author" },
      ],
    });
    vi.mocked(triggerEmail)
      .mockRejectedValueOnce(new Error("The mail server refused the email."))
      .mockResolvedValueOnce(undefined);

    await expect(deliverMentionEmail(JOB, RUNS)).rejects.toThrow(
      "The mention email job did not finish."
    );

    expect(triggerEmail).toHaveBeenCalledTimes(2);
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["n-1"] }, organizationId: ORG, emailQueuedAt: RUNS },
      data: { emailQueuedAt: null },
    });
  });

  it("handles at most 50 recipients a run and queues the rest after the last one", async () => {
    const waiting = Array.from(
      { length: MAX_RECIPIENTS_PER_EMAIL_JOB + 1 },
      (_, n) => ({
        recipientUserId: `user-${String(n).padStart(3, "0")}`,
        authorUserId: "user-author",
      })
    );
    arrange({ waiting, rows: [] });

    await deliverMentionEmail(JOB, RUNS);

    // The read asks for one more than a run handles, in a stable order.
    expect(vi.mocked(db.notification.findMany).mock.calls[0][0]).toMatchObject({
      orderBy: { recipientUserId: "asc" },
      take: MAX_RECIPIENTS_PER_EMAIL_JOB + 1,
    });
    // One read of the recipients, then one of each handled person's rows.
    expect(db.notification.findMany).toHaveBeenCalledTimes(
      1 + MAX_RECIPIENTS_PER_EMAIL_JOB
    );
    // The next run starts now, after the last recipient handled, under a
    // key of its own so it never merges with this comment's first job.
    const [[next]] = vi.mocked(queueMentionJobs).mock.calls[0];
    expect(next).toMatchObject({
      name: "mention-email-queue",
      data: { kind: "email", ...JOB, afterRecipientUserId: "user-049" },
      startAfter: RUNS,
      singletonKey: "mention-email:note-1:user-049",
    });
  });

  it("queues no next run when exactly 50 recipients are waiting", async () => {
    const waiting = Array.from(
      { length: MAX_RECIPIENTS_PER_EMAIL_JOB },
      (_, n) => ({
        recipientUserId: `user-${String(n).padStart(3, "0")}`,
        authorUserId: "user-author",
      })
    );
    arrange({ waiting, rows: [] });

    await deliverMentionEmail(JOB, RUNS);

    // One read of the recipients, then one of each handled person's rows.
    expect(db.notification.findMany).toHaveBeenCalledTimes(
      1 + MAX_RECIPIENTS_PER_EMAIL_JOB
    );
    expect(queueMentionJobs).not.toHaveBeenCalled();
  });

  it("throws, for a retry, when the next run cannot be queued, after handling this run's recipients", async () => {
    const waiting = Array.from(
      { length: MAX_RECIPIENTS_PER_EMAIL_JOB + 1 },
      (_, n) => ({
        recipientUserId: `user-${String(n).padStart(3, "0")}`,
        authorUserId: "user-author",
      })
    );
    arrange({ waiting, rows: [] });
    vi.mocked(queueMentionJobs).mockResolvedValueOnce(false);

    await expect(deliverMentionEmail(JOB, RUNS)).rejects.toThrow(
      "The mention email job did not finish."
    );
    // One read of the recipients, then one of each handled person's rows.
    expect(db.notification.findMany).toHaveBeenCalledTimes(
      1 + MAX_RECIPIENTS_PER_EMAIL_JOB
    );
  });

  it("starts after the given recipient on a follow-on run", async () => {
    arrange();

    await deliverMentionEmail(
      { ...JOB, afterRecipientUserId: "user-049" },
      RUNS
    );

    expect(vi.mocked(db.notification.findMany).mock.calls[0][0]).toMatchObject({
      where: { recipientUserId: { gt: "user-049" } },
    });
    expect(queueMentionJobs).not.toHaveBeenCalled();
  });
});
