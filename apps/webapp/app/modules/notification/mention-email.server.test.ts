/**
 * Tests for the delayed mention email job: what it sends, to whom, and when
 * it sends nothing.
 *
 * The job reads the rows as they are when it runs, so every case arranges
 * what the database holds at that moment and asserts on the email handed to
 * the mailer.
 *
 * @see {@link file://./mention-email.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { triggerEmail } from "~/emails/email.worker.server";
import * as digest from "~/emails/mention-digest";
import { HARDCODED_DEFAULT_PREFS } from "~/utils/date-format";
import { buildMentionTag } from "~/utils/mention-markdoc";
import { scheduler } from "~/utils/scheduler.server";
import {
  deliverMentionEmail,
  EMAIL_CLAIM_LEASE_MS,
  requeueOverdueMentionEmails,
} from "./mention-email.server";
import { checkNotificationDelivery } from "./service.server";

// @vitest-environment node

// why: no database in unit tests; each case sets what the queries return
vi.mock("~/database/db.server", () => ({
  db: {
    notification: { findMany: vi.fn(), updateMany: vi.fn() },
    user: { findUnique: vi.fn() },
    booking: { findFirst: vi.fn() },
    bookingNote: { findMany: vi.fn() },
  },
}));

// why: the mailer talks to SMTP; the payload handed to it is the assertion
vi.mock("~/emails/email.worker.server", () => ({ triggerEmail: vi.fn() }));

// why: the eligibility check is tested in service.server.test.ts; here each
// case sets its answer per row. The name helpers read the membership table,
// which this file does not model.
vi.mock("./service.server", () => ({
  MENTION_EMAIL_DELAY_SECONDS: 600,
  checkNotificationDelivery: vi.fn(),
  getMentionNames: vi.fn(() =>
    Promise.resolve({ "user-author": "Robin Example", "user-other": "Zoe" })
  ),
  getMentionNamesForNotes: vi.fn(() =>
    Promise.resolve({ "user-recipient": "Sam" })
  ),
  // The job's shape is tested in service.server.test.ts; here it carries
  // its arguments so the test can read what was queued.
  mentionEmailJob: vi.fn(
    (
      notificationId: string,
      job: object,
      _now: Date,
      options: { startAfter?: Date }
    ) => ({ notificationId, job, startAfter: options.startAfter })
  ),
}));

// why: queueing writes to pg-boss; the jobs handed to it are the assertion
vi.mock("~/utils/scheduler.server", () => ({
  scheduler: { insert: vi.fn() },
}));

// why: the recipient's date preferences come from the user table
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn(() =>
    Promise.resolve(HARDCODED_DEFAULT_PREFS)
  ),
}));

// why: keep the "sent" line out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const JOB = {
  kind: "mentionEmail" as const,
  organizationId: "org-1",
  recipientUserId: "user-recipient",
  bookingId: "booking-1",
};

/** When the mentions in these tests were written. */
const WRITTEN = new Date("2026-12-01T10:00:00.000Z");
/** When the job runs: ten minutes later, so a mention written then is due. */
const RUNS = new Date("2026-12-01T10:10:00.000Z");

/** An unread, unsent mention row on the booking. */
const row = (
  id: string,
  noteId: string,
  authorUserId = "user-author",
  createdAt = WRITTEN
) => ({
  id,
  organizationId: "org-1",
  recipientUserId: "user-recipient",
  actorUserId: authorUserId,
  createdAt,
  mention: { authorUserId, bookingId: "booking-1", bookingNoteId: noteId },
});

/** The database as the job finds it: `rows` unread, with their comments. */
function arrange(rows: ReturnType<typeof row>[]) {
  vi.mocked(db.notification.findMany).mockResolvedValue(rows as never);
  vi.mocked(db.notification.updateMany).mockResolvedValue({
    count: rows.length,
  });
  vi.mocked(db.user.findUnique).mockResolvedValue({
    email: "sam@example.com",
    firstName: "Sam",
    lastName: "Example",
    displayName: null,
  } as never);
  vi.mocked(db.booking.findFirst).mockResolvedValue({
    name: "ZZ Shoot day",
    organization: { name: "ZZ Workspace", customEmailFooter: null },
  } as never);
  vi.mocked(db.bookingNote.findMany).mockResolvedValue([
    {
      id: "note-1",
      content: `${buildMentionTag("user-recipient")} can you **check** this?`,
      type: "COMMENT",
    },
    {
      id: "note-2",
      content: `second one for ${buildMentionTag("user-recipient")}`,
      type: "COMMENT",
    },
  ] as never);
  vi.mocked(checkNotificationDelivery).mockResolvedValue({
    deliver: true,
    push: true,
    email: true,
  });
  vi.mocked(triggerEmail).mockResolvedValue(undefined);
}

