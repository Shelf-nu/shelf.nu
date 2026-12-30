// @vitest-environment node
/**
 * The delayed mention email against a real database.
 *
 * Pins what only real row locks can show: two email jobs running at the same
 * moment never list the same mention, and several comments on one booking go
 * out as one email, after which the other comments' jobs send nothing.
 *
 * Runs in the database tests job with the other `test/db` suites
 * (`pnpm webapp:test:db`, `TEST_DATABASE_URL` naming a `_test` database).
 *
 * @see {@link file://../../app/modules/notification/mention-email.server.ts}
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { setUpNotificationTestWorld } from "./notification-fixtures";
import type { NotificationTestWorld } from "./notification-fixtures";
// Types only: imported inside `beforeAll`, once the URL points at the
// real database.
import type * as MentionEmail from "~/modules/notification/mention-email.server";
import type * as Service from "~/modules/notification/service.server";

// why: sending talks to the mail server; the emails handed to it are the
// assertion
vi.mock("~/emails/email.worker.server", () => ({
  triggerEmail: vi.fn(() => Promise.resolve()),
}));

// why: pg-boss is not started in tests
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: {
    mentionQueue: "mention-queue",
    mentionEmailQueue: "mention-email-queue",
  },
  scheduler: { send: vi.fn(), insert: vi.fn() },
}));

// why: keep expected log lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

describe("mention email (real database)", () => {
  let world: NotificationTestWorld;
  let mentionEmail: typeof MentionEmail;
  let service: typeof Service;
  let triggerEmail: ReturnType<typeof vi.fn>;

  /** A comment by the author that names `userId`. */
  async function commentFor(userId: string, content: string) {
    const note = await world.createComment(content);
    await world.db.$transaction((tx) =>
      service.createMentionNotifications(
        {
          organizationId: world.organizationId,
          authorUserId: world.users.author,
          mentionedUserIds: [userId],
          note,
        },
        tx
      )
    );
    return note;
  }

  beforeAll(async () => {
    world = await setUpNotificationTestWorld("email");
    mentionEmail = await import("~/modules/notification/mention-email.server");
    service = await import("~/modules/notification/service.server");
    triggerEmail = vi.mocked(
      (await import("~/emails/email.worker.server")).triggerEmail
    );
  }, 120_000);

  beforeEach(() => {
    triggerEmail.mockClear();
  });

  afterAll(async () => {
    await world?.cleanUp();
  }, 120_000);

  it("never emails one mention twice when two jobs run at once", async () => {
    const note = await commentFor(world.users.manager, "ZZ race comment");
    const job = {
      organizationId: world.organizationId,
      bookingNoteId: note.bookingNoteId,
    };

    const sent = await Promise.all([
      mentionEmail.deliverMentionEmail(job),
      mentionEmail.deliverMentionEmail(job),
      mentionEmail.deliverMentionEmail(job),
    ]);

    expect(sent.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(triggerEmail).toHaveBeenCalledTimes(1);
    const row = await world.db.notification.findFirst({
      where: { mention: { bookingNoteId: note.bookingNoteId } },
    });
    expect(row?.emailQueuedAt).not.toBeNull();
  });

  it("sends several comments on one booking as one email, and the later jobs send nothing", async () => {
    const first = await commentFor(world.users.admin, "ZZ first comment");
    const second = await commentFor(world.users.admin, "ZZ second comment");
    // As a role mention can leave it: the older comment's notification last.
    await world.db.notification.updateMany({
      where: { mention: { bookingNoteId: first.bookingNoteId } },
      data: { createdAt: new Date(Date.now() + 60_000) },
    });
    const job = (bookingNoteId: string) => ({
      organizationId: world.organizationId,
      bookingNoteId,
    });

    expect(
      await mentionEmail.deliverMentionEmail(job(first.bookingNoteId))
    ).toBe(1);
    expect(
      await mentionEmail.deliverMentionEmail(job(second.bookingNoteId))
    ).toBe(0);

    expect(triggerEmail).toHaveBeenCalledTimes(1);
    const [email] = triggerEmail.mock.calls[0];
    expect(email.text).toContain("ZZ first comment");
    expect(email.text).toContain("ZZ second comment");
    expect(email.text.indexOf("ZZ first comment")).toBeLessThan(
      email.text.indexOf("ZZ second comment")
    );
  });

  it("emails nobody who read the mention first", async () => {
    const note = await commentFor(world.users.manager, "ZZ read comment");
    await world.db.notification.updateMany({
      where: { mention: { bookingNoteId: note.bookingNoteId } },
      data: { readAt: new Date() },
    });

    expect(
      await mentionEmail.deliverMentionEmail({
        organizationId: world.organizationId,
        bookingNoteId: note.bookingNoteId,
      })
    ).toBe(0);
    expect(triggerEmail).not.toHaveBeenCalled();
  });
});
