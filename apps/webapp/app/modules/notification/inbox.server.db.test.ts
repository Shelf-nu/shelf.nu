// @vitest-environment node
/**
 * The notification inbox against a real database.
 *
 * Proves the scoping the unit tests can only assert as query shapes: another
 * person's rows and another workspace's rows are never listed, counted or
 * marked; a workspace the reader left shows nothing; the excerpt goes away
 * once the reader may no longer read the booking's activity; pages never
 * repeat or skip a row, even when rows share a timestamp.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `NOTIFICATION_TEST_DATABASE_URL` is set. It creates its own users,
 * workspaces and bookings and deletes them at the end:
 *
 *   NOTIFICATION_TEST_DATABASE_URL="$DIRECT_URL" \
 *     pnpm webapp:test -- --run app/modules/notification/inbox.server.db.test.ts
 *
 * @see {@link file://./inbox.server.ts}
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
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as Inbox from "./inbox.server";
import type * as Service from "./service.server";

// why: pg-boss is not started in tests
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: { mentionQueue: "mention-queue" },
  scheduler: { send: vi.fn() },
}));

// why: the publish goes to the cross-machine bus; which person and workspace
// are told is asserted here
vi.mock("./live-update.server", () => ({
  publishNotificationsChanged: vi.fn(),
  publishNotificationsChangedToMany: vi.fn(),
}));

const DATABASE_URL = process.env.NOTIFICATION_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)("notification inbox (real database)", () => {
  let db: typeof DbModule.db;
  let inbox: typeof Inbox;
  let service: typeof Service;

  const stamp = Date.now().toString(36);
  const users = { author: "", reader: "", other: "" };
  const orgs = { main: "", second: "" };
  const bookings = { main: "", second: "" };

  async function createUser(key: keyof typeof users) {
    const user = await db.user.create({
      data: {
        email: `zz-inbox-${key}-${stamp}@example.com`,
        firstName: `ZZ ${key}`,
        lastName: "Test",
      },
    });
    users[key] = user.id;
  }

  async function createWorkspace(key: keyof typeof orgs) {
    const organization = await db.organization.create({
      data: {
        name: `ZZ Inbox ${key} ${stamp}`,
        userId: users.author,
        type: "TEAM",
      },
    });
    orgs[key] = organization.id;
    await db.userOrganization.createMany({
      data: [
        {
          userId: users.author,
          organizationId: organization.id,
          roles: ["OWNER"],
        },
        {
          userId: users.reader,
          organizationId: organization.id,
          roles: ["ADMIN"],
        },
        {
          userId: users.other,
          organizationId: organization.id,
          roles: ["ADMIN"],
        },
      ],
    });
    const booking = await db.booking.create({
      data: {
        name: `ZZ Inbox booking ${key} ${stamp}`,
        status: "RESERVED",
        creatorId: users.author,
        organizationId: organization.id,
        from: new Date("2030-01-01T09:00:00Z"),
        to: new Date("2030-01-02T09:00:00Z"),
      },
    });
    bookings[key] = booking.id;
  }

  /** The author mentions `recipients` in a new comment on a workspace's booking. */
  async function mention(
    key: keyof typeof orgs,
    recipients: string[],
    text = "ZZ please look"
  ) {
    const note = await db.bookingNote.create({
      data: {
        content: text,
        type: "COMMENT",
        userId: users.author,
        bookingId: bookings[key],
      },
    });
    await db.$transaction((tx) =>
      service.createMentionNotifications(
        {
          organizationId: orgs[key],
          authorUserId: users.author,
          mentionedUserIds: recipients,
          note: { bookingNoteId: note.id, bookingId: bookings[key] },
        },
        tx
      )
    );
  }

  const read = (
    organizationId: string,
    cursor: string | null = null,
    perPage = 20,
    listedAt?: Date
  ) =>
    inbox.getNotificationInbox({
      userId: users.reader,
      organizationId,
      cursor,
      perPage,
      listedAt,
    });

  /** Every row id, page by page of `perPage`, following the cursors. */
  async function readAllPages(organizationId: string, perPage: number) {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 20; guard++) {
      const page = await read(organizationId, cursor, perPage);
      ids.push(...page.items.map((item) => item.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return ids;
  }

  const unread = (organizationId: string, userId = users.reader) =>
    service.getUnreadNotificationCount({ userId, organizationId });

  beforeAll(async () => {
    process.env.DATABASE_URL = DATABASE_URL ?? "";
    process.env.DIRECT_URL = DATABASE_URL ?? "";
    delete (globalThis as { __db__?: unknown }).__db__;

    ({ db } = await import("~/database/db.server"));
    inbox = await import("./inbox.server");
    service = await import("./service.server");

    await createUser("author");
    await createUser("reader");
    await createUser("other");
    await createWorkspace("main");
    await createWorkspace("second");
  }, 120_000);

  // Every test starts from the same rows and memberships: the comments (and,
  // by cascade, their mentions and notifications) are written again, and the
  // reader is an admin in both workspaces.
  beforeEach(async () => {
    await db.bookingNote.deleteMany({
      where: { bookingId: { in: Object.values(bookings) } },
    });
    await db.userOrganization.updateMany({
      where: {
        userId: users.reader,
        organizationId: { in: Object.values(orgs) },
      },
      data: { roles: ["ADMIN"] },
    });
    const inSecond = await db.userOrganization.findFirst({
      where: { userId: users.reader, organizationId: orgs.second },
    });
    if (!inSecond) {
      await db.userOrganization.create({
        data: {
          userId: users.reader,
          organizationId: orgs.second,
          roles: ["ADMIN"],
        },
      });
    }

    // Three for the reader in the main workspace, one for someone else there,
    // one for the reader in the second workspace.
    await mention("main", [users.reader], "ZZ first");
    await mention("main", [users.reader], "ZZ second");
    await mention("main", [users.reader, users.other], "ZZ third");
    await mention("second", [users.reader], "ZZ elsewhere");
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    for (const organizationId of Object.values(orgs).filter(Boolean)) {
      await db.organization.delete({ where: { id: organizationId } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${organizationId}_asset_sequence"`
      );
    }
    await db.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await db.$disconnect();
  }, 120_000);

  it("lists only the reader's own rows in the current workspace, newest first, with excerpts", async () => {
    const page = await read(orgs.main);

    expect(page.totalItems).toBe(3);
    expect(page.items.map((item) => item.excerpt)).toEqual([
      "ZZ third",
      "ZZ second",
      "ZZ first",
    ]);
    expect(page.items.every((item) => item.unread)).toBe(true);
    expect(page.items[0].booking?.id).toBe(bookings.main);
    expect(await unread(orgs.main)).toBe(3);
    expect(await unread(orgs.second)).toBe(1);
  });

  it("never pages a row twice or skips one, even when rows share a timestamp", async () => {
    const sameTime = new Date("2026-12-01T10:00:00Z");
    await db.notification.updateMany({
      where: { recipientUserId: users.reader, organizationId: orgs.main },
      data: { createdAt: sameTime },
    });

    const ids = await readAllPages(orgs.main, 1);
    const again = await readAllPages(orgs.main, 1);

    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(again).toEqual(ids);
    expect([...ids].sort().reverse()).toEqual(ids);
  });

  it("repeats no row and skips none when a row arrives or is deleted between pages", async () => {
    const before = await readAllPages(orgs.main, 20);
    const first = await read(orgs.main, null, 1);
    expect(first.items[0].id).toBe(before[0]);

    // A new mention arrives at the top, and the row the next page would
    // start with is deleted, both while the reader looks at page one.
    await mention("main", [users.reader], "ZZ arrives between pages");
    await db.notification.deleteMany({
      where: { id: before[1], organizationId: orgs.main },
    });

    const rest: string[] = [];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await read(orgs.main, cursor, 1);
      rest.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    }

    // Exactly the older rows that still exist, once each, in order.
    expect(rest).toEqual(before.slice(2));
  });

  it("cannot mark another person's row or another workspace's row", async () => {
    const [othersRow, secondRow] = await Promise.all([
      db.notification.findFirstOrThrow({
        where: { recipientUserId: users.other, organizationId: orgs.main },
      }),
      db.notification.findFirstOrThrow({
        where: { recipientUserId: users.reader, organizationId: orgs.second },
      }),
    ]);

    const marked = await service.markNotificationsRead({
      userId: users.reader,
      organizationId: orgs.main,
      notificationIds: [othersRow.id, secondRow.id],
    });

    expect(marked).toBe(0);
    expect(await unread(orgs.main, users.other)).toBe(1);
    expect(await unread(orgs.second)).toBe(1);
  });

  it("marks one row read, and the count follows", async () => {
    const { items } = await read(orgs.main);

    const marked = await service.markNotificationsRead({
      userId: users.reader,
      organizationId: orgs.main,
      notificationIds: [items[0].id],
    });

    expect(marked).toBe(1);
    expect(await unread(orgs.main)).toBe(2);
    expect(
      (await read(orgs.main)).items.find((i) => i.id === items[0].id)
    ).toMatchObject({ unread: false });
  });

  it("hides the excerpt once the reader may no longer read the booking's activity", async () => {
    await db.userOrganization.updateMany({
      where: { userId: users.reader, organizationId: orgs.main },
      data: { roles: ["BASE"] },
    });

    const { items } = await read(orgs.main);

    expect(items.length).toBeGreaterThan(0);
    // Neither the booking, its link nor the comment is named.
    expect(
      items.every(
        (item) =>
          item.excerpt === null &&
          item.booking === null &&
          item.groupName === null
      )
    ).toBe(true);
  });

  it("marks all the reader's rows in the workspace read, and nobody else's", async () => {
    // A list read a minute after the seeded rows' transactions closed.
    const marked = await inbox.markAllNotificationsRead({
      userId: users.reader,
      organizationId: orgs.main,
      listedAt: new Date(Date.now() + 60_000),
    });

    expect(marked).toBe(3);
    expect(await unread(orgs.main)).toBe(0);
    expect(await unread(orgs.main, users.other)).toBe(1);
    expect(await unread(orgs.second)).toBe(1);
  });

  it("neither lists nor marks a row created after the list was read", async () => {
    // The seeded rows were listed and read; the reader's next list was read
    // a minute before one more mention arrived.
    await inbox.markAllNotificationsRead({
      userId: users.reader,
      organizationId: orgs.main,
      listedAt: new Date(Date.now() + 60_000),
    });
    const listedAt = new Date(Date.now() - 60_000);
    await db.notification.updateMany({
      where: { recipientUserId: users.reader, organizationId: orgs.main },
      data: { createdAt: new Date(listedAt.getTime() - 60_000) },
    });
    await mention("main", [users.reader], "ZZ arrives after the list");

    const page = await read(orgs.main, null, 20, listedAt);
    const marked = await inbox.markAllNotificationsRead({
      userId: users.reader,
      organizationId: orgs.main,
      listedAt,
    });

    expect(page.items.map((item) => item.excerpt)).not.toContain(
      "ZZ arrives after the list"
    );
    expect(page.totalItems).toBe(3);
    expect(marked).toBe(0);
    expect(await unread(orgs.main)).toBe(1);
  });

  it("shows nothing and counts nothing for a workspace the reader left", async () => {
    await db.userOrganization.deleteMany({
      where: { userId: users.reader, organizationId: orgs.second },
    });

    const page = await read(orgs.second);

    expect(page.items).toEqual([]);
    expect(page.totalItems).toBe(0);
    expect(await unread(orgs.second)).toBe(0);
  });
});
