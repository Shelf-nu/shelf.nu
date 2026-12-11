/**
 * Tests for the notification service: writing mention rows in a caller's
 * transaction, queueing and reconciling delivery jobs, the check made right
 * before delivery, read state and the name helper.
 *
 * @see {@link file://./service.server.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { Logger } from "~/utils/logger";
import { buildMentionTag } from "~/utils/mention-markdoc";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import {
  FORMER_MEMBER_NAME,
  MENTION_EMAIL_DELAY_SECONDS,
  MENTION_RATE_LIMIT_PER_HOUR,
  checkNotificationDelivery,
  createMentionNotifications,
  deliverNotification,
  deliverNotifications,
  getBookingMentionPickerUserIds,
  getBookingAdminsGroupUserIds,
  getBookingMentionPicker,
  getMentionNames,
  getMentionNamesForNotes,
  getMentionedPeople,
  getUnreadNotificationCount,
  getUnreadNotificationIdsForNotes,
  getUnreadRecordNotificationCount,
  markNotificationsRead,
  markRecordNotificationsRead,
  queueNotifications,
  reconcileUnqueuedNotifications,
  recordDeliveredMention,
} from "./service.server";
import type { NotificationTxClient } from "./service.server";
import { sendPush } from "../push/service.server";

// @vitest-environment node

// why: no database in unit tests; each case sets what the queries return
vi.mock("~/database/db.server", () => {
  const db = {
    $queryRaw: vi.fn(),
    notification: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
    },
    userOrganization: { findFirst: vi.fn(), findMany: vi.fn() },
    organization: { findUnique: vi.fn() },
    booking: { findFirst: vi.fn() },
    bookingNote: { findMany: vi.fn(), findFirst: vi.fn() },
    $transaction: vi.fn(),
  };
  // why: runs a transaction callback against the same mocks, and a batch of
  // writes as one Promise.all, so the delivery reads and writes stay assertable
  db.$transaction.mockImplementation(
    (arg: ((tx: typeof db) => unknown) | Promise<unknown>[]) =>
      typeof arg === "function" ? arg(db) : Promise.all(arg)
  );
  return { db };
});

// why: pg-boss needs a live Postgres connection
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: { notificationQueue: "notification-queue" },
  scheduler: { send: vi.fn(), insert: vi.fn() },
}));

// why: sending a push queues a pg-boss job; the message handed over is what
// these tests assert on
vi.mock("../push/service.server", () => ({ sendPush: vi.fn() }));

// why: keep expected failures out of the test output and assert on them
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const ORG = "org-1";
const AUTHOR = "user-author";
const NOTE = { bookingNoteId: "note-1", bookingId: "booking-1" };

/** A transaction client whose membership query answers with `memberIds`. */
function makeTx(memberIds: string[]) {
  const tx = {
    $queryRaw: vi
      .fn()
      .mockResolvedValue(memberIds.map((userId) => ({ userId }))),
    mention: {
      createMany: vi.fn().mockResolvedValue({ count: memberIds.length }),
      findMany: vi
        .fn()
        .mockResolvedValue(
          memberIds.map((id) => ({ id: `mention-${id}`, mentionedUserId: id }))
        ),
    },
    notification: {
      createMany: vi.fn().mockResolvedValue({ count: memberIds.length }),
      findMany: vi
        .fn()
        .mockResolvedValue(
          memberIds.map((id) => ({ id: `notification-${id}` }))
        ),
    },
  };
  return { tx, client: tx as unknown as NotificationTxClient };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("createMentionNotifications", () => {
  it("writes one mention and one notification per mentioned member", async () => {
    const { tx, client } = makeTx(["user-a", "user-b"]);

    const ids = await createMentionNotifications(
      {
        organizationId: ORG,
        authorUserId: AUTHOR,
        mentionedUserIds: ["user-a", "user-b"],
        note: NOTE,
      },
      client
    );

    expect(tx.mention.createMany).toHaveBeenCalledWith({
      data: [
        {
          organizationId: ORG,
          authorUserId: AUTHOR,
          mentionedUserId: "user-a",
          ...NOTE,
        },
        {
          organizationId: ORG,
          authorUserId: AUTHOR,
          mentionedUserId: "user-b",
          ...NOTE,
        },
      ],
      skipDuplicates: true,
    });
    expect(tx.notification.createMany).toHaveBeenCalledWith({
      data: [
        {
          kind: "MENTION",
          organizationId: ORG,
          recipientUserId: "user-a",
          actorUserId: AUTHOR,
          mentionId: "mention-user-a",
          dedupeKey: "mention:mention-user-a",
        },
        {
          kind: "MENTION",
          organizationId: ORG,
          recipientUserId: "user-b",
          actorUserId: AUTHOR,
          mentionId: "mention-user-b",
          dedupeKey: "mention:mention-user-b",
        },
      ],
      skipDuplicates: true,
    });
    expect(ids).toEqual(["notification-user-a", "notification-user-b"]);
  });

  it("drops the author and anyone who is not a member of the workspace", async () => {
    // The membership query only finds user-a: user-outsider is in no row.
    const { tx, client } = makeTx(["user-a"]);

    await createMentionNotifications(
      {
        organizationId: ORG,
        authorUserId: AUTHOR,
        mentionedUserIds: [AUTHOR, "user-a", "user-outsider"],
        note: NOTE,
      },
      client
    );

    const [{ data }] = tx.mention.createMany.mock.calls[0];
    expect(
      data.map((row: { mentionedUserId: string }) => row.mentionedUserId)
    ).toEqual(["user-a"]);
    // The author never reaches the membership query at all.
    expect(JSON.stringify(tx.$queryRaw.mock.calls[0])).not.toContain(AUTHOR);
  });

  it("only returns notifications that still wait for delivery", async () => {
    const { tx, client } = makeTx(["user-a", "user-b"]);
    // user-a was mentioned in this note before and is already delivered.
    tx.notification.findMany.mockResolvedValue([{ id: "notification-user-b" }]);

    const ids = await createMentionNotifications(
      {
        organizationId: ORG,
        authorUserId: AUTHOR,
        mentionedUserIds: ["user-a", "user-b"],
        note: NOTE,
      },
      client
    );

    expect(tx.notification.findMany).toHaveBeenCalledWith({
      where: {
        dedupeKey: { in: ["mention:mention-user-a", "mention:mention-user-b"] },
        deliveryCheckedAt: null,
      },
      select: { id: true },
    });
    expect(ids).toEqual(["notification-user-b"]);
  });

  it("writes nothing when nobody is left to mention", async () => {
    const { tx, client } = makeTx([]);

    const ids = await createMentionNotifications(
      {
        organizationId: ORG,
        authorUserId: AUTHOR,
        mentionedUserIds: [AUTHOR],
        note: NOTE,
      },
      client
    );

    expect(ids).toEqual([]);
    expect(tx.mention.createMany).not.toHaveBeenCalled();
    expect(tx.notification.createMany).not.toHaveBeenCalled();
  });

  it("refuses a note on a kind of record that has no mention rule", async () => {
    for (const note of [
      { noteId: "n", assetId: "a" },
      { auditNoteId: "n", auditSessionId: "a" },
      { locationNoteId: "n", locationId: "l" },
      {},
    ]) {
      const { tx, client } = makeTx(["user-a"]);
      await expect(
        createMentionNotifications(
          {
            organizationId: ORG,
            authorUserId: AUTHOR,
            mentionedUserIds: ["user-a"],
            // @ts-expect-error only a booking note ref is accepted
            note,
          },
          client
        )
      ).rejects.toThrow("Mentions are not supported on this kind of comment.");
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.mention.createMany).not.toHaveBeenCalled();
      expect(tx.notification.createMany).not.toHaveBeenCalled();
    }
  });
});