/** The one email handed to the mailer. */
const sentEmail = () => vi.mocked(triggerEmail).mock.calls[0][0];

beforeEach(() => {
  vi.clearAllMocks();
});

describe("deliverMentionEmail", () => {
  it("reads only the recipient's unread, unsent mentions on that booking that the delivery job handled", async () => {
    arrange([]);

    await deliverMentionEmail(JOB, RUNS);

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          kind: "MENTION",
          organizationId: "org-1",
          recipientUserId: "user-recipient",
          readAt: null,
          emailSentAt: null,
          deliveryCheckedAt: { not: null },
          // Ten minutes before the job runs at 10:10.
          createdAt: { lte: new Date("2026-12-01T10:00:00.000Z") },
          mention: { bookingId: "booking-1" },
          // Free, or held past the lease by a job that died.
          OR: [
            { emailClaimedAt: null },
            { emailClaimedAt: { lt: new Date("2026-12-01T10:00:00.000Z") } },
          ],
        },
      })
    );
  });

  it("sends nothing when every mention was read in the meantime", async () => {
    // A read row no longer matches `readAt: null`, so the read returns none.
    arrange([]);

    await deliverMentionEmail(JOB, RUNS);

    expect(triggerEmail).not.toHaveBeenCalled();
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it("sends one email that lists every unread mention as plain text", async () => {
    arrange([row("n-1", "note-1"), row("n-2", "note-2", "user-other")]);

    await deliverMentionEmail(JOB, RUNS);

    expect(triggerEmail).toHaveBeenCalledTimes(1);
    const email = sentEmail();
    expect(email.to).toBe("sam@example.com");
    expect(email.subject).toBe(
      "💬 You were mentioned (ZZ Shoot day) - shelf.nu"
    );
    expect(email.text).toContain("You were mentioned in 2 comments");
    expect(email.text).toContain("Robin Example:\n@Sam can you check this?");
    expect(email.text).toContain("Zoe:\nsecond one for @Sam");
    // Plain text: no Markdoc tag and no markdown survives.
    expect(email.text).not.toContain("{%");
    expect(email.text).not.toContain("**");
    expect(email.html).not.toContain("{%");
  });

  it("links to each comment on the booking's activity, with the workspace in the link", async () => {
    arrange([row("n-1", "note-1"), row("n-2", "note-2", "user-other")]);

    await deliverMentionEmail(JOB, RUNS);

    for (const noteId of ["note-1", "note-2"]) {
      const url = `http://localhost:3000/bookings/booking-1/activity?comment=${noteId}&orgId=org-1`;
      expect(sentEmail().text).toContain(url);
      expect(sentEmail().html).toContain(url.replace("&", "&amp;"));
    }
  });

  it("claims the rows with a lease, sends, and only then stamps emailSentAt on exactly those rows", async () => {
    arrange([row("n-1", "note-1"), row("n-2", "note-2")]);
    const order: string[] = [];
    vi.mocked(db.notification.updateMany).mockImplementation(((args: {
      data: Record<string, unknown>;
    }) => {
      order.push(Object.keys(args.data)[0]);
      return Promise.resolve({ count: 2 });
    }) as never);
    vi.mocked(triggerEmail).mockImplementation(() => {
      order.push("send");
      return Promise.resolve();
    });

    await deliverMentionEmail(JOB, RUNS);

    expect(order).toEqual(["emailClaimedAt", "send", "emailSentAt"]);
    const [claim, stamp] = vi
      .mocked(db.notification.updateMany)
      .mock.calls.map(([args]) => args);
    expect(claim.where).toEqual(
      expect.objectContaining({
        id: { in: ["n-1", "n-2"] },
        readAt: null,
        emailSentAt: null,
      })
    );
    expect(stamp).toEqual({
      where: {
        id: { in: ["n-1", "n-2"] },
        organizationId: "org-1",
        emailClaimedAt: claim.data.emailClaimedAt,
      },
      data: { emailSentAt: expect.any(Date) },
    });
  });

  it("leaves out a row whose recipient is no longer told or switched the email off", async () => {
    arrange([
      row("n-gone", "note-1"),
      row("n-off", "note-1"),
      row("n-ok", "note-2"),
    ]);
    vi.mocked(checkNotificationDelivery)
      .mockResolvedValueOnce({ deliver: false, reason: "notEligible" })
      .mockResolvedValueOnce({ deliver: true, push: true, email: false });
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });

    await deliverMentionEmail(JOB, RUNS);

    expect(sentEmail().text).toContain("You were mentioned in a comment");
    expect(sentEmail().text).toContain("second one for @Sam");
    expect(sentEmail().text).not.toContain("can you check this?");
    // The two left out have their email step closed, so no sweep picks
    // them up again; only the third is claimed for the email.
    expect(vi.mocked(db.notification.updateMany).mock.calls[0][0]).toEqual({
      where: expect.objectContaining({
        id: { in: ["n-gone", "n-off"] },
        emailSentAt: null,
      }),
      data: { emailSentAt: expect.any(Date) },
    });
    expect(
      vi.mocked(db.notification.updateMany).mock.calls[1][0].where
    ).toEqual(expect.objectContaining({ id: { in: ["n-ok"] } }));
  });

  it("sends nothing when no row is left after the checks", async () => {
    arrange([row("n-1", "note-1")]);
    vi.mocked(checkNotificationDelivery).mockResolvedValue({
      deliver: true,
      push: true,
      email: false,
    });

    await deliverMentionEmail(JOB, RUNS);

    expect(triggerEmail).not.toHaveBeenCalled();
    // Only the email step is closed; nothing is claimed.
    expect(db.notification.updateMany).toHaveBeenCalledTimes(1);
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: { in: ["n-1"] } }),
      data: { emailSentAt: expect.any(Date) },
    });
  });

  it("sends nothing when another run already claimed the rows", async () => {
    arrange([row("n-1", "note-1")]);
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 0 });

    await deliverMentionEmail(JOB, RUNS);

    expect(triggerEmail).not.toHaveBeenCalled();
  });

  it("releases the rows and rejects when the email could not be sent, so the job's retry sends it", async () => {
    arrange([row("n-1", "note-1")]);
    vi.mocked(triggerEmail).mockRejectedValue(new Error("smtp down"));

    await expect(deliverMentionEmail(JOB, RUNS)).rejects.toThrow(
      "A mention email could not be sent."
    );

    // The claim is released and nothing is stamped as sent.
    expect(db.notification.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: { in: ["n-1"] },
        organizationId: "org-1",
        emailClaimedAt: expect.any(Date),
      },
      data: { emailClaimedAt: null },
    });
    expect(
      vi
        .mocked(db.notification.updateMany)
        .mock.calls.some(([args]) => "emailSentAt" in args.data)
    ).toBe(false);
  });

  it("claims no row when the email cannot be rendered", async () => {
    arrange([row("n-1", "note-1")]);
    const html = vi
      .spyOn(digest, "mentionEmailHtml")
      .mockRejectedValue(new Error("render failed"));

    await expect(deliverMentionEmail(JOB, RUNS)).rejects.toThrow(
      "render failed"
    );

    expect(db.notification.updateMany).not.toHaveBeenCalled();
    expect(triggerEmail).not.toHaveBeenCalled();
    html.mockRestore();
  });
});

