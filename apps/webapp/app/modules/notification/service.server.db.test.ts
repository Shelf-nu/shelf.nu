// @vitest-environment node
/**
 * The notification service against a real database.
 *
 * Covers the guarantees the service leaves to the database and the unit tests
 * cannot show with a mocked client: a repeated mention is a no-op, a row
 * already handled is not handed out again, a deleted comment takes its
 * mentions and notifications with it, the hourly mention limit survives a
 * deleted comment, and the reconcile (run at boot and from the sweep) reads
 * every waiting row while a worker stamps rows behind it.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `NOTIFICATION_TEST_DATABASE_URL` is set. It creates its own users,
 * workspace and booking and deletes them at the end:
 *
 *   NOTIFICATION_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/notification/service.server.db.test.ts
 *
 * @see {@link file://./service.server.ts}
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as Scheduler from "~/utils/scheduler.server";
import type * as Service from "./service.server";

// why: pg-boss is not started in tests; the queue write is observed instead
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: { notificationQueue: "notification-queue" },
  scheduler: { send: vi.fn(), insert: vi.fn() },
}));

// why: keep the expected "skipped" lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const DATABASE_URL = process.env.NOTIFICATION_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)("notification service (real database)", () => {
  let db: typeof DbModule.db;
  let service: typeof Service;
  let scheduler: (typeof Scheduler)["scheduler"];

  const stamp = Date.now().toString(36);
  const users = { author: "", admin: "", manager: "", outsider: "" };
  let organizationId = "";
  let bookingId = "";

  async function createUser(key: keyof typeof users) {
    const user = await db.user.create({
      data: {
        email: `zz-notification-${key}-${stamp}@example.com`,
        firstName: `ZZ ${key}`,
        lastName: "Test",
      },
    });
    users[key] = user.id;
  }

  /** A comment on the test booking, as a note ref. */
  async function createComment() {
    const note = await db.bookingNote.create({
      data: {
        content: "ZZ test comment",
        type: "COMMENT",
        userId: users.author,
        bookingId,
      },
    });
    return { bookingNoteId: note.id, bookingId };
  }

  function mention(
    note: { bookingNoteId: string; bookingId: string },
    mentionedUserIds: string[]
  ) {
    return db.$transaction((tx) =>
      service.createMentionNotifications(
        {
          organizationId,
          authorUserId: users.author,
          mentionedUserIds,
          note,
        },
        tx
      )
    );
  }

  const rowsFor = (bookingNoteId: string) =>
    Promise.all([
      db.mention.findMany({ where: { bookingNoteId } }),
      db.notification.findMany({ where: { mention: { bookingNoteId } } }),
    ]);

  beforeAll(async () => {
    // The test environment points Prisma at a placeholder; the client is
    // built on first import, so switch the URL before importing anything.
    process.env.DATABASE_URL = DATABASE_URL ?? "";
    process.env.DIRECT_URL = DATABASE_URL ?? "";
    delete (globalThis as { __db__?: unknown }).__db__;

    ({ db } = await import("~/database/db.server"));
    ({ scheduler } = await import("~/utils/scheduler.server"));
    service = await import("./service.server");

    await createUser("author");
    await createUser("admin");
    await createUser("manager");
    await createUser("outsider");

    const organization = await db.organization.create({
      data: {
        name: `ZZ Notifications ${stamp}`,
        userId: users.author,
        type: "TEAM",
      },
    });
    organizationId = organization.id;

    await db.userOrganization.createMany({
      data: [
        { userId: users.author, organizationId, roles: ["OWNER"] },
        { userId: users.admin, organizationId, roles: ["ADMIN"] },
        { userId: users.manager, organizationId, roles: ["MANAGER"] },
      ],
      skipDuplicates: true,
    });

    const booking = await db.booking.create({
      data: {
        name: `ZZ Notification booking ${stamp}`,
        status: "RESERVED",
        creatorId: users.author,
        organizationId,
        from: new Date("2030-01-01T09:00:00Z"),
        to: new Date("2030-01-02T09:00:00Z"),
      },
    });
    bookingId = booking.id;
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    if (organizationId) {
      await db.organization.delete({ where: { id: organizationId } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${organizationId}_asset_sequence"`
      );
    }
    await db.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await db.$disconnect();
  }, 120_000);

  it("pages the reconcile over an index on id", async () => {
    const indexes = await db.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE indexname = 'Notification_delivery_unchecked_idx'
    `;

    expect(indexes).toHaveLength(1);
    expect(indexes[0].indexdef).toMatch(
      /\(id\) WHERE \("deliveryCheckedAt" IS NULL\)/
    );
  });

  it("writes one mention and one notification per member, and none for the author or an outsider", async () => {
    const note = await createComment();

    const pending = await mention(note, [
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
    expect([...pending].sort()).toEqual(
      notifications.map((row) => row.id).sort()
    );
  });

  it("is a no-op for a person already mentioned in the comment", async () => {
    const note = await createComment();
    const first = await mention(note, [users.admin]);
    const [mentionsBefore, notificationsBefore] = await rowsFor(
      note.bookingNoteId
    );

    // The same person again, plus one new person.
    const second = await mention(note, [users.admin, users.manager]);

    const [mentions, notifications] = await rowsFor(note.bookingNoteId);
    expect(mentions).toHaveLength(2);
    expect(notifications).toHaveLength(2);
    // The first person's rows are the same rows, not replacements.
    expect(mentions.map((row) => row.id)).toContain(mentionsBefore[0].id);
    expect(notifications.map((row) => row.id)).toContain(
      notificationsBefore[0].id
    );
    expect(second).toEqual(expect.arrayContaining(first));
  });

  it("hands out no pending id for a row whose delivery job already ran", async () => {
    const note = await createComment();
    const [notificationId] = await mention(note, [users.admin]);

    await service.deliverNotification({ notificationId });
    const again = await mention(note, [users.admin]);

    expect(again).toEqual([]);
    const [, notifications] = await rowsFor(note.bookingNoteId);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].deliveryCheckedAt).not.toBeNull();
    // Delivered to a member who may read the booking: it stays unread.
    expect(notifications[0].readAt).toBeNull();
  });

  it("marks a row read when its recipient has left, so it cannot count as unread", async () => {
    const note = await createComment();
    const [notificationId] = await mention(note, [users.manager]);
    const membership = { userId: users.manager, organizationId };
    await db.userOrganization.deleteMany({ where: membership });

    try {
      await service.deliverNotification({ notificationId });

      const [, notifications] = await rowsFor(note.bookingNoteId);
      expect(notifications[0].deliveryCheckedAt).not.toBeNull();
      expect(notifications[0].readAt).not.toBeNull();
    } finally {
      await db.userOrganization.create({
        data: { ...membership, roles: ["MANAGER"] },
      });
    }

    const unread = await db.notification.count({
      where: { id: notificationId, organizationId, readAt: null },
    });
    expect(unread).toBe(0);
  });

  it("removes mentions and notifications with their comment", async () => {
    const note = await createComment();
    await mention(note, [users.admin, users.manager]);

    await db.bookingNote.delete({ where: { id: note.bookingNoteId } });

    const [mentions, notifications] = await rowsFor(note.bookingNoteId);
    expect(mentions).toEqual([]);
    expect(notifications).toEqual([]);
  });

  it("keeps counting toward the hourly limit after the mentioning comments are deleted", async () => {
    const pair = { actorUserId: users.author, recipientUserId: users.manager };
    await db.mentionRateLimit.deleteMany({ where: pair });

    // The limit's worth of mentions, each in its own comment, all delivered.
    for (
      let index = 0;
      index < service.MENTION_RATE_LIMIT_PER_HOUR;
      index += 1
    ) {
      const note = await createComment();
      const [notificationId] = await mention(note, [users.manager]);
      await service.deliverNotification({ notificationId });
      // Deleting the comment takes its mention and notification with it.
      await db.bookingNote.delete({ where: { id: note.bookingNoteId } });
    }

    const note = await createComment();
    const [notificationId] = await mention(note, [users.manager]);
    await service.deliverNotification({ notificationId });

    const row = await db.notification.findFirstOrThrow({
      where: { id: notificationId, organizationId },
    });
    // Past the limit: still an unread inbox row, its email step closed.
    expect(row.deliveryCheckedAt).not.toBeNull();
    expect(row.readAt).toBeNull();
    expect(row.emailSentAt).not.toBeNull();
    const counter = await db.mentionRateLimit.findUniqueOrThrow({
      where: { actorUserId_recipientUserId: pair },
    });
    expect(counter.count).toBe(service.MENTION_RATE_LIMIT_PER_HOUR + 1);
  }, 120_000);

  it("queues every waiting row in one reconcile while a worker stamps rows behind it", async () => {
    const waiting: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const note = await createComment();
      waiting.push(...(await mention(note, [users.admin, users.manager])));
    }
    expect(waiting).toHaveLength(6);

    // The worker handles each delivery job at once: its rows are stamped
    // right away. Email jobs the delivery queues are not run here.
    const queued: string[] = [];
    vi.mocked(scheduler.insert).mockImplementation((async (
      jobs: { data: { kind: string; notificationIds?: string[] } }[]
    ) => {
      for (const { data } of jobs) {
        if (data.kind !== "notificationBatch" || !data.notificationIds)
          continue;
        queued.push(...data.notificationIds);
        const ours = data.notificationIds.filter((id) => waiting.includes(id));
        if (ours.length > 0) await service.deliverNotifications(ours);
      }
    }) as never);

    await service.reconcileUnqueuedNotifications();

    expect(queued).toEqual(expect.arrayContaining(waiting));
    const left = await db.notification.count({
      where: { id: { in: waiting }, organizationId, deliveryCheckedAt: null },
    });
    expect(left).toBe(0);
  });
});