describe("queueNotifications", () => {
  /** The jobs handed to the one insert call. */
  const insertedJobs = () =>
    vi.mocked(scheduler.insert).mock.calls[0][0] as {
      name: string;
      data: { kind: string; notificationIds: string[] };
      singletonKey: string;
    }[];

  it("queues a comment's notifications in one insert, one job per batch", async () => {
    vi.mocked(scheduler.insert).mockResolvedValue(undefined);

    const queued = await queueNotifications(["n-1", "n-2", "n-1"]);

    expect(queued).toBe(2);
    expect(scheduler.insert).toHaveBeenCalledTimes(1);
    expect(scheduler.send).not.toHaveBeenCalled();
    expect(insertedJobs()).toEqual([
      expect.objectContaining({
        name: QueueNames.notificationQueue,
        data: { kind: "notificationBatch", notificationIds: ["n-1", "n-2"] },
        singletonKey: expect.stringMatching(/^notifications:[0-9a-f]{64}$/),
      }),
    ]);
  });

  it("keys a job by its whole batch, so a batch is only ever dropped as a repeat of the same rows", async () => {
    vi.mocked(scheduler.insert).mockResolvedValue(undefined);
    const keyOf = async (ids: string[]) => {
      vi.mocked(scheduler.insert).mockClear();
      await queueNotifications(ids);
      return insertedJobs()[0].singletonKey;
    };

    const alone = await keyOf(["n-1"]);
    // A live job for n-1 must not keep out a batch that also carries n-2.
    expect(await keyOf(["n-1", "n-2"])).not.toBe(alone);
    // The same rows are the same job, in whatever order they were read.
    expect(await keyOf(["n-2", "n-1"])).toBe(await keyOf(["n-1", "n-2"]));
    expect(await keyOf(["n-1"])).toBe(alone);
  });

  it("retries a failed delivery with a growing delay", async () => {
    vi.mocked(scheduler.insert).mockResolvedValue(undefined);

    await queueNotifications(["n-1"]);

    expect(insertedJobs()[0]).toMatchObject({
      retryBackoff: true,
      retryDelay: 30,
      retryLimit: 6,
    });
  });

  it("splits a large fan-out into batches of fifty, still in one insert", async () => {
    vi.mocked(scheduler.insert).mockResolvedValue(undefined);
    const ids = Array.from({ length: 120 }, (_, index) => `n-${index}`);

    await queueNotifications(ids);

    expect(scheduler.insert).toHaveBeenCalledTimes(1);
    expect(
      insertedJobs().map(({ data }) => data.notificationIds.length)
    ).toEqual([50, 50, 20]);
  });

  it("never rejects: a queue failure is logged and leaves the rows for the boot reconcile", async () => {
    vi.mocked(scheduler.insert).mockRejectedValueOnce(new Error("queue down"));

    await expect(queueNotifications(["n-1", "n-2"])).resolves.toBe(0);
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });
});

describe("reconcileUnqueuedNotifications", () => {
  /**
   * A stand-in for the table: answers `findMany` from `rows` the way the
   * database would. Unstamped rows, in id order, up to `take`, after the id
   * bound in `where`. A Prisma `cursor` is honoured the way Prisma honours
   * it: rows from the cursor's id onwards that still match the filter, then
   * `skip`. So a cursor row that was stamped meanwhile costs the next row.
   */
  function serveRows(
    rows: { id: string; deliveryCheckedAt: Date | null; createdAt?: Date }[]
  ) {
    vi.mocked(db.notification.findMany).mockImplementation(((args: {
      where: {
        deliveryCheckedAt: null;
        id?: { gt: string };
        createdAt?: { lt: Date };
      };
      take: number;
      cursor?: { id: string };
      skip?: number;
    }) => {
      const after = args.where.id?.gt;
      const before = args.where.createdAt?.lt;
      const from = args.cursor?.id;
      return Promise.resolve(
        rows
          .filter((row) => row.deliveryCheckedAt === null)
          .filter((row) => after === undefined || row.id > after)
          .filter(
            (row) =>
              before === undefined ||
              (row.createdAt !== undefined && row.createdAt < before)
          )
          .filter((row) => from === undefined || row.id >= from)
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .slice(args.skip ?? 0)
          .slice(0, args.take)
          .map(({ id }) => ({ id }))
      );
    }) as never);
  }

  const queuedIds = () =>
    vi
      .mocked(scheduler.insert)
      .mock.calls.flatMap(([jobs]) =>
        (jobs as { data: { notificationIds: string[] } }[]).flatMap(
          ({ data }) => data.notificationIds
        )
      );

  it("queues every row whose delivery job never ran", async () => {
    serveRows([
      { id: "n-1", deliveryCheckedAt: null },
      { id: "n-2", deliveryCheckedAt: new Date() },
      { id: "n-3", deliveryCheckedAt: null },
    ]);
    vi.mocked(scheduler.insert).mockResolvedValue(undefined);

    const result = await reconcileUnqueuedNotifications();

    expect(queuedIds()).toEqual(["n-1", "n-3"]);
    expect(result).toEqual({ scanned: 2, queued: 2 });
  });

  it("skips no row when a worker stamps the last row of a batch before the next read", async () => {
    // One full batch plus a few: the last row of the first batch is the paging
    // bound, and the worker delivers it while the reconcile is still running.
    const rows = Array.from({ length: 503 }, (_, index) => ({
      id: `n-${String(index).padStart(4, "0")}`,
      deliveryCheckedAt: null as Date | null,
    }));
    serveRows(rows);
    vi.mocked(scheduler.insert).mockImplementation(((
      jobs: { data: { notificationIds: string[] } }[]
    ) => {
      // The worker handles each job at once: its rows are stamped right away.
      for (const id of jobs.flatMap(({ data }) => data.notificationIds)) {
        const row = rows.find((candidate) => candidate.id === id);
        if (row) row.deliveryCheckedAt = new Date();
      }
      return Promise.resolve();
    }) as never);

    const result = await reconcileUnqueuedNotifications();

    expect(result).toEqual({ scanned: 503, queued: 503 });
    expect(new Set(queuedIds())).toEqual(new Set(rows.map(({ id }) => id)));
    expect(rows.every((row) => row.deliveryCheckedAt !== null)).toBe(true);
  });

  it("queues only rows created before the cutoff when given one", async () => {
    const cutoff = new Date("2030-01-01T12:00:00Z");
    serveRows([
      {
        id: "n-old",
        deliveryCheckedAt: null,
        createdAt: new Date("2030-01-01T11:50:00Z"),
      },
      {
        id: "n-new",
        deliveryCheckedAt: null,
        createdAt: new Date("2030-01-01T12:01:00Z"),
      },
    ]);
    vi.mocked(scheduler.send).mockResolvedValue("job-id");

    const result = await reconcileUnqueuedNotifications({
      createdBefore: cutoff,
    });

    expect(queuedIds()).toEqual(["n-old"]);
    expect(result).toEqual({ scanned: 1, queued: 1 });
  });

  it("does nothing when no row waits", async () => {
    serveRows([]);

    expect(await reconcileUnqueuedNotifications()).toEqual({
      scanned: 0,
      queued: 0,
    });
    expect(scheduler.insert).not.toHaveBeenCalled();
  });
});

