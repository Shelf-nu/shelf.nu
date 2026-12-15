/**
 * A real-database world for the mention and notification tests: a workspace
 * with an owner (the author), an administrator, a manager and two Base users,
 * one reserved booking, and a person outside the workspace. Every name is
 * made up (`ZZ ... Test`, `example.com`), and {@link NotificationTestWorld.cleanUp}
 * deletes all of it.
 *
 * The tests that use it are skipped unless `NOTIFICATION_TEST_DATABASE_URL`
 * points at a database with every migration applied, such as the local
 * Supabase stack (see `apps/docs/mentions.md`).
 *
 * @see {@link file://../../app/modules/notification/service.server.db.test.ts}
 * @see {@link file://../../app/modules/notification/fan-out.server.db.test.ts}
 * @see {@link file://../../app/modules/notification/mention-email.server.db.test.ts}
 */
import type * as DbModule from "~/database/db.server";

/** The database URL the real-database tests run against, when set. */
export const NOTIFICATION_TEST_DATABASE_URL =
  process.env.NOTIFICATION_TEST_DATABASE_URL;

/** The people in the world, by part. */
export type NotificationTestUsers = {
  author: string;
  admin: string;
  manager: string;
  base: string;
  base2: string;
  outsider: string;
};

/** What {@link setUpNotificationTestWorld} builds. */
export type NotificationTestWorld = {
  db: typeof DbModule.db;
  users: NotificationTestUsers;
  organizationId: string;
  bookingId: string;
  /** Writes a comment by the author on the booking, as a note ref. */
  createComment: (
    content?: string
  ) => Promise<{ bookingNoteId: string; bookingId: string }>;
  /** Deletes everything the world created and disconnects. */
  cleanUp: () => Promise<void>;
};

/**
 * Points Prisma at the test database and builds the world. Call it in
 * `beforeAll`, and import any module that reads `~/database/db.server` only
 * after it resolves: the client is built on first import.
 *
 * @param name - A short name for this test file, put into every record name
 * @returns The world
 */
export async function setUpNotificationTestWorld(
  name: string
): Promise<NotificationTestWorld> {
  process.env.DATABASE_URL = NOTIFICATION_TEST_DATABASE_URL ?? "";
  process.env.DIRECT_URL = NOTIFICATION_TEST_DATABASE_URL ?? "";
  delete (globalThis as { __db__?: unknown }).__db__;
  const { db } = await import("~/database/db.server");

  const stamp = `${name}-${Date.now().toString(36)}`;
  const users: NotificationTestUsers = {
    author: "",
    admin: "",
    manager: "",
    base: "",
    base2: "",
    outsider: "",
  };
  let organizationId = "";
  let bookingId = "";

  /** Deletes whatever this world has created so far. */
  async function removeFixture() {
    if (organizationId) {
      await db.organization.delete({ where: { id: organizationId } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${organizationId}_asset_sequence"`
      );
    }
    const userIds = Object.values(users).filter(Boolean);
    if (userIds.length > 0) {
      await db.user.deleteMany({ where: { id: { in: userIds } } });
    }
  }

  // A setup that fails half way removes what it made before rethrowing: the
  // caller has no world to clean up yet.
  try {
    for (const key of Object.keys(users) as (keyof NotificationTestUsers)[]) {
      const user = await db.user.create({
        data: {
          email: `zz-${key}-${stamp}@example.com`,
          firstName: `ZZ ${key}`,
          lastName: "Test",
        },
      });
      users[key] = user.id;
    }

    const organization = await db.organization.create({
      data: { name: `ZZ Test ${stamp}`, userId: users.author, type: "TEAM" },
    });
    organizationId = organization.id;
    await db.userOrganization.createMany({
      data: [
        { userId: users.author, organizationId, roles: ["OWNER"] },
        { userId: users.admin, organizationId, roles: ["ADMIN"] },
        { userId: users.manager, organizationId, roles: ["MANAGER"] },
        { userId: users.base, organizationId, roles: ["BASE"] },
        { userId: users.base2, organizationId, roles: ["BASE"] },
      ],
      skipDuplicates: true,
    });

    const booking = await db.booking.create({
      data: {
        name: `ZZ Test booking ${stamp}`,
        status: "RESERVED",
        creatorId: users.author,
        organizationId,
        from: new Date("2030-01-01T09:00:00Z"),
        to: new Date("2030-01-02T09:00:00Z"),
      },
    });
    bookingId = booking.id;
  } catch (error) {
    await removeFixture().catch(() => {});
    await db.$disconnect();
    throw error;
  }

  return {
    db,
    users,
    organizationId,
    bookingId,
    async createComment(content = "ZZ test comment") {
      const note = await db.bookingNote.create({
        data: { content, type: "COMMENT", userId: users.author, bookingId },
      });
      return { bookingNoteId: note.id, bookingId };
    },
    async cleanUp() {
      await removeFixture();
      await db.$disconnect();
    },
  };
}
