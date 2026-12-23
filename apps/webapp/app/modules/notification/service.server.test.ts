/**
 * Tests for the notification service: writing mention rows in a caller's
 * transaction, announcing them and queueing their jobs after the commit, the
 * check made before an email, read state, names and the picker.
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
import { publishNotificationsChangedToMany } from "./live-update.server";
import {
  FORMER_MEMBER_NAME,
  MENTION_EMAIL_DELAY_SECONDS,
  announceMentions,
  checkNotificationDelivery,
  createMentionNotifications,
  createRoleMentions,
  getBookingMentionPickerUserIds,
  getBookingMentionPicker,
  getMentionNames,
  getMentionNamesForNotes,
  getMentionedPeople,
  getUnreadNotificationCount,
  getUnreadNotificationIdsForNotes,
  loadBookingMentionContext,
  markNotificationsRead,
  markRecordNotificationsRead,
  mentionEmailJob,
  mentionFanOutJob,
  queueMentionJobs,
} from "./service.server";
import type { NotificationTxClient } from "./service.server";
import { sendPush } from "../push/service.server";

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
  QueueNames: {
    mentionQueue: "mention-queue",
    mentionEmailQueue: "mention-email-queue",
  },
  scheduler: { send: vi.fn(), insert: vi.fn() },
}));

// why: sending a push queues a pg-boss job; the message handed over is what
// these tests assert on
vi.mock("../push/service.server", () => ({ sendPush: vi.fn() }));

// why: publishing goes through the cross-machine notification bus; the
// recipients handed over are what these tests assert on
vi.mock("./live-update.server", () => ({
  publishNotificationsChanged: vi.fn(),
  publishNotificationsChangedToMany: vi.fn(),
}));

// why: keep expected failures out of the test output and assert on them
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const ORG = "org-1";
const AUTHOR = "user-author";
const NOTE = { bookingNoteId: "note-1", bookingId: "booking-1" };

/**
 * A transaction client whose membership query answers with `memberIds`, and
 * whose inserts return every row they were given unless told otherwise.
 */
function makeTx(memberIds: string[]) {
  const tx = {
    $queryRaw: vi
      .fn()
      .mockResolvedValue(memberIds.map((userId) => ({ userId }))),
    mention: {
      createManyAndReturn: vi.fn(
        ({ data }: { data: { mentionedUserId: string }[] }) =>
          Promise.resolve(
            data.map(({ mentionedUserId }) => ({
              id: `mention-${mentionedUserId}`,
              mentionedUserId,
            }))
          )
      ),
    },
    notification: {
      createManyAndReturn: vi.fn(
        ({ data }: { data: { recipientUserId: string }[] }) =>
          Promise.resolve(
            data.map(({ recipientUserId }) => ({ recipientUserId }))
          )
      ),
    },
    roleMention: {
      createManyAndReturn: vi.fn(({ data }: { data: { role: string }[] }) =>
        Promise.resolve(
          data.map(({ role }) => ({ id: `role-mention-${role}`, role }))
        )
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

    expect(tx.mention.createManyAndReturn).toHaveBeenCalledWith({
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
      select: { id: true, mentionedUserId: true },
    });
    expect(tx.notification.createManyAndReturn).toHaveBeenCalledWith({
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
      select: { recipientUserId: true },
    });
    expect(ids).toEqual(["user-a", "user-b"]);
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

    const [{ data }] = tx.mention.createManyAndReturn.mock.calls[0];
    expect(
      data.map((row: { mentionedUserId: string }) => row.mentionedUserId)
    ).toEqual(["user-a"]);
    // The author never reaches the membership query at all.
    expect(JSON.stringify(tx.$queryRaw.mock.calls[0])).not.toContain(AUTHOR);
  });

  it("returns only the people this call wrote a row for, so a repeat announces nobody twice", async () => {
    const { tx, client } = makeTx(["user-a", "user-b"]);
    // user-a is already mentioned in this note: the unique index skips them.
    tx.mention.createManyAndReturn.mockResolvedValueOnce([
      { id: "mention-user-b", mentionedUserId: "user-b" },
    ]);

    const ids = await createMentionNotifications(
      {
        organizationId: ORG,
        authorUserId: AUTHOR,
        mentionedUserIds: ["user-a", "user-b"],
        note: NOTE,
      },
      client
    );

    expect(ids).toEqual(["user-b"]);
    const [{ data }] = tx.notification.createManyAndReturn.mock.calls[0];
    expect(data).toHaveLength(1);
  });

  it("marks the rows a role mention wrote with the role", async () => {
    const { tx, client } = makeTx(["user-a"]);

    await createMentionNotifications(
      {
        organizationId: ORG,
        authorUserId: AUTHOR,
        mentionedUserIds: ["user-a"],
        note: NOTE,
        viaRole: "BASE",
      },
      client
    );

    const [{ data }] = tx.mention.createManyAndReturn.mock.calls[0];
    expect(data[0]).toMatchObject({
      mentionedUserId: "user-a",
      viaRole: "BASE",
    });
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
    expect(tx.mention.createManyAndReturn).not.toHaveBeenCalled();
    expect(tx.notification.createManyAndReturn).not.toHaveBeenCalled();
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
      expect(tx.mention.createManyAndReturn).not.toHaveBeenCalled();
      expect(tx.notification.createManyAndReturn).not.toHaveBeenCalled();
    }
  });
});