describe("checkNotificationDelivery", () => {
  const RECIPIENT = "user-recipient";
  const notification = {
    organizationId: ORG,
    recipientUserId: RECIPIENT,
    mention: { authorUserId: AUTHOR, bookingId: "booking-1" },
  };

  /** The recipient's membership row, as the check selects it. */
  const membership = (
    roles: OrganizationRoles[],
    {
      workspace = {},
      pushEnabled,
      mentions = true,
      mentionEmails = true,
    }: {
      workspace?: Partial<typeof ALL_TOGGLES_OFF>;
      pushEnabled?: boolean;
      mentions?: boolean;
      mentionEmails?: boolean;
    } = {}
  ) =>
    ({
      roles,
      organization: { ...ALL_TOGGLES_OFF, ...workspace },
      user: {
        notificationPreference:
          pushEnabled === undefined
            ? null
            : { pushEnabled, mentions, mentionEmails },
      },
    }) as never;

  const openBooking = {
    status: "RESERVED",
    creatorId: "user-creator",
    custodianUserId: "user-custodian",
    custodianTeamMember: null,
  } as never;

  it("delivers to a member who may read the booking's activity", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.ADMIN])
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking);

    expect(await checkNotificationDelivery(notification)).toEqual({
      deliver: true,
      push: true,
      email: true,
    });
    expect(db.userOrganization.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: RECIPIENT, organizationId: ORG },
      })
    );
    expect(db.booking.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", organizationId: ORG },
      })
    );
  });

  it("reports push off when the recipient switched push off", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.ADMIN], { pushEnabled: false })
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking);

    expect(await checkNotificationDelivery(notification)).toEqual({
      deliver: true,
      push: false,
      email: true,
    });
  });

  it("reports push off when only the mentions switch is off", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.ADMIN], {
        pushEnabled: true,
        mentions: false,
      })
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking);

    expect(await checkNotificationDelivery(notification)).toEqual({
      deliver: true,
      push: false,
      email: true,
    });
  });

  it("reports email off when the mention email switch is off", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.ADMIN], {
        pushEnabled: true,
        mentionEmails: false,
      })
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking);

    expect(await checkNotificationDelivery(notification)).toEqual({
      deliver: true,
      push: true,
      email: false,
    });
  });

  it("skips someone who left the workspace", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null);

    expect(await checkNotificationDelivery(notification)).toEqual({
      deliver: false,
      reason: "notAMember",
    });
    expect(db.booking.findFirst).not.toHaveBeenCalled();
  });

  it("skips when the booking is gone", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.ADMIN])
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(null);

    expect(await checkNotificationDelivery(notification)).toEqual({
      deliver: false,
      reason: "recordGone",
    });
  });

  it("skips a member who may no longer read that activity", async () => {
    // A base user who could see every booking when mentioned; the workspace
    // switch has been turned off since.
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.BASE])
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking);

    expect(await checkNotificationDelivery(notification)).toEqual({
      deliver: false,
      reason: "notEligible",
    });
  });

  it("skips the author of the comment", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.OWNER])
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking);

    expect(
      await checkNotificationDelivery({
        ...notification,
        mention: { authorUserId: RECIPIENT, bookingId: "booking-1" },
      })
    ).toEqual({ deliver: false, reason: "notEligible" });
  });

  it("skips a draft's custodian, and delivers to its creator, once it is back in draft", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.ADMIN])
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "DRAFT",
      creatorId: "user-creator",
      custodianUserId: "user-custodian",
      custodianTeamMember: null,
    } as never);

    expect(
      await checkNotificationDelivery({
        ...notification,
        recipientUserId: "user-custodian",
      })
    ).toEqual({ deliver: false, reason: "notEligible" });
    expect(
      await checkNotificationDelivery({
        ...notification,
        recipientUserId: "user-creator",
      })
    ).toEqual({ deliver: true, push: true, email: true });
  });

  it("throws for a row with no mention instead of skipping it", async () => {
    await expect(
      checkNotificationDelivery({ ...notification, mention: null })
    ).rejects.toThrow("A notification has no source to check before delivery.");
  });

  it("throws for a mention on a kind of record with no rule instead of skipping it", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.OWNER])
    );

    await expect(
      checkNotificationDelivery({
        ...notification,
        mention: { authorUserId: AUTHOR, bookingId: null },
      })
    ).rejects.toThrow(
      "A mention is on a kind of record that has no mention rule."
    );
  });
});

