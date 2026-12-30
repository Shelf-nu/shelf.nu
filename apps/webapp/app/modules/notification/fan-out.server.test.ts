/**
 * Tests for the role mention fan-out job: who a role reaches, the batches,
 * the role recorded on each row, what a repeated run does, and a deleted
 * comment. The rules and the row writer run for real; the database answers
 * from mocks, and the announcement and the queue are observed.
 *
 * The guarantees that need the real unique index (a second run inserts
 * nothing; a person named and reached through the role gets one row) are
 * pinned against a real database in `fan-out.server.db.test.ts`.
 *
 * @see {@link file://./fan-out.server.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { FAN_OUT_BATCH_SIZE, fanOutRoleMention } from "./fan-out.server";
import { announceMentions, queueMentionJobs } from "./service.server";
import type * as ServiceModule from "./service.server";

// @vitest-environment node

/** The transaction client the fan-out writes through. */
const tx = {
  $queryRaw: vi.fn(),
  mention: { createManyAndReturn: vi.fn() },
  notification: { createManyAndReturn: vi.fn() },
};

// why: no database in unit tests; each case sets what the queries return
vi.mock("~/database/db.server", () => ({
  db: {
    roleMention: { findFirst: vi.fn() },
    organization: { findUnique: vi.fn() },
    booking: { findFirst: vi.fn() },
    userOrganization: { findMany: vi.fn() },
    bookingNote: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

// why: the announcement publishes to the bus and queues a push, and the
// queue write needs pg-boss; both are observed here, not run
vi.mock("./service.server", async (importOriginal) => ({
  ...(await importOriginal<typeof ServiceModule>()),
  announceMentions: vi.fn(),
  queueMentionJobs: vi.fn(),
}));

// why: keep the info lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const ORG = "org-1";
const AUTHOR = "user-author";
const ROLE_MENTION = {
  role: OrganizationRoles.MANAGER,
  authorUserId: AUTHOR,
  bookingNoteId: "note-1",
  bookingId: "booking-1",
  createdAt: new Date("2026-12-14T10:00:00Z"),
};

/** Members: the author (an admin) and `count` managers. */
function members(count: number) {
  return [
    { userId: AUTHOR, roles: [OrganizationRoles.ADMIN] },
    ...Array.from({ length: count }, (_, n) => ({
      userId: `manager-${n}`,
      roles: [OrganizationRoles.MANAGER],
    })),
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(queueMentionJobs).mockResolvedValue(true);
  vi.mocked(db.roleMention.findFirst).mockResolvedValue(ROLE_MENTION as never);
  vi.mocked(db.organization.findUnique).mockResolvedValue(
    ALL_TOGGLES_OFF as never
  );
  vi.mocked(db.booking.findFirst).mockResolvedValue({
    status: "RESERVED",
    creatorId: AUTHOR,
    custodianUserId: AUTHOR,
    custodianTeamMember: null,
  } as never);
  vi.mocked(db.userOrganization.findMany).mockResolvedValue(
    members(3) as never
  );
  // why: runs the batch's transaction callback against the client above
  vi.mocked(db.$transaction).mockImplementation(((
    callback: (client: typeof tx) => unknown
  ) => callback(tx)) as never);
  // Every id asked about is a member; every row is new.
  tx.$queryRaw.mockImplementation((_strings, ...values: unknown[]) => {
    // The id list arrives as a `Prisma.join` fragment, whose `values` are the
    // ids asked about.
    const ids = values.find(
      (value): value is { values: string[] } =>
        typeof value === "object" && value !== null && "values" in value
    );
    return Promise.resolve((ids?.values ?? []).map((userId) => ({ userId })));
  });
  tx.mention.createManyAndReturn.mockImplementation(
    ({ data }: { data: { mentionedUserId: string }[] }) =>
      Promise.resolve(
        data.map(({ mentionedUserId }) => ({
          id: `mention-${mentionedUserId}`,
          mentionedUserId,
        }))
      )
  );
  tx.notification.createManyAndReturn.mockImplementation(
    ({ data }: { data: { recipientUserId: string }[] }) =>
      Promise.resolve(data.map(({ recipientUserId }) => ({ recipientUserId })))
  );
});

describe("fanOutRoleMention", () => {
  it("reaches the role's members who may read the booking, never the author, and records the role", async () => {
    const written = await fanOutRoleMention({
      roleMentionId: "rm-1",
      organizationId: ORG,
      bookingNoteId: "note-1",
    });

    expect(written).toBe(3);
    // Only the author and the role's members are read.
    expect(db.userOrganization.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: ORG,
          OR: [{ userId: AUTHOR }, { roles: { has: "MANAGER" } }],
        },
      })
    );
    const [{ data, skipDuplicates }] =
      tx.mention.createManyAndReturn.mock.calls[0];
    expect(skipDuplicates).toBe(true);
    expect(
      data.map((row: { mentionedUserId: string }) => row.mentionedUserId)
    ).toEqual(["manager-0", "manager-1", "manager-2"]);
    for (const row of data) {
      expect(row).toMatchObject({
        viaRole: "MANAGER",
        bookingNoteId: "note-1",
        bookingId: "booking-1",
      });
    }
    expect(announceMentions).toHaveBeenCalledWith({
      organizationId: ORG,
      authorUserId: AUTHOR,
      bookingId: "booking-1",
      bookingNoteId: "note-1",
      recipientUserIds: ["manager-0", "manager-1", "manager-2"],
      viaRole: "MANAGER",
    });
  });

  it("writes in batches of 500, one transaction and one announcement each", async () => {
    vi.mocked(db.userOrganization.findMany).mockResolvedValue(
      members(FAN_OUT_BATCH_SIZE + 100) as never
    );

    const written = await fanOutRoleMention({
      roleMentionId: "rm-1",
      organizationId: ORG,
      bookingNoteId: "note-1",
    });

    expect(written).toBe(FAN_OUT_BATCH_SIZE + 100);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(announceMentions).toHaveBeenCalledTimes(2);
    const sizes = vi
      .mocked(announceMentions)
      .mock.calls.map(([args]) => args.recipientUserIds.length);
    expect(sizes).toEqual([FAN_OUT_BATCH_SIZE, 100]);
  });

  it("queues the role mention's email job ten minutes after the comment", async () => {
    await fanOutRoleMention({
      roleMentionId: "rm-1",
      organizationId: ORG,
      bookingNoteId: "note-1",
    });

    expect(queueMentionJobs).toHaveBeenCalledTimes(1);
    const [[job]] = vi.mocked(queueMentionJobs).mock.calls[0];
    expect(job).toMatchObject({
      data: { kind: "email", bookingNoteId: "note-1", roleMentionId: "rm-1" },
      singletonKey: "mention-email:rm-1",
    });
    expect(job.startAfter).toEqual(new Date("2026-12-14T10:10:00Z"));
  });

  it("announces nobody on a second run that inserts nothing, and still queues the email job", async () => {
    tx.mention.createManyAndReturn.mockResolvedValue([]);

    const written = await fanOutRoleMention({
      roleMentionId: "rm-1",
      organizationId: ORG,
      bookingNoteId: "note-1",
    });

    expect(written).toBe(0);
    expect(tx.notification.createManyAndReturn).not.toHaveBeenCalled();
    const [[{ recipientUserIds }]] = vi.mocked(announceMentions).mock.calls;
    expect(recipientUserIds).toEqual([]);
    expect(queueMentionJobs).toHaveBeenCalledTimes(1);
  });

  it("fails, for a retry, when its email job cannot be queued", async () => {
    vi.mocked(queueMentionJobs).mockResolvedValue(false);

    await expect(
      fanOutRoleMention({
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      })
    ).rejects.toThrow("The email for a role mention could not be queued.");
  });

  it("queues the email job on a retry after the author has left, for the rows the first attempt wrote", async () => {
    const job = {
      roleMentionId: "rm-1",
      organizationId: ORG,
      bookingNoteId: "note-1",
    };
    vi.mocked(queueMentionJobs).mockResolvedValueOnce(false);
    await expect(fanOutRoleMention(job)).rejects.toThrow(
      "The email for a role mention could not be queued."
    );
    expect(tx.notification.createManyAndReturn).toHaveBeenCalledTimes(1);

    vi.mocked(db.userOrganization.findMany).mockResolvedValue(
      members(3).filter((member) => member.userId !== AUTHOR) as never
    );
    expect(await fanOutRoleMention(job)).toBe(0);

    expect(tx.notification.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(queueMentionJobs).toHaveBeenCalledTimes(2);
    const [[queued]] = vi.mocked(queueMentionJobs).mock.calls[1];
    expect(queued.data).toEqual({ kind: "email", ...job });
  });

  it("does nothing when the comment was deleted", async () => {
    vi.mocked(db.roleMention.findFirst).mockResolvedValue(null);

    expect(
      await fanOutRoleMention({
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      })
    ).toBe(0);
    expect(db.roleMention.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "rm-1", organizationId: ORG } })
    );
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(queueMentionJobs).not.toHaveBeenCalled();
  });

  it("reaches nobody new when the author has left the workspace, and still queues the email job", async () => {
    // The author's membership is gone; the role's members are still there.
    vi.mocked(db.userOrganization.findMany).mockResolvedValue(
      members(3).filter((member) => member.userId !== AUTHOR) as never
    );

    expect(
      await fanOutRoleMention({
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      })
    ).toBe(0);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(queueMentionJobs).toHaveBeenCalledTimes(1);
  });

  it("reaches nobody new when the booking is gone, and still queues the email job", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(null);

    expect(
      await fanOutRoleMention({
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      })
    ).toBe(0);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(queueMentionJobs).toHaveBeenCalledTimes(1);
  });

  it("reaches nobody new on a draft another person created, and still queues the email job", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: "DRAFT",
      creatorId: AUTHOR,
      custodianUserId: AUTHOR,
      custodianTeamMember: null,
    } as never);

    expect(
      await fanOutRoleMention({
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      })
    ).toBe(0);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(queueMentionJobs).toHaveBeenCalledTimes(1);
  });

  it("fails, for a retry, when a batch cannot be written", async () => {
    tx.mention.createManyAndReturn.mockRejectedValue(new Error("FK violation"));

    await expect(
      fanOutRoleMention({
        roleMentionId: "rm-1",
        organizationId: ORG,
        bookingNoteId: "note-1",
      })
    ).rejects.toThrow("Something went wrong while saving the mentions.");
  });
});
