// @vitest-environment node
/**
 * The delayed mention email against a real database.
 *
 * Pins what only real row locks can show: two email jobs running at the same
 * moment never list the same mention, and several comments on one booking go
 * out as one email, after which the other comments' jobs send nothing.
 *
 * Skipped unless `NOTIFICATION_TEST_DATABASE_URL` points at a database with
 * every migration applied (see `apps/docs/mentions.md`).
 *
 * @see {@link file://./mention-email.server.ts}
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
import {
  NOTIFICATION_TEST_DATABASE_URL,
  setUpNotificationTestWorld,
} from "@helpers/notification-test-database";
import type { NotificationTestWorld } from "@helpers/notification-test-database";
// Types only: imported inside `beforeAll`, once the URL points at the
// real database.
import type * as MentionEmail from "./mention-email.server";
import type * as Service from "./service.server";

// why: queueing writes to pg-boss; the emails handed to the queue are the
// assertion
vi.mock("~/emails/mail.server", () => ({
  queueEmail: vi.fn(() => Promise.resolve(true)),
}));

// why: pg-boss is not started in tests
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: { mentionQueue: "mention-queue" },
  scheduler: { send: vi.fn(), insert: vi.fn() },
}));

// why: keep expected log lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

describe.skipIf(!NOTIFICATION_TEST_DATABASE_URL)(
  "mention email (real database)",
  () => {
    let world: NotificationTestWorld;
    let mentionEmail: typeof MentionEmail;
    let service: typeof Service;
    let queueEmail: ReturnType<typeof vi.fn>;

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
      mentionEmail = await import("./mention-email.server");
      service = await import("./service.server");
      queueEmail = vi.mocked((await import("~/emails/mail.server")).queueEmail);
    }, 120_000);

    beforeEach(() => {
      queueEmail.mockClear();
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
      expect(queueEmail).toHaveBeenCalledTimes(1);
      const row = await world.db.notification.findFirst({
        where: { mention: { bookingNoteId: note.bookingNoteId } },
      });
      expect(row?.emailQueuedAt).not.toBeNull();
    });

    it("sends several comments on one booking as one email, and the later jobs send nothing", async () => {
      const first = await commentFor(world.users.admin, "ZZ first comment");
      const second = await commentFor(world.users.admin, "ZZ second comment");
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

      expect(queueEmail).toHaveBeenCalledTimes(1);
      const [email] = queueEmail.mock.calls[0];
      expect(email.text).toContain("ZZ first comment");
      expect(email.text).toContain("ZZ second comment");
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
      expect(queueEmail).not.toHaveBeenCalled();
    });
  }
);