describe("deliverNotification", () => {
  const RECIPIENT = "user-recipient";
  const unstamped = {
    id: "n-1",
    organizationId: ORG,
    recipientUserId: RECIPIENT,
    actorUserId: AUTHOR,
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    deliveryCheckedAt: null,
    readAt: null,
    mention: { authorUserId: AUTHOR, bookingId: "booking-1" },
  };
  /** The recipient's membership, with the given notification switches. */
  const adminWith = (
    notificationPreference: {
      pushEnabled: boolean;
      mentions: boolean;
      mentionEmails: boolean;
    } | null
  ) => ({
    roles: [OrganizationRoles.ADMIN],
    organization: ALL_TOGGLES_OFF,
    user: { notificationPreference },
  });
  const adminMembership = adminWith(null);
  const openBooking = {
    name: "ZZ Shoot day",
    status: "RESERVED",
    creatorId: AUTHOR,
    custodianUserId: null,
    custodianTeamMember: null,
  };

  it("stamps a row read before its job ran without checking or sending", async () => {
    vi.mocked(db.notification.findUnique).mockResolvedValue({
      ...unstamped,
      readAt: new Date(),
    } as never);
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });
    vi.mocked(db.$transaction).mockImplementation(((
      fn: (tx: typeof db) => unknown
    ) => fn(db)) as never);

    await deliverNotification({ notificationId: "n-1" });

    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "n-1", deliveryCheckedAt: null },
      data: { deliveryCheckedAt: expect.any(Date) },
    });
    expect(Logger.info).toHaveBeenCalledWith("notification.deliver skipped", {
      notificationId: "n-1",
      reason: "alreadyRead",
    });
    expect(sendPush).not.toHaveBeenCalled();
    expect(scheduler.insert).not.toHaveBeenCalled();
  });

  /** A row that is delivered to an admin on an open booking. */
  function arrangeDelivered(membership = adminMembership) {
    vi.mocked(db.notification.findUnique).mockResolvedValue(unstamped as never);
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership as never
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking as never);
    vi.mocked(db.userOrganization.findMany).mockResolvedValue([
      {
        userId: AUTHOR,
        user: { firstName: "Robin", lastName: "Example", displayName: null },
      },
    ] as never);
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });
    // The stamp and the hourly count share one transaction on the same client.
    vi.mocked(db.$transaction).mockImplementation(((
      fn: (tx: typeof db) => unknown
    ) => fn(db)) as never);
    // First mention from this author to this recipient in the window.
    vi.mocked(db.$queryRaw).mockResolvedValue([{ count: 1 }] as never);
  }

  it("stamps a delivered row and leaves it unread", async () => {
    arrangeDelivered();

    await deliverNotification({ notificationId: "n-1" });

    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "n-1", deliveryCheckedAt: null, readAt: null },
      data: { deliveryCheckedAt: expect.any(Date) },
    });
    expect(Logger.info).not.toHaveBeenCalled();
  });

  it("stamps a row its recipient read while it was prepared, without counting or pushing it", async () => {
    arrangeDelivered();
    vi.mocked(db.notification.updateMany)
      // The claim for sending finds the row read.
      .mockResolvedValueOnce({ count: 0 })
      // The plain stamp marks it handled.
      .mockResolvedValueOnce({ count: 1 });

    await deliverNotification({ notificationId: "n-1" });

    expect(
      vi.mocked(db.notification.updateMany).mock.calls.map(([args]) => args)
    ).toEqual([
      {
        where: { id: "n-1", deliveryCheckedAt: null, readAt: null },
        data: { deliveryCheckedAt: expect.any(Date) },
      },
      {
        where: { id: "n-1", deliveryCheckedAt: null },
        data: { deliveryCheckedAt: expect.any(Date) },
      },
    ]);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("judges the hourly window at the time of the stamp, not at the start of the job", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-01T10:59:59.000Z"));
      arrangeDelivered();
      // Preparing the batch takes the job across the hour.
      vi.mocked(db.booking.findFirst).mockImplementation((() => {
        vi.setSystemTime(new Date("2026-12-01T11:00:01.000Z"));
        return Promise.resolve(openBooking);
      }) as never);

      await deliverNotification({ notificationId: "n-1" });

      const [, ...values] = vi.mocked(db.$queryRaw).mock
        .calls[0] as unknown as [unknown, ...unknown[]];
      expect(values).toContain("2026-12-01T11:00:01.000Z");
      expect(values).not.toContain("2026-12-01T10:59:59.000Z");
      expect(db.notification.updateMany).toHaveBeenCalledWith({
        where: { id: "n-1", deliveryCheckedAt: null, readAt: null },
        data: { deliveryCheckedAt: new Date("2026-12-01T11:00:01.000Z") },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("pushes at once with text that names the booking and the author, and a link that carries the workspace", async () => {
    arrangeDelivered();

    await deliverNotification({ notificationId: "n-1" });

    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendPush).toHaveBeenCalledWith({
      organizationId: ORG,
      category: "mentions",
      title: "💬 You were mentioned (ZZ Shoot day)",
      body: "Robin Example mentioned you in a comment.",
      url: `/bookings/booking-1/activity?orgId=${ORG}`,
      userIds: [RECIPIENT],
    });
  });

  it("says the push came through the Admins group when the comment mentions the group and not the reader", async () => {
    arrangeDelivered();
    vi.mocked(db.notification.findUnique).mockResolvedValue({
      ...unstamped,
      mention: { ...unstamped.mention, bookingNoteId: "note-1" },
    } as never);
    vi.mocked(db.bookingNote.findFirst).mockResolvedValue({
      content: 'please check {% mention group="admins" /%}',
    } as never);

    await deliverNotification({ notificationId: "n-1" });

    expect(sendPush).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "💬 Admins were mentioned (ZZ Shoot day)",
        body: "Robin Example mentioned Admins in a comment.",
        // Opens that comment, in its workspace.
        url: `/bookings/booking-1/activity?comment=note-1&orgId=${ORG}`,
      })
    );
  });

  it("queues one delayed email job per notification, ten minutes out, with no shared slot", async () => {
    arrangeDelivered();
    const before = Date.now();

    await deliverNotification({ notificationId: "n-1" });

    expect(scheduler.insert).toHaveBeenCalledTimes(1);
    const [[job]] = vi.mocked(scheduler.insert).mock.calls[0] as unknown as [
      [Record<string, unknown> & { startAfter: Date }],
    ];
    expect(job).toEqual(
      expect.objectContaining({
        name: QueueNames.notificationQueue,
        data: {
          kind: "mentionEmail",
          organizationId: ORG,
          recipientUserId: RECIPIENT,
          bookingId: "booking-1",
        },
        singletonKey: "mention-email:n-1",
        retryBackoff: true,
      })
    );
    // Each notification's job has its own key and no shared time slot: a
    // pending job for one notification must never keep out another's.
    expect(job).not.toHaveProperty("singletonSeconds");
    expect(job.startAfter.getTime()).toBeGreaterThanOrEqual(
      before + MENTION_EMAIL_DELAY_SECONDS * 1000
    );
    expect(MENTION_EMAIL_DELAY_SECONDS).toBe(600);
  });

  it("sends no push when the mentions switch is off, and still queues the email", async () => {
    arrangeDelivered(
      adminWith({ pushEnabled: true, mentions: false, mentionEmails: true })
    );

    await deliverNotification({ notificationId: "n-1" });

    expect(sendPush).not.toHaveBeenCalled();
    expect(scheduler.insert).toHaveBeenCalledTimes(1);
  });

  it("queues no email when the mention email switch is off, and still pushes", async () => {
    arrangeDelivered(
      adminWith({ pushEnabled: true, mentions: true, mentionEmails: false })
    );

    await deliverNotification({ notificationId: "n-1" });

    expect(scheduler.insert).not.toHaveBeenCalled();
    expect(sendPush).toHaveBeenCalledTimes(1);
    // No email will follow, so the step is closed and no sweep queues one.
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "n-1", emailSentAt: null },
      data: { emailSentAt: expect.any(Date) },
    });
  });

  it("keeps a row past the hourly limit in the inbox, with no push and its email step closed", async () => {
    arrangeDelivered();
    vi.mocked(db.$queryRaw).mockResolvedValue([
      { count: MENTION_RATE_LIMIT_PER_HOUR + 1 },
    ] as never);

    await deliverNotification({ notificationId: "n-1" });

    expect(sendPush).not.toHaveBeenCalled();
    // Stamped and still unread: it stays an inbox row.
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "n-1", deliveryCheckedAt: null, readAt: null },
      data: { deliveryCheckedAt: expect.any(Date) },
    });
    // The email job finds this row already handled and sends nothing for it.
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "n-1", emailSentAt: null },
      data: { emailSentAt: expect.any(Date) },
    });
  });

  it("delivers the twentieth mention in the hour", async () => {
    arrangeDelivered();
    vi.mocked(db.$queryRaw).mockResolvedValue([
      { count: MENTION_RATE_LIMIT_PER_HOUR },
    ] as never);

    await deliverNotification({ notificationId: "n-1" });

    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(MENTION_RATE_LIMIT_PER_HOUR).toBe(20);
  });

  it("counts the mention in the counter table, not in the notifications a deleted comment takes with it", async () => {
    arrangeDelivered();

    await deliverNotification({ notificationId: "n-1" });

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = vi.mocked(db.$queryRaw).mock.calls[0][0] as unknown as string[];
    expect(sql.join("?")).toContain('INSERT INTO "MentionRateLimit"');
    expect(db.notification.count).not.toHaveBeenCalled();
  });

  it("does not count a mention again when the same job runs twice", async () => {
    arrangeDelivered();
    await deliverNotification({ notificationId: "n-1" });
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 0 });
    await deliverNotification({ notificationId: "n-1" });

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });

  /** Rows n-1, n-2, n-3 for three recipients, all on the same comment. */
  function arrangeComment() {
    arrangeDelivered();
    vi.mocked(db.notification.findUnique).mockImplementation(((args: {
      where: { id: string };
    }) =>
      Promise.resolve({
        ...unstamped,
        id: args.where.id,
        recipientUserId: `user-${args.where.id}`,
        mention: { ...unstamped.mention, bookingNoteId: "note-1" },
      })) as never);
  }

  it("sends one push for a comment's recipients, with all of them in it", async () => {
    arrangeComment();
    vi.mocked(db.bookingNote.findFirst).mockResolvedValue({
      content:
        'hi {% mention id="user-n-1" /%} {% mention id="user-n-2" /%} {% mention id="user-n-3" /%}',
    } as never);

    await deliverNotifications(["n-1", "n-2", "n-3"]);

    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendPush).mock.calls[0][0].userIds).toEqual([
      "user-n-1",
      "user-n-2",
      "user-n-3",
    ]);
    // The booking, author and comment are read once for the comment.
    expect(db.bookingNote.findFirst).toHaveBeenCalledTimes(1);
    // And the three email jobs go in one insert.
    expect(scheduler.insert).toHaveBeenCalledTimes(1);
    expect(vi.mocked(scheduler.insert).mock.calls[0][0]).toHaveLength(3);
  });

  it("splits the push between people named and people reached through the group", async () => {
    arrangeComment();
    vi.mocked(db.bookingNote.findFirst).mockResolvedValue({
      content:
        'hi {% mention id="user-n-1" /%} and {% mention group="admins" /%}',
    } as never);

    await deliverNotifications(["n-1", "n-2", "n-3"]);

    const pushes = vi.mocked(sendPush).mock.calls.map(([push]) => ({
      title: push.title,
      userIds: push.userIds,
    }));
    expect(pushes).toEqual([
      {
        title: "💬 You were mentioned (ZZ Shoot day)",
        userIds: ["user-n-1"],
      },
      {
        title: "💬 Admins were mentioned (ZZ Shoot day)",
        userIds: ["user-n-2", "user-n-3"],
      },
    ]);
  });

  it("still pushes to the rows it stamped when another row's stamp fails, then rejects for a retry", async () => {
    arrangeComment();
    vi.mocked(db.bookingNote.findFirst).mockResolvedValue({
      content: "hi",
    } as never);
    vi.mocked(db.notification.updateMany)
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce({ count: 1 });

    await expect(deliverNotifications(["n-1", "n-2", "n-3"])).rejects.toThrow(
      "db down"
    );

    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendPush).mock.calls[0][0].userIds).toEqual([
      "user-n-1",
      "user-n-3",
    ]);
  });

  it("does not push again when the same job runs twice", async () => {
    arrangeDelivered();
    await deliverNotification({ notificationId: "n-1" });

    // The second run reads the row as the first one left it.
    vi.mocked(db.notification.findUnique).mockResolvedValue({
      ...unstamped,
      deliveryCheckedAt: new Date(),
    } as never);
    await deliverNotification({ notificationId: "n-1" });

    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it("does not push from a run that lost the stamp to a concurrent run", async () => {
    arrangeDelivered();
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 0 });

    await deliverNotification({ notificationId: "n-1" });

    expect(sendPush).not.toHaveBeenCalled();
  });

  it("sends nothing and leaves the row unstamped when queueing the email fails, so the retry delivers once", async () => {
    arrangeDelivered();
    vi.mocked(scheduler.insert).mockRejectedValueOnce(new Error("queue down"));

    await expect(
      deliverNotification({ notificationId: "n-1" })
    ).rejects.toThrow("queue down");

    expect(sendPush).not.toHaveBeenCalled();
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    [
      "notAMember",
      () => vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null),
    ],
    [
      "recordGone",
      () => {
        vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
          adminMembership as never
        );
        vi.mocked(db.booking.findFirst).mockResolvedValue(null);
      },
    ],
    [
      "notEligible",
      () => {
        vi.mocked(db.userOrganization.findFirst).mockResolvedValue({
          ...adminMembership,
          roles: [OrganizationRoles.BASE],
        } as never);
        vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking as never);
      },
    ],
  ])(
    "marks a row read when it is not delivered (%s), so it never counts as unread",
    async (reason, arrange) => {
      vi.mocked(db.notification.findUnique).mockResolvedValue(
        unstamped as never
      );
      arrange();

      await deliverNotification({ notificationId: "n-1" });

      // Both writes of the one transaction, merged into the fields they set.
      const data = Object.assign(
        {},
        ...vi
          .mocked(db.notification.updateMany)
          .mock.calls.map(([args]) => args.data)
      );
      expect(data).toEqual({
        deliveryCheckedAt: expect.any(Date),
        readAt: expect.any(Date),
      });
      expect((data as { readAt: Date }).readAt).toBe(
        (data as { deliveryCheckedAt: Date }).deliveryCheckedAt
      );
      expect(Logger.info).toHaveBeenCalledWith("notification.deliver skipped", {
        notificationId: "n-1",
        reason,
      });
      expect(sendPush).not.toHaveBeenCalled();
      expect(scheduler.insert).not.toHaveBeenCalled();
    }
  );

  it("leaves a row that is already stamped or gone alone", async () => {
    vi.mocked(db.notification.findUnique).mockResolvedValueOnce({
      organizationId: ORG,
      recipientUserId: "user-recipient",
      deliveryCheckedAt: new Date(),
      mention: null,
    } as never);
    await deliverNotification({ notificationId: "n-1" });

    vi.mocked(db.notification.findUnique).mockResolvedValueOnce(null);
    await deliverNotification({ notificationId: "n-gone" });

    expect(db.notification.updateMany).not.toHaveBeenCalled();
    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
  });

  it("rejects when the database fails, so the job is retried", async () => {
    vi.mocked(db.notification.findUnique).mockRejectedValue(
      new Error("connection lost")
    );

    await expect(
      deliverNotification({ notificationId: "n-1" })
    ).rejects.toThrow("connection lost");
  });
});

