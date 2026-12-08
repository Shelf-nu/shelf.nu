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
vi.mock("~/database/db.server", () => ({
  db: {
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
  },
}));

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
        pushQueuedAt: null,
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

  it("supports every note table", async () => {
    for (const note of [
      { noteId: "n", assetId: "a" },
      { auditNoteId: "n", auditSessionId: "a" },
      { locationNoteId: "n", locationId: "l" },
    ]) {
      const { tx, client } = makeTx(["user-a"]);
      await createMentionNotifications(
        {
          organizationId: ORG,
          authorUserId: AUTHOR,
          mentionedUserIds: ["user-a"],
          note,
        },
        client
      );
      expect(tx.mention.createMany.mock.calls[0][0].data[0]).toMatchObject(
        note
      );
      expect(tx.mention.findMany.mock.calls[0][0].where).toMatchObject(note);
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
  it("queues every row whose delivery job never ran", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValueOnce([
      { id: "n-1" },
      { id: "n-2" },
    ] as never);
    vi.mocked(scheduler.send).mockResolvedValue("job-id");

    const result = await reconcileUnqueuedNotifications();

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { pushQueuedAt: null } })
    );
    expect(result).toEqual({ scanned: 2, queued: 2 });
  });

  it("reads on in batches until a short one", async () => {
    const full = Array.from({ length: 500 }, (_, index) => ({
      id: `n-${index}`,
    }));
    vi.mocked(db.notification.findMany)
      .mockResolvedValueOnce(full as never)
      .mockResolvedValueOnce([{ id: "n-last" }] as never);
    vi.mocked(scheduler.send).mockResolvedValue("job-id");

    const result = await reconcileUnqueuedNotifications();

    expect(result).toEqual({ scanned: 501, queued: 501 });
    expect(vi.mocked(db.notification.findMany).mock.calls[1][0]).toMatchObject({
      cursor: { id: "n-499" },
      skip: 1,
    });
  });

  it("does nothing when no row waits", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValueOnce([]);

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

  it("skips a booking that went back to draft for anyone but its creator and custodian", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.ADMIN])
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "DRAFT",
      creatorId: "user-creator",
      custodianUserId: "user-custodian",
      custodianTeamMember: null,
    } as never);

    expect(await checkNotificationDelivery(notification)).toEqual({
      deliver: false,
      reason: "notEligible",
    });
  });

  it("fails closed for a row with no mention and for a record kind with no rule", async () => {
    expect(
      await checkNotificationDelivery({ ...notification, mention: null })
    ).toEqual({ deliver: false, reason: "unsupported" });

    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership([OrganizationRoles.OWNER])
    );
    expect(
      await checkNotificationDelivery({
        ...notification,
        mention: { authorUserId: AUTHOR, bookingId: null },
      })
    ).toEqual({ deliver: false, reason: "unsupported" });
  });
});

describe("deliverNotification", () => {
  it("stamps the row once the recipient was checked", async () => {
    vi.mocked(db.notification.findUnique).mockResolvedValue({
      organizationId: ORG,
      recipientUserId: "user-recipient",
      pushQueuedAt: null,
      mention: { authorUserId: AUTHOR, bookingId: "booking-1" },
    } as never);
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null);

    await deliverNotification({ notificationId: "n-1" });

    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "n-1", pushQueuedAt: null },
      data: { pushQueuedAt: expect.any(Date) },
    });
  });

  it("leaves a row that is already stamped or gone alone", async () => {
    vi.mocked(db.notification.findUnique).mockResolvedValueOnce({
      organizationId: ORG,
      recipientUserId: "user-recipient",
      pushQueuedAt: new Date(),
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