describe("createRoleMentions", () => {
  it("writes one row per role, each role once", async () => {
    const { tx, client } = makeTx([]);

    const rows = await createRoleMentions(
      {
        organizationId: ORG,
        authorUserId: AUTHOR,
        roles: ["BASE", "MANAGER", "BASE"],
        note: NOTE,
      },
      client
    );

    expect(tx.roleMention.createManyAndReturn).toHaveBeenCalledWith({
      data: [
        { organizationId: ORG, authorUserId: AUTHOR, role: "BASE", ...NOTE },
        { organizationId: ORG, authorUserId: AUTHOR, role: "MANAGER", ...NOTE },
      ],
      skipDuplicates: true,
      select: { id: true, role: true },
    });
    expect(rows.map(({ role }) => role)).toEqual(["BASE", "MANAGER"]);
  });

  it("writes nothing for a comment with no role", async () => {
    const { tx, client } = makeTx([]);
    expect(
      await createRoleMentions(
        { organizationId: ORG, authorUserId: AUTHOR, roles: [], note: NOTE },
        client
      )
    ).toEqual([]);
    expect(tx.roleMention.createManyAndReturn).not.toHaveBeenCalled();
  });
});

describe("announceMentions", () => {
  beforeEach(() => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      name: "Shoot day",
    } as never);
    vi.mocked(db.userOrganization.findMany).mockResolvedValue([
      {
        userId: AUTHOR,
        user: { firstName: "Robin", lastName: "Example", displayName: null },
      },
    ] as never);
  });

  it("tells every recipient's tabs and sends one push to all of them", async () => {
    await announceMentions({
      organizationId: ORG,
      authorUserId: AUTHOR,
      bookingId: "booking-1",
      bookingNoteId: "note-1",
      recipientUserIds: ["user-a", "user-b", "user-a"],
    });

    expect(publishNotificationsChangedToMany).toHaveBeenCalledWith({
      userIds: ["user-a", "user-b"],
      organizationId: ORG,
      reason: "created",
    });
    expect(sendPush).toHaveBeenCalledTimes(1);
    const [push] = vi.mocked(sendPush).mock.calls[0];
    expect(push.userIds).toEqual(["user-a", "user-b"]);
    expect(push.body).toBe("Robin Example mentioned you in a comment.");
    expect(push.url).toContain("orgId=org-1");
    expect(push.url).toContain("comment=note-1");
  });

  it("says the push came through the role for a role mention", async () => {
    await announceMentions({
      organizationId: ORG,
      authorUserId: AUTHOR,
      bookingId: "booking-1",
      bookingNoteId: "note-1",
      recipientUserIds: ["user-a"],
      viaRole: "BASE",
    });

    const [push] = vi.mocked(sendPush).mock.calls[0];
    expect(push.body).toBe("Robin Example mentioned Base users in a comment.");
  });

  it("does nothing for nobody", async () => {
    await announceMentions({
      organizationId: ORG,
      authorUserId: AUTHOR,
      bookingId: "booking-1",
      bookingNoteId: "note-1",
      recipientUserIds: [],
    });

    expect(publishNotificationsChangedToMany).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("never rejects: a failed read is logged and the push is skipped", async () => {
    vi.mocked(db.booking.findFirst).mockRejectedValue(new Error("down"));

    await expect(
      announceMentions({
        organizationId: ORG,
        authorUserId: AUTHOR,
        bookingId: "booking-1",
        bookingNoteId: "note-1",
        recipientUserIds: ["user-a"],
      })
    ).resolves.toBeUndefined();
    expect(Logger.error).toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });
});