describe("recordDeliveredMention", () => {
  const now = new Date("2026-12-01T10:00:00.000Z");
  const tx = { $queryRaw: vi.fn() };
  const args = { actorUserId: AUTHOR, recipientUserId: "user-r", now };

  it("counts in one statement that starts a new window once the last one ran out", async () => {
    tx.$queryRaw.mockResolvedValue([{ count: 1 }]);

    await recordDeliveredMention(tx as never, args);

    const [strings, ...values] = tx.$queryRaw.mock.calls[0];
    const sql = (strings as string[]).join("?");
    expect(sql).toContain('INSERT INTO "MentionRateLimit"');
    expect(sql).toContain('ON CONFLICT ("actorUserId", "recipientUserId")');
    expect(sql).toContain("THEN 1");
    expect(sql).toContain('"count" + 1');
    expect(sql).toContain('RETURNING "count"');
    expect(values).toEqual([
      AUTHOR,
      "user-r",
      "2026-12-01T10:00:00.000Z",
      "2026-12-01T09:00:00.000Z",
      "2026-12-01T09:00:00.000Z",
    ]);
  });

  it.each([
    [MENTION_RATE_LIMIT_PER_HOUR, true],
    [MENTION_RATE_LIMIT_PER_HOUR + 1, false],
  ])("with a count of %i answers %s", async (count, within) => {
    tx.$queryRaw.mockResolvedValue([{ count }]);

    expect(await recordDeliveredMention(tx as never, args)).toBe(within);
  });
});

