// @vitest-environment node
/**
 * The role mention fan-out against a real database.
 *
 * Pins what only the real unique index can show: a fan-out run twice inserts
 * nothing new and announces nobody the second time, a person named in the
 * comment and reached through the role gets one row (the named one), and a
 * deleted comment ends the job.
 *
 * Runs in the database tests job with the other `test/db` suites
 * (`pnpm webapp:test:db`, `TEST_DATABASE_URL` naming a `_test` database).
 *
 * @see {@link file://../../app/modules/notification/fan-out.server.ts}
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setUpNotificationTestWorld } from "./notification-fixtures";
import type { NotificationTestWorld } from "./notification-fixtures";
// Types only: imported inside `beforeAll`, once the URL points at the
// real database.
import type * as FanOut from "~/modules/notification/fan-out.server";
import type * as Service from "~/modules/notification/service.server";

// why: pg-boss is not started in tests; the queue writes are observed
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: {
    mentionQueue: "mention-queue",
    mentionEmailQueue: "mention-email-queue",
    pushQueue: "push-queue",
  },
  scheduler: { send: vi.fn(), insert: vi.fn() },
}));

// why: the push is queued through pg-boss; who it goes to is the assertion
vi.mock("~/modules/push/service.server", () => ({ sendPush: vi.fn() }));

// why: keep expected log lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

describe("role mention fan-out (real database)", () => {
  let world: NotificationTestWorld;
  let fanOut: typeof FanOut;
  let service: typeof Service;
  let sendPush: ReturnType<typeof vi.fn>;

  /** A comment that mentions Base users, with its `RoleMention` row. */
  async function baseUsersComment(namedUserIds: string[] = []) {
    const note = await world.createComment();
    const [roleMention] = await world.db.$transaction(async (tx) => {
      if (namedUserIds.length > 0) {
        await service.createMentionNotifications(
          {
            organizationId: world.organizationId,
            authorUserId: world.users.author,
            mentionedUserIds: namedUserIds,
            note,
          },
          tx
        );
      }
      return service.createRoleMentions(
        {
          organizationId: world.organizationId,
          authorUserId: world.users.author,
          roles: ["BASE"],
          note,
        },
        tx
      );
    });
    return { note, roleMentionId: roleMention.id };
  }

  beforeAll(async () => {
    world = await setUpNotificationTestWorld("fanout");
    // Base users see every booking, so both may read this one.
    await world.db.organization.update({
      where: { id: world.organizationId },
      data: { baseUserCanSeeBookings: true },
    });
    fanOut = await import("~/modules/notification/fan-out.server");
    service = await import("~/modules/notification/service.server");
    sendPush = vi.mocked(
      (await import("~/modules/push/service.server")).sendPush
    );
  }, 120_000);

  afterAll(async () => {
    await world?.cleanUp();
  }, 120_000);

  it("writes each Base user once, and nothing on a second run", async () => {
    const { note, roleMentionId } = await baseUsersComment();
    const job = {
      roleMentionId,
      organizationId: world.organizationId,
      bookingNoteId: note.bookingNoteId,
    };
    sendPush.mockClear();

    expect(await fanOut.fanOutRoleMention(job)).toBe(2);
    expect(await fanOut.fanOutRoleMention(job)).toBe(0);

    const mentions = await world.db.mention.findMany({
      where: { bookingNoteId: note.bookingNoteId },
    });
    expect(mentions.map((row) => row.mentionedUserId).sort()).toEqual(
      [world.users.base, world.users.base2].sort()
    );
    expect(mentions.every((row) => row.viaRole === "BASE")).toBe(true);
    const notifications = await world.db.notification.count({
      where: { mention: { bookingNoteId: note.bookingNoteId } },
    });
    expect(notifications).toBe(2);
    // One push, on the first run only.
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect([...sendPush.mock.calls[0][0].userIds].sort()).toEqual(
      [world.users.base, world.users.base2].sort()
    );
  });

  it("keeps the named mention of a person also reached through the role", async () => {
    const { note, roleMentionId } = await baseUsersComment([world.users.base]);

    await fanOut.fanOutRoleMention({
      roleMentionId,
      organizationId: world.organizationId,
      bookingNoteId: note.bookingNoteId,
    });

    const mentions = await world.db.mention.findMany({
      where: { bookingNoteId: note.bookingNoteId },
      orderBy: { mentionedUserId: "asc" },
    });
    const named = mentions.find(
      (row) => row.mentionedUserId === world.users.base
    );
    expect(mentions).toHaveLength(2);
    expect(named?.viaRole).toBeNull();
    const notifications = await world.db.notification.count({
      where: {
        recipientUserId: world.users.base,
        mention: { bookingNoteId: note.bookingNoteId },
      },
    });
    expect(notifications).toBe(1);
  });

  it("stops when the comment was deleted", async () => {
    const { note, roleMentionId } = await baseUsersComment();
    await world.db.bookingNote.delete({ where: { id: note.bookingNoteId } });

    expect(
      await fanOut.fanOutRoleMention({
        roleMentionId,
        organizationId: world.organizationId,
        bookingNoteId: note.bookingNoteId,
      })
    ).toBe(0);
  });
});