describe("requeueOverdueMentionEmails", () => {
  const NOW = new Date("2026-12-10T12:00:00Z");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("queues an email job, to run at once, for each overdue row", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([
      {
        id: "n-late",
        organizationId: "org-1",
        recipientUserId: "user-recipient",
        mention: { bookingId: "booking-1" },
      },
    ] as never);

    const queued = await requeueOverdueMentionEmails(NOW);

    expect(queued).toBe(1);
    expect(scheduler.insert).toHaveBeenCalledWith([
      {
        notificationId: "n-late",
        job: {
          organizationId: "org-1",
          recipientUserId: "user-recipient",
          bookingId: "booking-1",
        },
        startAfter: NOW,
      },
    ]);
  });

  it("only reads rows that are unread, unsent, delivered, late and not held by a live claim", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([]);

    await requeueOverdueMentionEmails(NOW);

    const where = vi.mocked(db.notification.findMany).mock.calls[0][0]
      ?.where as Record<string, unknown>;
    expect(where).toMatchObject({
      readAt: null,
      emailSentAt: null,
      deliveryCheckedAt: { not: null },
      OR: [
        { emailClaimedAt: null },
        {
          emailClaimedAt: {
            lt: new Date(NOW.getTime() - EMAIL_CLAIM_LEASE_MS),
          },
        },
      ],
    });
    // Late means past the delay and the time its own job may take to retry.
    const createdBefore = (where.createdAt as { lt: Date }).lt;
    expect(createdBefore.getTime()).toBeLessThan(
      NOW.getTime() - 10 * 60 * 1000
    );
    expect(scheduler.insert).not.toHaveBeenCalled();
  });
});