describe("read state", () => {
  it("marks only the caller's own unread rows in their workspace", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 2 });

    const count = await markNotificationsRead({
      userId: "user-1",
      organizationId: ORG,
      notificationIds: ["n-1", "n-2", "n-of-someone-else"],
    });

    expect(count).toBe(2);
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["n-1", "n-2", "n-of-someone-else"] },
        recipientUserId: "user-1",
        organizationId: ORG,
        readAt: null,
      },
      data: { readAt: expect.any(Date) },
    });
  });

  it("does not query for an empty list", async () => {
    expect(
      await markNotificationsRead({
        userId: "user-1",
        organizationId: ORG,
        notificationIds: [],
      })
    ).toBe(0);
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it("marks everything about one record read", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 3 });

    const count = await markRecordNotificationsRead({
      userId: "user-1",
      organizationId: ORG,
      record: { bookingId: "booking-1" },
    });

    expect(count).toBe(3);
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: {
        recipientUserId: "user-1",
        organizationId: ORG,
        readAt: null,
        mention: { bookingId: "booking-1" },
      },
      data: { readAt: expect.any(Date) },
    });
  });

  it("lists the caller's unread rows about the given comments only, oldest first", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([
      { id: "n-1" },
      { id: "n-2" },
    ] as never);

    expect(
      await getUnreadNotificationIdsForNotes({
        userId: "user-1",
        organizationId: ORG,
        bookingNoteIds: ["note-1", "note-2"],
      })
    ).toEqual(["n-1", "n-2"]);
    expect(db.notification.findMany).toHaveBeenCalledWith({
      where: {
        recipientUserId: "user-1",
        organizationId: ORG,
        readAt: null,
        mention: { bookingNoteId: { in: ["note-1", "note-2"] } },
      },
      select: { id: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 200,
    });
  });

  it("lists nothing, without a query, for a page that shows no comments", async () => {
    expect(
      await getUnreadNotificationIdsForNotes({
        userId: "user-1",
        organizationId: ORG,
        bookingNoteIds: [],
      })
    ).toEqual([]);
    expect(db.notification.findMany).not.toHaveBeenCalled();
  });

  it("counts the caller's unread rows about one record", async () => {
    vi.mocked(db.notification.count).mockResolvedValue(2);

    expect(
      await getUnreadRecordNotificationCount({
        userId: "user-1",
        organizationId: ORG,
        record: { bookingId: "booking-1" },
      })
    ).toBe(2);
    expect(db.notification.count).toHaveBeenCalledWith({
      where: {
        recipientUserId: "user-1",
        organizationId: ORG,
        readAt: null,
        mention: { bookingId: "booking-1" },
      },
    });
  });

  it("counts unread rows per person and workspace", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue({
      id: "membership",
    } as never);
    vi.mocked(db.notification.count).mockResolvedValue(4);

    expect(
      await getUnreadNotificationCount({
        userId: "user-1",
        organizationId: ORG,
      })
    ).toBe(4);
    expect(db.notification.count).toHaveBeenCalledWith({
      where: { recipientUserId: "user-1", organizationId: ORG, readAt: null },
    });
  });

  it("counts zero in a workspace the person has left", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null);
    vi.mocked(db.notification.count).mockResolvedValue(4);

    expect(
      await getUnreadNotificationCount({
        userId: "user-1",
        organizationId: ORG,
      })
    ).toBe(0);
  });
});