describe("the mention queue jobs", () => {
  it("runs a comment's email job ten minutes after the comment, keyed by the comment", () => {
    const commentedAt = new Date("2026-12-14T10:00:00Z");
    const job = mentionEmailJob(
      { organizationId: ORG, bookingNoteId: "note-1" },
      commentedAt
    );

    // Its own queue: emails never wait behind fan-out jobs, nor go through
    // the shared email queue.
    expect(job).toMatchObject({
      name: QueueNames.mentionEmailQueue,
      data: { kind: "email", organizationId: ORG, bookingNoteId: "note-1" },
      singletonKey: "mention-email:note-1",
      retryLimit: 3,
      // Sending up to 50 emails, behind the jobs fetched with it.
      expireInSeconds: 30 * 60,
    });
    expect(job.startAfter).toEqual(
      new Date(commentedAt.getTime() + MENTION_EMAIL_DELAY_SECONDS * 1000)
    );
  });

  it("keys a role mention's email job by the role mention, so it never waits on the comment's", () => {
    const job = mentionEmailJob(
      { organizationId: ORG, bookingNoteId: "note-1", roleMentionId: "rm-1" },
      new Date()
    );
    expect(job.singletonKey).toBe("mention-email:rm-1");
  });

  it("keys a fan-out job by its role mention", () => {
    expect(
      mentionFanOutJob({
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      })
    ).toMatchObject({
      name: QueueNames.mentionQueue,
      data: {
        kind: "fanOut",
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      },
      singletonKey: "mention-fanout:rm-1",
    });
  });

  it("queues every job in one write", async () => {
    const jobs = [
      mentionEmailJob(
        { organizationId: ORG, bookingNoteId: "note-1" },
        new Date()
      ),
      mentionFanOutJob({
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      }),
    ];

    expect(await queueMentionJobs(jobs)).toBe(true);
    expect(scheduler.insert).toHaveBeenCalledTimes(1);
    expect(scheduler.insert).toHaveBeenCalledWith(jobs);
  });

  it("never rejects: a failed queue write is logged with every job's ids", async () => {
    vi.mocked(scheduler.insert).mockRejectedValueOnce(new Error("down"));

    expect(
      await queueMentionJobs([
        mentionFanOutJob({
          roleMentionId: "rm-1",
          organizationId: ORG,
          bookingNoteId: "note-1",
        }),
      ])
    ).toBe(false);
    const [logged] = vi.mocked(Logger.error).mock.calls[0];
    expect(JSON.stringify(logged)).toContain("rm-1");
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

  it("reads the author and the members of the picked roles when a comment is saved with role chips", async () => {
    const context = await loadBookingMentionContext({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
      withCommentAuthors: false,
      onlyRoles: [OrganizationRoles.BASE, OrganizationRoles.MANAGER],
    });

    expect(db.userOrganization.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: ORG,
          OR: [
            { userId: AUTHOR },
            {
              roles: {
                hasSome: [OrganizationRoles.BASE, OrganizationRoles.MANAGER],
              },
            },
          ],
        },
      })
    );
    // Without the author in the read, every role chip would be refused.
    expect(context?.author.userId).toBe(AUTHOR);
  });
});

