// @vitest-environment node
/**
 * Mention emails against a real database and real pg-boss.
 *
 * Three mentions of one person on one booking, 7 and 15 minutes apart. Each
 * gets its own email job in pg-boss (none is refused as a repeat of another),
 * and running each job when it comes due emails every mention exactly once,
 * none before it is ten minutes old.
 *
 * Needs a database with every migration applied and the pg-boss schema, so it
 * is skipped unless `NOTIFICATION_TEST_DATABASE_URL` is set. It creates its
 * own users, workspace and booking, and a queue of its own that no worker
 * reads, and removes them at the end:
 *
 *   NOTIFICATION_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/notification/mention-email.server.db.test.ts
 *
 * @see {@link file://./mention-email.server.ts}
 * @see {@link file://./service.server.ts} `mentionEmailJob`
 */
import PgBoss from "pg-boss";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as DbModule from "~/database/db.server";
import type * as EmailWorker from "~/emails/email.worker.server";
import type * as MentionEmail from "./mention-email.server";
import type * as Service from "./service.server";

const DATABASE_URL = process.env.NOTIFICATION_TEST_DATABASE_URL;
const stamp = Date.now().toString(36);
/** A queue of this test's own, so no running worker picks the jobs up. */
const TEST_QUEUE = `zz-mention-email-test-${stamp}`;

const boss = vi.hoisted(() => ({ instance: null as PgBoss | null }));

// why: the app's pg-boss is started at boot, not in tests. This one is real,
// against the same database, but writes to a queue of the test's own.
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: { notificationQueue: "notification-queue" },
  scheduler: {
    insert: (jobs: PgBoss.JobInsert[]) =>
      boss.instance!.insert(jobs.map((job) => ({ ...job, name: TEST_QUEUE }))),
    send: vi.fn(),
  },
}));

// why: the mail server; what it is handed is the assertion
vi.mock("~/emails/email.worker.server", () => ({ triggerEmail: vi.fn() }));

// why: a push queues its own job and is tested on its own
vi.mock("../push/service.server", () => ({ sendPush: vi.fn() }));

// why: keep the expected log lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

describe.skipIf(!DATABASE_URL)(
  "mention emails (real database and pg-boss)",
  () => {
    let db: typeof DbModule.db;
    let service: typeof Service;
    let mentionEmail: typeof MentionEmail;
    let triggerEmail: (typeof EmailWorker)["triggerEmail"];
    const users = { author: "", recipient: "" };
    let organizationId = "";
    let bookingId = "";

    beforeAll(async () => {
      process.env.DATABASE_URL = DATABASE_URL ?? "";
      process.env.DIRECT_URL = DATABASE_URL ?? "";
      delete (globalThis as { __db__?: unknown }).__db__;

      ({ db } = await import("~/database/db.server"));
      service = await import("./service.server");
      mentionEmail = await import("./mention-email.server");
      ({ triggerEmail } = await import("~/emails/email.worker.server"));

      boss.instance = new PgBoss({
        connectionString: DATABASE_URL,
        noSupervisor: true,
        noScheduling: true,
      });
      await boss.instance.start();

      for (const key of Object.keys(users) as (keyof typeof users)[]) {
        const user = await db.user.create({
          data: {
            email: `zz-mention-email-${key}-${stamp}@example.com`,
            firstName: `ZZ ${key}`,
            lastName: "Test",
          },
        });
        users[key] = user.id;
      }
      const organization = await db.organization.create({
        data: {
          name: `ZZ Mention emails ${stamp}`,
          userId: users.author,
          type: "TEAM",
        },
      });
      organizationId = organization.id;
      await db.userOrganization.createMany({
        data: [
          { userId: users.author, organizationId, roles: ["OWNER"] },
          { userId: users.recipient, organizationId, roles: ["MANAGER"] },
        ],
      });
      const booking = await db.booking.create({
        data: {
          name: `ZZ Mention email booking ${stamp}`,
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
      if (boss.instance) {
        await boss.instance.deleteQueue(TEST_QUEUE);
        await boss.instance.stop({ graceful: false, destroy: true });
      }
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

    /** A comment that mentions the recipient, written at `at`, and delivered. */
    async function mentionAt(at: Date, text: string) {
      const note = await db.bookingNote.create({
        data: {
          content: `${text} {% mention id="${users.recipient}" /%}`,
          type: "COMMENT",
          userId: users.author,
          bookingId,
        },
      });
      const [notificationId] = await db.$transaction((tx) =>
        service.createMentionNotifications(
          {
            organizationId,
            authorUserId: users.author,
            mentionedUserIds: [users.recipient],
            note: { bookingNoteId: note.id, bookingId },
          },
          tx
        )
      );
      await db.notification.updateMany({
        where: { id: notificationId, organizationId },
        data: { createdAt: at },
      });
      await service.deliverNotifications([notificationId]);
      return notificationId;
    }

    it("emails three mentions spread over fifteen minutes, each once and none early", async () => {
      const minute = 60 * 1000;
      // Written 40 minutes ago, then 7 and 15 minutes after that.
      const start = new Date(Date.now() - 40 * minute);
      const times = [0, 7, 15].map(
        (offset) => new Date(start.getTime() + offset * minute)
      );
      const ids = [
        await mentionAt(times[0], "ZZ first"),
        await mentionAt(times[1], "ZZ second"),
        await mentionAt(times[2], "ZZ third"),
      ];

      // Every mention has a live email job; none was refused as a repeat.
      const jobs = await db.$queryRaw<{ data: { kind: string } }[]>`
      SELECT data FROM pgboss.job WHERE name = ${TEST_QUEUE}
    `;
      expect(
        jobs.filter(({ data }) => data.kind === "mentionEmail")
      ).toHaveLength(3);

      // Run each job when its mention turns ten minutes old.
      const job = {
        kind: "mentionEmail" as const,
        organizationId,
        recipientUserId: users.recipient,
        bookingId,
      };
      const sentTexts: string[] = [];
      vi.mocked(triggerEmail).mockImplementation((email) => {
        sentTexts.push(email.text ?? "");
        return Promise.resolve();
      });
      for (const time of times) {
        await mentionEmail.deliverMentionEmail(
          job,
          new Date(time.getTime() + 10 * minute)
        );
      }

      expect(sentTexts).toHaveLength(3);
      expect(sentTexts[0]).toContain("ZZ first");
      expect(sentTexts[0]).not.toContain("ZZ second");
      expect(sentTexts[1]).toContain("ZZ second");
      expect(sentTexts[1]).not.toContain("ZZ third");
      expect(sentTexts[2]).toContain("ZZ third");
      expect(sentTexts[2]).not.toContain("ZZ first");

      const rows = await db.notification.findMany({
        where: { id: { in: ids }, organizationId },
        select: { emailSentAt: true, emailClaimedAt: true },
      });
      expect(rows.every((row) => row.emailSentAt !== null)).toBe(true);

      // A job that runs again later finds nothing left to send.
      await mentionEmail.deliverMentionEmail(job, new Date());
      expect(sentTexts).toHaveLength(3);
    }, 120_000);
  }
);