describe("getMentionNames", () => {
  it("names current members by display name and everyone else as a former member", async () => {
    vi.mocked(db.userOrganization.findMany).mockResolvedValue([
      {
        userId: "user-a",
        user: { firstName: "Legal", lastName: "Name", displayName: "Sam" },
      },
      {
        userId: "user-b",
        user: { firstName: "Robin", lastName: "Example", displayName: null },
      },
    ] as never);

    const names = await getMentionNames({
      organizationId: ORG,
      userIds: ["user-a", "user-b", "user-left", "user-a"],
    });

    expect(names).toEqual({
      "user-a": "Sam",
      "user-b": "Robin Example",
      "user-left": FORMER_MEMBER_NAME,
    });
    expect(db.userOrganization.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: ORG,
          userId: { in: ["user-a", "user-b", "user-left"] },
        },
      })
    );
  });

  it("does not query without ids", async () => {
    expect(await getMentionNames({ organizationId: ORG, userIds: [] })).toEqual(
      {}
    );
    expect(db.userOrganization.findMany).not.toHaveBeenCalled();
  });

  it("collects the ids from note content", async () => {
    vi.mocked(db.userOrganization.findMany).mockResolvedValue([]);

    const names = await getMentionNamesForNotes({
      organizationId: ORG,
      notes: [
        { content: `hi ${buildMentionTag("user-a")}`, type: "COMMENT" },
        { content: "no mention here", type: "COMMENT" },
        {
          content: `${buildMentionTag("user-b")} ${buildMentionTag("user-a")}`,
          type: "COMMENT",
        },
      ],
    });

    expect(Object.keys(names)).toEqual(["user-a", "user-b"]);
  });

  it("does not parse system notes", async () => {
    vi.mocked(db.userOrganization.findMany).mockResolvedValue([]);

    const names = await getMentionNamesForNotes({
      organizationId: ORG,
      notes: [{ content: `${buildMentionTag("user-c")}`, type: "UPDATE" }],
    });

    expect(names).toEqual({});
    expect(db.userOrganization.findMany).not.toHaveBeenCalled();
  });
});

describe("getMentionedPeople", () => {
  it("lists only current members as members; everyone else is a former member", async () => {
    vi.mocked(db.userOrganization.findMany).mockResolvedValue([
      {
        userId: "user-a",
        user: { firstName: "Sam", lastName: "Example", displayName: null },
      },
    ] as never);

    const people = await getMentionedPeople({
      organizationId: ORG,
      userIds: ["user-a", "user-left", "user-a"],
    });

    expect(people).toEqual({
      names: { "user-a": "Sam Example", "user-left": FORMER_MEMBER_NAME },
      memberIds: ["user-a"],
    });
  });
});

describe("getBookingMentionPickerUserIds", () => {
  const members = [
    { userId: AUTHOR, roles: [OrganizationRoles.BASE] },
    { userId: "user-admin", roles: [OrganizationRoles.ADMIN] },
    { userId: "user-manager", roles: [OrganizationRoles.MANAGER] },
    { userId: "user-base", roles: [OrganizationRoles.BASE] },
  ];
  const booking = {
    status: "RESERVED",
    creatorId: "user-admin",
    custodianUserId: AUTHOR,
    custodianTeamMember: null,
  };

  beforeEach(() => {
    vi.mocked(db.organization.findUnique).mockResolvedValue(
      ALL_TOGGLES_OFF as never
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(booking as never);
    vi.mocked(db.userOrganization.findMany).mockResolvedValue(members as never);
    vi.mocked(db.bookingNote.findMany).mockResolvedValue([
      { userId: "user-manager" },
    ] as never);
  });

  it("offers a restricted author only the people who commented", async () => {
    expect(
      await getBookingMentionPickerUserIds({
        organizationId: ORG,
        bookingId: "booking-1",
        authorUserId: AUTHOR,
      })
    ).toEqual(["user-manager"]);

    expect(db.booking.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", organizationId: ORG },
      })
    );
    expect(db.bookingNote.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          bookingId: "booking-1",
          booking: { organizationId: ORG },
          type: "COMMENT",
          userId: { not: null },
        },
      })
    );
  });

  it("offers everyone who can read the activity once the custody switch is on", async () => {
    vi.mocked(db.organization.findUnique).mockResolvedValue({
      ...ALL_TOGGLES_OFF,
      baseUserCanSeeCustody: true,
    } as never);

    expect(
      await getBookingMentionPickerUserIds({
        organizationId: ORG,
        bookingId: "booking-1",
        authorUserId: AUTHOR,
      })
    ).toEqual(["user-admin", "user-manager"]);
  });

  it("offers nobody to an author who may not comment on the booking", async () => {
    // Custody switch on, so only the author gate can keep this list empty:
    // the author is a restricted member who neither holds the booking nor
    // may see other people's.
    vi.mocked(db.organization.findUnique).mockResolvedValue({
      ...ALL_TOGGLES_OFF,
      baseUserCanSeeCustody: true,
    } as never);
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      ...booking,
      custodianUserId: "user-base",
    } as never);

    expect(
      await getBookingMentionPickerUserIds({
        organizationId: ORG,
        bookingId: "booking-1",
        authorUserId: AUTHOR,
      })
    ).toEqual([]);
  });

  it("narrows the membership read to the submitted ids and the author", async () => {
    await getBookingMentionPickerUserIds({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
      candidateUserIds: ["user-manager"],
    });

    expect(db.userOrganization.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: ORG,
          userId: { in: ["user-manager", AUTHOR] },
        },
      })
    );
  });

  it("offers nobody for a booking in another workspace or an author who is not a member", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValueOnce(null);
    expect(
      await getBookingMentionPickerUserIds({
        organizationId: ORG,
        bookingId: "booking-elsewhere",
        authorUserId: AUTHOR,
      })
    ).toEqual([]);

    expect(
      await getBookingMentionPickerUserIds({
        organizationId: ORG,
        bookingId: "booking-1",
        authorUserId: "user-not-a-member",
      })
    ).toEqual([]);
  });
});