describe("getBookingMentionPicker", () => {
  /** The name read the picker makes for the offered people. */
  const namesRead = [
    {
      userId: "user-zoe",
      user: {
        firstName: "Zoe",
        lastName: "Example",
        displayName: null,
        username: "clx9z3k2p0001abcd1234efgh",
        teamMembers: [{ name: "Zo from Stores" }],
      },
    },
    {
      userId: "user-sam",
      user: {
        firstName: "Legal",
        lastName: "Name",
        displayName: "Sam",
        username: "sam",
        teamMembers: [],
      },
    },
  ];

  /** An admin author on a reserved booking, with `members` in the workspace. */
  function arrange(members: { userId: string; roles: OrganizationRoles[] }[]) {
    vi.mocked(db.organization.findUnique).mockResolvedValue({
      ...ALL_TOGGLES_OFF,
      baseUserCanSeeCustody: true,
    } as never);
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "RESERVED",
      creatorId: "user-zoe",
      custodianUserId: AUTHOR,
      custodianTeamMember: null,
    } as never);
    vi.mocked(db.bookingNote.findMany).mockResolvedValue([]);
    // The author's own membership, then the members offered, then their names.
    vi.mocked(db.userOrganization.findMany)
      .mockResolvedValueOnce(
        members.filter(({ userId }) => userId === AUTHOR) as never
      )
      .mockResolvedValueOnce(members as never)
      .mockResolvedValueOnce(namesRead as never);
  }

  it("names the offered people, with every word they are found by, sorted by name", async () => {
    arrange([
      { userId: AUTHOR, roles: [OrganizationRoles.ADMIN] },
      { userId: "user-zoe", roles: [OrganizationRoles.ADMIN] },
      { userId: "user-sam", roles: [OrganizationRoles.OWNER] },
    ]);

    const picker = await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    expect(picker.users).toEqual([
      {
        id: "user-sam",
        name: "Sam",
        terms: ["Sam", "Legal", "Name", "Legal Name", "sam"],
      },
      {
        id: "user-zoe",
        name: "Zoe Example",
        terms: [
          "Zoe Example",
          "Zo from Stores",
          "Zoe",
          "Example",
          "clx9z3k2p0001abcd1234efgh",
        ],
      },
    ]);
    // The name read is scoped to the workspace's own team member names.
    expect(
      vi.mocked(db.userOrganization.findMany).mock.calls[2][0]
    ).toMatchObject({
      select: {
        user: {
          select: {
            teamMembers: {
              where: { organizationId: ORG, deletedAt: null },
            },
          },
        },
      },
    });
  });

  it("sends an author who may not open team member pages only names they can already see", async () => {
    arrange([
      { userId: AUTHOR, roles: [OrganizationRoles.BASE] },
      { userId: "user-zoe", roles: [OrganizationRoles.ADMIN] },
      { userId: "user-sam", roles: [OrganizationRoles.OWNER] },
    ]);
    // A Base author on a booking they hold, with the member list open to them.
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "RESERVED",
      creatorId: AUTHOR,
      custodianUserId: AUTHOR,
      custodianTeamMember: null,
    } as never);

    const picker = await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    // Only the display name: no legal name, no username, and not the team
    // member name, which can hold the legal name.
    expect(picker.users).toEqual([
      { id: "user-sam", name: "Sam", terms: ["Sam"] },
      { id: "user-zoe", name: "Zoe Example", terms: ["Zoe Example"] },
    ]);
  });

  it("reads only the commenters' memberships for an author who may not see the member list", async () => {
    arrange([
      { userId: AUTHOR, roles: [OrganizationRoles.BASE] },
      { userId: "user-zoe", roles: [OrganizationRoles.ADMIN] },
    ]);
    // A Base author, the member list closed to them, on a booking they hold.
    vi.mocked(db.organization.findUnique).mockResolvedValue(
      ALL_TOGGLES_OFF as never
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "RESERVED",
      creatorId: AUTHOR,
      custodianUserId: AUTHOR,
      custodianTeamMember: null,
    } as never);
    vi.mocked(db.bookingNote.findMany).mockResolvedValue([
      { userId: "user-zoe" },
    ] as never);

    await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    const reads = vi.mocked(db.userOrganization.findMany).mock.calls;
    // First the author alone, then the commenters (and the author): never
    // the whole workspace.
    expect(reads[0][0]).toMatchObject({
      where: { organizationId: ORG, userId: { in: [AUTHOR] } },
    });
    expect(reads[1][0]).toMatchObject({
      where: { organizationId: ORG, userId: { in: ["user-zoe", AUTHOR] } },
    });
  });

  it("offers an admin the roles that reach someone here, never the owner", async () => {
    arrange([
      { userId: AUTHOR, roles: [OrganizationRoles.ADMIN] },
      { userId: "user-zoe", roles: [OrganizationRoles.ADMIN] },
      { userId: "user-sam", roles: [OrganizationRoles.OWNER] },
      { userId: "user-manager", roles: [OrganizationRoles.MANAGER] },
    ]);

    const picker = await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    // No Base or Self service member may read this booking; the owner is
    // never offered as a role.
    expect(picker.roles).toEqual([
      { id: "role:ADMIN", name: "Administrators", terms: ["Administrator"] },
      { id: "role:MANAGER", name: "Managers", terms: ["Manager"] },
    ]);
  });

  it("does not offer a role whose only member is the author", async () => {
    arrange([
      { userId: AUTHOR, roles: [OrganizationRoles.MANAGER] },
      { userId: "user-zoe", roles: [OrganizationRoles.ADMIN] },
    ]);

    const picker = await getBookingMentionPicker({
      organizationId: ORG,
      bookingId: "booking-1",
      authorUserId: AUTHOR,
    });

    expect(picker.roles.map(({ id }) => id)).toEqual(["role:ADMIN"]);
  });

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "offers a %s author no role",
    async (role) => {
      arrange([
        { userId: AUTHOR, roles: [role] },
        { userId: "user-zoe", roles: [OrganizationRoles.ADMIN] },
      ]);

      const picker = await getBookingMentionPicker({
        organizationId: ORG,
        bookingId: "booking-1",
        authorUserId: AUTHOR,
      });

      expect(picker.roles).toEqual([]);
    }
  );

  it("offers nothing to an author who may not comment on the booking", async () => {
    vi.mocked(db.organization.findUnique).mockResolvedValue(
      ALL_TOGGLES_OFF as never
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "RESERVED",
      creatorId: "user-admin",
      custodianUserId: "user-admin",
      custodianTeamMember: null,
    } as never);
    vi.mocked(db.bookingNote.findMany).mockResolvedValue([]);
    vi.mocked(db.userOrganization.findMany).mockResolvedValueOnce([
      { userId: AUTHOR, roles: [OrganizationRoles.BASE] },
      { userId: "user-admin", roles: [OrganizationRoles.ADMIN] },
    ] as never);
    vi.mocked(db.userOrganization.findMany).mockResolvedValueOnce([] as never);

    expect(
      await getBookingMentionPicker({
        organizationId: ORG,
        bookingId: "booking-1",
        authorUserId: AUTHOR,
      })
    ).toEqual({ users: [], roles: [] });
  });
});
