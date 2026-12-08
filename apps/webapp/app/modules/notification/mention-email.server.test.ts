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
import { sendEmailAndWait } from "~/emails/mail.server";
import { HARDCODED_DEFAULT_PREFS } from "~/utils/date-format";
import { buildMentionTag } from "~/utils/mention-markdoc";
import { deliverMentionEmail } from "./mention-email.server";
import {
  checkNotificationDelivery,
  isOverMentionRateLimit,
} from "./service.server";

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
vi.mock("~/emails/mail.server", () => ({ sendEmailAndWait: vi.fn() }));

// why: the eligibility check and the hourly limit are tested in
// service.server.test.ts; here each case sets their answer per row. The name
// helpers read the membership table, which this file does not model.
vi.mock("./service.server", () => ({
  checkNotificationDelivery: vi.fn(),
  isOverMentionRateLimit: vi.fn(),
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

/** An unread, unsent mention row on the booking. */
const row = (id: string, noteId: string, authorUserId = "user-author") => ({
  id,
  organizationId: "org-1",
  recipientUserId: "user-recipient",
  actorUserId: authorUserId,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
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
    },
    {
      id: "note-2",
      content: `second one for ${buildMentionTag("user-recipient")}`,
    },
  ] as never);
  vi.mocked(checkNotificationDelivery).mockResolvedValue({
    deliver: true,
    push: true,
    email: true,
  });
  vi.mocked(isOverMentionRateLimit).mockResolvedValue(false);
  vi.mocked(sendEmailAndWait).mockResolvedValue(true);
}

/** The one email handed to the mailer. */
const sentEmail = () => vi.mocked(sendEmailAndWait).mock.calls[0][0];

beforeEach(() => {
  vi.clearAllMocks();
});

describe("deliverMentionEmail", () => {
  it("reads only the recipient's unread, unsent mentions on that booking", async () => {
    arrange([]);

    await deliverMentionEmail(JOB);

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          kind: "MENTION",
          organizationId: "org-1",
          recipientUserId: "user-recipient",
          readAt: null,
          emailSentAt: null,
          mention: { bookingId: "booking-1" },
        },
      })
    );
  });

  it("sends nothing when every mention was read in the meantime", async () => {
    // A read row no longer matches `readAt: null`, so the read returns none.
    arrange([]);

    await deliverMentionEmail(JOB);

    expect(sendEmailAndWait).not.toHaveBeenCalled();
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it("sends one email that lists every unread mention as plain text", async () => {
    arrange([row("n-1", "note-1"), row("n-2", "note-2", "user-other")]);

    await deliverMentionEmail(JOB);

    expect(sendEmailAndWait).toHaveBeenCalledTimes(1);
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

  it("links to the booking's activity with the workspace in the link", async () => {
    arrange([row("n-1", "note-1")]);

    await deliverMentionEmail(JOB);

    const url = "http://localhost:3000/bookings/booking-1/activity?orgId=org-1";
    expect(sentEmail().text).toContain(url);
    expect(sentEmail().html).toContain(url.replace("&", "&amp;"));
  });

  it("stamps emailSentAt on exactly the rows the email covers", async () => {
    arrange([row("n-1", "note-1"), row("n-2", "note-2")]);

    await deliverMentionEmail(JOB);

    expect(db.notification.updateMany).toHaveBeenCalledTimes(1);
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["n-1", "n-2"] },
        organizationId: "org-1",
        readAt: null,
        emailSentAt: null,
      },
      data: { emailSentAt: expect.any(Date) },
    });
  });

  it("leaves out a row whose recipient is no longer told, switched the email off, or is past the hourly limit", async () => {
    arrange([
      row("n-gone", "note-1"),
      row("n-off", "note-1"),
      row("n-limit", "note-1"),
      row("n-ok", "note-2"),
    ]);
    vi.mocked(checkNotificationDelivery)
      .mockResolvedValueOnce({ deliver: false, reason: "notEligible" })
      .mockResolvedValueOnce({ deliver: true, push: true, email: false });
    vi.mocked(isOverMentionRateLimit).mockImplementation((notification) =>
      Promise.resolve(notification.id === "n-limit")
    );
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });

    await deliverMentionEmail(JOB);

    expect(sentEmail().text).toContain("You were mentioned in a comment");
    expect(sentEmail().text).toContain("second one for @Sam");
    expect(sentEmail().text).not.toContain("can you check this?");
    expect(
      vi.mocked(db.notification.updateMany).mock.calls[0][0].where
    ).toEqual(expect.objectContaining({ id: { in: ["n-ok"] } }));
  });

  it("sends nothing when no row is left after the checks", async () => {
    arrange([row("n-1", "note-1")]);
    vi.mocked(checkNotificationDelivery).mockResolvedValue({
      deliver: true,
      push: true,
      email: false,
    });

    await deliverMentionEmail(JOB);

    expect(sendEmailAndWait).not.toHaveBeenCalled();
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it("sends nothing when another run already claimed the rows", async () => {
    arrange([row("n-1", "note-1")]);
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 0 });

    await deliverMentionEmail(JOB);

    expect(sendEmailAndWait).not.toHaveBeenCalled();
  });

  it("releases the rows and rejects when the email could be neither sent nor queued", async () => {
    arrange([row("n-1", "note-1")]);
    vi.mocked(sendEmailAndWait).mockResolvedValue(false);

    await expect(deliverMentionEmail(JOB)).rejects.toThrow(
      "A mention email could be neither sent nor queued."
    );

    expect(db.notification.updateMany).toHaveBeenLastCalledWith({
      where: { id: { in: ["n-1"] }, organizationId: "org-1" },
      data: { emailSentAt: null },
    });
  });
});