describe("getBookingMentionPicker", () => {
  it("names the offered people, sorts them by name, and offers the Admins group", async () => {
    vi.mocked(db.organization.findUnique).mockResolvedValue({
      ...ALL_TOGGLES_OFF,
      baseUserCanSeeCustody: true,
    } as never);
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "RESERVED",
      creatorId: "user-admin",
      custodianUserId: AUTHOR,
      custodianTeamMember: null,
    } as never);
    vi.mocked(db.bookingNote.findMany).mockResolvedValue([]);
    vi.mocked(db.userOrganization.findMany)
      // The picker's membership read.
      .mockResolvedValueOnce([
        { userId: AUTHOR, roles: [OrganizationRoles.ADMIN] },
        { userId: "user-zoe", roles: [OrganizationRoles.ADMIN] },
        { userId: "user-sam", roles: [OrganizationRoles.OWNER] },
      ] as never)
      // The name read.
      .mockResolvedValueOnce([
        {
          userId: "user-zoe",
          user: { firstName: "Zoe", lastName: "Example", displayName: null },
        },
        {
          userId: "user-sam",
          user: { firstName: "Legal", lastName: "Name", displayName: "Sam" },
        },
      ] as never);

    expect(
      await getBookingMentionPicker({
        organizationId: ORG,
        bookingId: "booking-1",
        authorUserId: AUTHOR,
      })
    ).toEqual({
      users: [
        { id: "user-sam", name: "Sam" },
        { id: "user-zoe", name: "Zoe Example" },
      ],
      groups: [
        {
          id: "group:admins",
          name: "Admins",
          description: "Owners, admins and managers",
        },
      ],
    });
  });

  /** A Base author on a reserved booking they hold, in a workspace with `toggles`. */
  function arrangeBaseAuthor(toggles = ALL_TOGGLES_OFF) {
    vi.mocked(db.organization.findUnique).mockResolvedValue(toggles as never);
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "RESERVED",
      creatorId: AUTHOR,
      custodianUserId: AUTHOR,
      custodianTeamMember: null,
    } as never);
    vi.mocked(db.bookingNote.findMany).mockResolvedValue([]);
    vi.mocked(db.userOrganization.findMany)
      .mockResolvedValueOnce([
        { userId: AUTHOR, roles: [OrganizationRoles.BASE] },
        { userId: "user-admin", roles: [OrganizationRoles.ADMIN] },
      ] as never)
      .mockResolvedValueOnce([] as never);
  }

  it("offers the Admins group to a Base author with the custody switch off, and nobody by name", async () => {
    arrangeBaseAuthor();

    const picker = await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    expect(picker.users).toEqual([]);
    expect(picker.groups.map(({ id }) => id)).toEqual(["group:admins"]);
  });

  it("offers no group on the author's own draft, which nobody else can read", async () => {
    arrangeBaseAuthor();
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "DRAFT",
      creatorId: AUTHOR,
      custodianUserId: AUTHOR,
      custodianTeamMember: null,
    } as never);
    vi.mocked(db.userOrganization.findMany)
      .mockReset()
      .mockResolvedValueOnce([
        { userId: AUTHOR, roles: [OrganizationRoles.ADMIN] },
        { userId: "user-owner", roles: [OrganizationRoles.OWNER] },
      ] as never)
      .mockResolvedValueOnce([] as never);

    const picker = await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    expect(picker).toEqual({ users: [], groups: [] });
  });

  it("offers no group to an author who is the only member of it", async () => {
    arrangeBaseAuthor();
    vi.mocked(db.userOrganization.findMany)
      .mockReset()
      .mockResolvedValueOnce([
        { userId: AUTHOR, roles: [OrganizationRoles.OWNER] },
        { userId: "user-base", roles: [OrganizationRoles.BASE] },
      ] as never)
      .mockResolvedValueOnce([] as never);

    const picker = await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    expect(picker.groups).toEqual([]);
  });

  it("offers no group to an author who may not comment on the booking", async () => {
    arrangeBaseAuthor();
    // Someone else's booking, which a Base member cannot see.
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "RESERVED",
      creatorId: "user-admin",
      custodianUserId: "user-admin",
      custodianTeamMember: null,
    } as never);

    const picker = await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    expect(picker).toEqual({ users: [], groups: [] });
  });
});

describe("getBookingAdminsGroupUserIds", () => {
  const members = [
    { userId: AUTHOR, roles: [OrganizationRoles.MANAGER] },
    { userId: "user-owner", roles: [OrganizationRoles.OWNER] },
    { userId: "user-admin", roles: [OrganizationRoles.ADMIN] },
    { userId: "user-manager", roles: [OrganizationRoles.MANAGER] },
    { userId: "user-base", roles: [OrganizationRoles.BASE] },
    { userId: "user-self", roles: [OrganizationRoles.SELF_SERVICE] },
  ];

  /** The workspace, a booking in `status` and every member. */
  function arrange(
    status: string,
    toggles: object = {
      ...ALL_TOGGLES_OFF,
      baseUserCanSeeBookings: true,
      selfServiceCanSeeBookings: true,
    }
  ) {
    vi.mocked(db.organization.findUnique).mockResolvedValue(toggles as never);
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status,
      creatorId: AUTHOR,
      custodianUserId: AUTHOR,
      custodianTeamMember: null,
    } as never);
    // Reset, so no one-off answer queued by an earlier test leaks in.
    vi.mocked(db.userOrganization.findMany)
      .mockReset()
      .mockResolvedValue(members as never);
  }

  const args = {
    organizationId: ORG,
    bookingId: "booking-1",
    authorUserId: AUTHOR,
  };

  it("reaches owners, admins and managers, never the author, Base or Self Service", async () => {
    // Base and Self Service may see every booking here, so only their role
    // keeps them out of the group.
    arrange("RESERVED");

    expect(await getBookingAdminsGroupUserIds(args)).toEqual([
      "user-owner",
      "user-admin",
      "user-manager",
    ]);
  });

  it("reads only the author and the group's roles from the database", async () => {
    arrange("RESERVED");

    await getBookingAdminsGroupUserIds(args);

    expect(db.userOrganization.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: ORG,
          OR: [
            { userId: AUTHOR },
            {
              roles: {
                hasSome: [
                  OrganizationRoles.OWNER,
                  OrganizationRoles.ADMIN,
                  OrganizationRoles.MANAGER,
                ],
              },
            },
          ],
        },
      })
    );
  });

  it("follows the draft rule: a draft reaches only its creator, never its custodian", async () => {
    arrange("DRAFT");
    // An admin holds the author's draft: custody does not make it theirs.
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "DRAFT",
      creatorId: AUTHOR,
      custodianUserId: "user-admin",
      custodianTeamMember: null,
    } as never);

    expect(await getBookingAdminsGroupUserIds(args)).toEqual([]);
  });

  it("answers null when the author may not comment, so the group stays text", async () => {
    arrange("RESERVED");
    vi.mocked(db.userOrganization.findMany).mockResolvedValue(
      members.filter(({ userId }) => userId !== AUTHOR) as never
    );

    expect(await getBookingAdminsGroupUserIds(args)).toBeNull();
  });
});
