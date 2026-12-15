// @vitest-environment node
/**
 * The notification service against a real database.
 *
 * Covers what the service leaves to the database and a mocked client cannot
 * show: a repeated mention is a no-op, a comment takes its mentions, role
 * mentions and notifications with it, a role is stored once per comment, and
 * the one migration created what it promises and nothing it dropped.
 *
 * Skipped unless `NOTIFICATION_TEST_DATABASE_URL` points at a database with
 * every migration applied (see `apps/docs/mentions.md`). It builds its own
 * workspace and deletes it at the end.
 *
 * @see {@link file://./service.server.ts}
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  NOTIFICATION_TEST_DATABASE_URL,
  setUpNotificationTestWorld,
} from "@helpers/notification-test-database";
import type { NotificationTestWorld } from "@helpers/notification-test-database";
// Types only: the module is imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as Service from "./service.server";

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
  "notification service (real database)",
  () => {
    let world: NotificationTestWorld;
    let service: typeof Service;

    function mention(
      note: { bookingNoteId: string; bookingId: string },
      mentionedUserIds: string[]
    ) {
      return world.db.$transaction((tx) =>
        service.createMentionNotifications(
          {
            organizationId: world.organizationId,
            authorUserId: world.users.author,
            mentionedUserIds,
            note,
          },
          tx
        )
      );
    }

    const rowsFor = (bookingNoteId: string) =>
      Promise.all([
        world.db.mention.findMany({ where: { bookingNoteId } }),
        world.db.notification.findMany({
          where: { mention: { bookingNoteId } },
        }),
        world.db.roleMention.findMany({ where: { bookingNoteId } }),
      ]);

    beforeAll(async () => {
      world = await setUpNotificationTestWorld("service");
      service = await import("./service.server");
    }, 120_000);

    afterAll(async () => {
      await world?.cleanUp();
    }, 120_000);

    it("has the unread index and none of the removed delivery columns", async () => {
      const indexes = await world.db.$queryRaw<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = current_schema()
          AND indexname IN (
          'Notification_unread_idx',
          'Notification_delivery_unchecked_idx',
          'RoleMention_bookingNoteId_role_key'
        )
        ORDER BY indexname
      `;
      expect(indexes.map(({ indexname }) => indexname)).toEqual([
        "Notification_unread_idx",
        "RoleMention_bookingNoteId_role_key",
      ]);
      const columns = await world.db.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'Notification'
          AND column_name IN ('deliveryCheckedAt', 'emailClaimedAt')
      `;
      expect(columns).toEqual([]);
      const tables = await world.db.$queryRaw<{ table_name: string }[]>`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema()
          AND table_name = 'MentionRateLimit'
      `;
      expect(tables).toEqual([]);
    });

    it("writes one mention and one notification per member, and none for the author or an outsider", async () => {
      const note = await world.createComment();
      const { users } = world;

      const written = await mention(note, [
        users.admin,
        users.manager,
        users.author,
        users.outsider,
      ]);

      const [mentions, notifications] = await rowsFor(note.bookingNoteId);
      expect(mentions.map((row) => row.mentionedUserId).sort()).toEqual(
        [users.admin, users.manager].sort()
      );
      expect(notifications.map((row) => row.recipientUserId).sort()).toEqual(
        [users.admin, users.manager].sort()
      );
      expect([...written].sort()).toEqual([users.admin, users.manager].sort());
    });

    it("is a no-op for a person already mentioned in the comment", async () => {
      const note = await world.createComment();
      const { users } = world;
      await mention(note, [users.admin]);
      const [before] = await rowsFor(note.bookingNoteId);

      const second = await mention(note, [users.admin, users.manager]);

      const [mentions, notifications] = await rowsFor(note.bookingNoteId);
      expect(mentions).toHaveLength(2);
      expect(notifications).toHaveLength(2);
      expect(mentions.map((row) => row.id)).toContain(before[0].id);
      // Only the new person is reported, so only they are announced.
      expect(second).toEqual([users.manager]);
    });

    it("stores a role once per comment", async () => {
      const note = await world.createComment();
      const write = () =>
        world.db.$transaction((tx) =>
          service.createRoleMentions(
            {
              organizationId: world.organizationId,
              authorUserId: world.users.author,
              roles: ["BASE"],
              note,
            },
            tx
          )
        );

      expect(await write()).toHaveLength(1);
      expect(await write()).toEqual([]);
      const [, , roleMentions] = await rowsFor(note.bookingNoteId);
      expect(roleMentions).toHaveLength(1);
    });

    it("removes mentions, role mentions and notifications with their comment", async () => {
      const note = await world.createComment();
      await mention(note, [world.users.admin, world.users.manager]);
      await world.db.$transaction((tx) =>
        service.createRoleMentions(
          {
            organizationId: world.organizationId,
            authorUserId: world.users.author,
            roles: ["BASE"],
            note,
          },
          tx
        )
      );
      // Read by id afterwards: a notification left behind by a missing
      // cascade would no longer be reachable through its deleted mention.
      const [, written] = await rowsFor(note.bookingNoteId);
      const notificationIds = written.map(({ id }) => id);
      expect(notificationIds).toHaveLength(2);

      await world.db.bookingNote.delete({ where: { id: note.bookingNoteId } });

      const [mentions, , roleMentions] = await rowsFor(note.bookingNoteId);
      expect(mentions).toEqual([]);
      expect(
        await world.db.notification.findMany({
          where: { id: { in: notificationIds } },
        })
      ).toEqual([]);
      expect(roleMentions).toEqual([]);
    });
  }
);
