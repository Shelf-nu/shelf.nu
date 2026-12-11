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
  checkNotificationDelivery,
  createMentionNotifications,
  deliverNotification,
  getBookingMentionPickerUserIds,
  getMentionNames,
  getMentionNamesForNotes,
  getUnreadNotificationCount,
  markNotificationsRead,
  markRecordNotificationsRead,
  queueNotifications,
  reconcileUnqueuedNotifications,
} from "./service.server";
import type { NotificationTxClient } from "./service.server";

// @vitest-environment node

// why: no database in unit tests; each case sets what the queries return
vi.mock("~/database/db.server", () => {
  const db = {
    notification: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
    },
    userOrganization: { findFirst: vi.fn(), findMany: vi.fn() },
    organization: { findUnique: vi.fn() },
    booking: { findFirst: vi.fn() },
    bookingNote: { findMany: vi.fn() },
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
  scheduler: { send: vi.fn() },
}));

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
  it("queues one job per notification, keyed so a row has one live job", async () => {
    vi.mocked(scheduler.send).mockResolvedValue("job-id");

    const queued = await queueNotifications(["n-1", "n-2", "n-1"]);

    expect(queued).toBe(2);
    expect(scheduler.send).toHaveBeenCalledTimes(2);
    expect(scheduler.send).toHaveBeenCalledWith(
      QueueNames.notificationQueue,
      { notificationId: "n-1" },
      expect.objectContaining({ singletonKey: "notification:n-1" })
    );
  });

  it("retries a failed delivery with a growing delay", async () => {
    vi.mocked(scheduler.send).mockResolvedValue("job-id");

    await queueNotifications(["n-1"]);

    expect(vi.mocked(scheduler.send).mock.calls[0][2]).toMatchObject({
      retryBackoff: true,
      retryDelay: 30,
      retryLimit: 6,
    });
  });

  it("does not count a row that already has a live job", async () => {
    // pg-boss answers null when the singletonKey is taken
    vi.mocked(scheduler.send).mockResolvedValue(null);

    expect(await queueNotifications(["n-1"])).toBe(0);
  });

  it("never rejects: a queue failure is logged and the rest still queue", async () => {
    vi.mocked(scheduler.send)
      .mockRejectedValueOnce(new Error("queue down"))
      .mockResolvedValueOnce("job-id");

    await expect(queueNotifications(["n-1", "n-2"])).resolves.toBe(1);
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
      .mocked(scheduler.send)
      .mock.calls.map(
        ([, job]) => (job as { notificationId: string }).notificationId
      );

  it("queues every row whose delivery job never ran", async () => {
    serveRows([
      { id: "n-1", deliveryCheckedAt: null },
      { id: "n-2", deliveryCheckedAt: new Date() },
      { id: "n-3", deliveryCheckedAt: null },
    ]);
    vi.mocked(scheduler.send).mockResolvedValue("job-id");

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
    vi.mocked(scheduler.send).mockImplementation(((
      _queue: string,
      job: { notificationId: string }
    ) => {
      // The worker handles each job at once: its row is stamped right away.
      const row = rows.find(({ id }) => id === job.notificationId);
      if (row) row.deliveryCheckedAt = new Date();
      return Promise.resolve("job-id");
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
    expect(scheduler.send).not.toHaveBeenCalled();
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
    }: {
      workspace?: Partial<typeof ALL_TOGGLES_OFF>;
      pushEnabled?: boolean;
    } = {}
  ) =>
    ({
      roles,
      organization: { ...ALL_TOGGLES_OFF, ...workspace },
      user: {
        notificationPreference:
          pushEnabled === undefined ? null : { pushEnabled },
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
    ).toEqual({ deliver: true, push: true });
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
  const unstamped = {
    organizationId: ORG,
    recipientUserId: "user-recipient",
    deliveryCheckedAt: null,
    readAt: null,
    mention: { authorUserId: AUTHOR, bookingId: "booking-1" },
  };
  const adminMembership = {
    roles: [OrganizationRoles.ADMIN],
    organization: ALL_TOGGLES_OFF,
    user: { notificationPreference: null },
  };
  const openBooking = {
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
  });

  it("stamps a delivered row and leaves it unread", async () => {
    vi.mocked(db.notification.findUnique).mockResolvedValue(unstamped as never);
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      adminMembership as never
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue(openBooking as never);

    await deliverNotification({ notificationId: "n-1" });

    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "n-1", deliveryCheckedAt: null },
      data: { deliveryCheckedAt: expect.any(Date) },
    });
    expect(Logger.info).not.toHaveBeenCalled();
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
        { content: `hi ${buildMentionTag("user-a")}` },
        { content: "no mention here" },
        {
          content: `${buildMentionTag("user-b")} ${buildMentionTag("user-a")}`,
        },
      ],
    });

    expect(Object.keys(names)).toEqual(["user-a", "user-b"]);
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
