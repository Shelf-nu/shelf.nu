/**
 * Tests for `createBookingComment`: a comment with mentions.
 *
 * Whether a comment mentions someone is asserted on the parsed Markdoc tree
 * of the content that is stored, never on the string: a mention exists only
 * if the parser finds a `mention` tag.
 *
 * @see {@link file://./service.server.ts}
 */
import Markdoc from "@markdoc/markdoc";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import {
  announceMentions,
  createMentionNotifications,
  createRoleMentions,
  getBookingMentionPickerUserIds,
  getMentionNames,
  loadBookingMentionContext,
  queueMentionJobs,
} from "~/modules/notification/service.server";
import type * as ServiceModule from "~/modules/notification/service.server";
import { VALIDATION_ERROR } from "~/utils/error";
import {
  MAX_MENTIONS_PER_NOTE,
  ROLE_MENTIONED_TWICE_MESSAGE,
  TOO_MANY_MENTIONS_MESSAGE,
} from "~/utils/mention-markdoc";
import { createBookingComment } from "./service.server";

// @vitest-environment node

/** The transaction client the service is handed. */
const tx = {
  booking: { findFirst: vi.fn() },
  bookingNote: { create: vi.fn() },
};

// why: no database in unit tests; `$transaction` runs its callback with a
// client the test can tell apart from the global one
vi.mock("~/database/db.server", () => ({
  db: { $transaction: vi.fn() },
}));

// why: who the picker offers, the rows a mention writes and what happens after
// the commit are tested in the notification service; here each case sets the
// picker's answer and asserts on what this service hands over. The job
// builders stay real, so the queued jobs are the real ones.
vi.mock("~/modules/notification/service.server", async (importOriginal) => ({
  ...(await importOriginal<typeof ServiceModule>()),
  getMentionNames: vi.fn(),
  getBookingMentionPickerUserIds: vi.fn(),
  loadBookingMentionContext: vi.fn(),
  createMentionNotifications: vi.fn(),
  createRoleMentions: vi.fn(),
  announceMentions: vi.fn(),
  queueMentionJobs: vi.fn(),
}));

// why: the job builders name the queue; pg-boss itself is never reached
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: {
    mentionQueue: "mention-queue",
    mentionEmailQueue: "mention-email-queue",
  },
  scheduler: { insert: vi.fn() },
}));

const ALICE = "5f0c8a52-3d0e-4a53-9a4e-1f6c2f1f8a01";
const BOB = "clx9z3k2p0001abcd1234efgh";
/** When the comment in these tests is written. */
const WRITTEN = new Date("2026-12-14T10:00:00Z");
const BASE = {
  userId: "user-author",
  bookingId: "booking-1",
  organizationId: "org-1",
};

/** The ids of every `mention` tag the parser finds in a stored comment. */
const mentionIdsIn = (content: string) =>
  [...Markdoc.parse(content).walk()]
    .filter((node) => node.type === "tag" && node.tag === "mention")
    .map((node) => node.attributes.id as string);

/** Every `mention` tag the parser finds: `user:<id>` or `role:<role>`. */
const mentionsIn = (content: string) =>
  [...Markdoc.parse(content).walk()]
    .filter((node) => node.type === "tag" && node.tag === "mention")
    .map((node) =>
      node.attributes.role
        ? `role:${node.attributes.role as string}`
        : `user:${node.attributes.id as string}`
    );

/** What the author's membership and the booking look like to the rules. */
function authorContext(roles: string[]) {
  return {
    author: { userId: "user-author", roles },
    members: [{ userId: "user-author", roles }],
    record: {
      kind: "booking" as const,
      status: "RESERVED",
      creatorId: "user-author",
      custodianUserId: null,
      custodianTeamMember: null,
    },
    workspace: {
      selfServiceCanSeeBookings: false,
      baseUserCanSeeBookings: false,
      selfServiceCanSeeCustody: false,
      baseUserCanSeeCustody: false,
      managersCanEditAssets: false,
    },
    commentAuthorIds: [],
  };
}

/** The content the service stored. */
const storedContent = () =>
  tx.bookingNote.create.mock.calls[0][0].data.content as string;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.$transaction).mockImplementation(((
    run: (client: typeof tx) => unknown
  ) => run(tx)) as never);
  tx.booking.findFirst.mockResolvedValue({ id: "booking-1" });
  tx.bookingNote.create.mockResolvedValue({ id: "note-1", createdAt: WRITTEN });
  vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue([ALICE, BOB]);
  vi.mocked(loadBookingMentionContext).mockResolvedValue(
    authorContext(["ADMIN"]) as never
  );
  // Everyone picked is still a member when the rows are written.
  vi.mocked(createMentionNotifications).mockImplementation(
    ({ mentionedUserIds }) => Promise.resolve([...mentionedUserIds])
  );
  vi.mocked(createRoleMentions).mockResolvedValue([]);
  vi.mocked(queueMentionJobs).mockResolvedValue(true);
});

describe("createBookingComment", () => {
  it("stores a mention tag for a picked person and notifies them", async () => {
    await createBookingComment({
      ...BASE,
      content: "hi @[0], see @[1]",
      mentionUserIds: [ALICE, BOB],
    });

    expect(mentionIdsIn(storedContent())).toEqual([ALICE, BOB]);
    expect(createMentionNotifications).toHaveBeenCalledWith(
      {
        organizationId: "org-1",
        authorUserId: "user-author",
        mentionedUserIds: [ALICE, BOB],
        note: { bookingNoteId: "note-1", bookingId: "booking-1" },
      },
      tx
    );
  });

  it("checks the submitted ids against what the picker offers this author on this booking", async () => {
    await createBookingComment({
      ...BASE,
      content: "@[0]",
      mentionUserIds: [ALICE, ALICE, "not an id", 7],
    });

    expect(getBookingMentionPickerUserIds).toHaveBeenCalledWith({
      organizationId: "org-1",
      bookingId: "booking-1",
      authorUserId: "user-author",
      candidateUserIds: [ALICE],
    });
  });

  it("refuses a chip for someone the picker no longer offers, naming them, and writes nothing", async () => {
    vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue([BOB]);
    vi.mocked(getMentionNames).mockResolvedValue({ [ALICE]: "Alice Example" });

    await expect(
      createBookingComment({
        ...BASE,
        content: "hi @[0] and @[1]",
        mentionUserIds: [ALICE, BOB],
      })
    ).rejects.toMatchObject({
      status: 400,
      // The toast says what happened; the form shows why.
      title: "Comment not saved",
      message:
        "Alice Example can no longer be mentioned here. Remove the mention and send again.",
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(createMentionNotifications).not.toHaveBeenCalled();
    expect(queueMentionJobs).not.toHaveBeenCalled();
  });

  it("names nobody to an author who may not open team member pages", async () => {
    vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue([]);
    vi.mocked(loadBookingMentionContext).mockResolvedValue(
      authorContext(["BASE"]) as never
    );

    await expect(
      createBookingComment({
        ...BASE,
        content: "@[0]",
        mentionUserIds: [ALICE],
      })
    ).rejects.toMatchObject({
      status: 400,
      message:
        "Someone in this comment can no longer be mentioned here. Remove the mention and send again.",
    });
    expect(getMentionNames).not.toHaveBeenCalled();
  });

  it("names everyone it refuses, in one sentence", async () => {
    vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue([]);
    vi.mocked(getMentionNames).mockResolvedValue({
      [ALICE]: "Alice Example",
      [BOB]: "Former member",
    });

    await expect(
      createBookingComment({
        ...BASE,
        content: "@[0] @[1]",
        mentionUserIds: [ALICE, BOB],
      })
    ).rejects.toThrow(
      "Alice Example and Former member can no longer be mentioned here."
    );
  });

  it(`refuses an eleventh person with a field error, and writes nothing`, async () => {
    const ids = Array.from(
      { length: MAX_MENTIONS_PER_NOTE + 1 },
      (_, index) => `user-${index}`
    );
    vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue(ids);

    await expect(
      createBookingComment({
        ...BASE,
        content: ids.map((_, index) => `@[${index}]`).join(" "),
        mentionUserIds: ids,
      })
    ).rejects.toMatchObject({
      status: 400,
      message: TOO_MANY_MENTIONS_MESSAGE,
      additionalData: {
        [VALIDATION_ERROR]: { content: { message: TOO_MANY_MENTIONS_MESSAGE } },
      },
    });
    expect(MAX_MENTIONS_PER_NOTE).toBe(10);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("stores exactly ten people, with no placeholder left", async () => {
    const ids = Array.from(
      { length: MAX_MENTIONS_PER_NOTE },
      (_, index) => `user-${index}`
    );
    vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue(ids);

    await createBookingComment({
      ...BASE,
      content: ids.map((_, index) => `@[${index}]`).join(" "),
      mentionUserIds: ids,
    });

    expect(mentionIdsIn(storedContent())).toEqual(ids);
    expect(storedContent()).not.toMatch(/@\[\d+\]/);
  });

  it("refuses a request that submits far more ids than a comment can mention", async () => {
    await expect(
      createBookingComment({
        ...BASE,
        content: "hi",
        mentionUserIds: Array.from({ length: 51 }, (_, i) => `user-${i}`),
      })
    ).rejects.toMatchObject({ status: 400 });

    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("writes the note and its notifications in one transaction, and tells people and queues jobs only after it commits", async () => {
    const order: string[] = [];
    vi.mocked(db.$transaction).mockImplementation((async (
      run: (client: typeof tx) => Promise<unknown>
    ) => {
      const result = await run(tx);
      order.push("commit");
      return result;
    }) as never);
    tx.bookingNote.create.mockImplementation(() => {
      order.push("note");
      return Promise.resolve({ id: "note-1", createdAt: WRITTEN });
    });
    vi.mocked(createMentionNotifications).mockImplementation(() => {
      order.push("notifications");
      return Promise.resolve([ALICE]);
    });
    vi.mocked(announceMentions).mockImplementation(() => {
      order.push("announce");
      return Promise.resolve();
    });
    vi.mocked(queueMentionJobs).mockImplementation(() => {
      order.push("queue");
      return Promise.resolve(true);
    });

    await createBookingComment({
      ...BASE,
      content: "@[0]",
      mentionUserIds: [ALICE],
    });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      "note",
      "notifications",
      "commit",
      "announce",
      "queue",
    ]);
    expect(announceMentions).toHaveBeenCalledWith({
      organizationId: "org-1",
      authorUserId: "user-author",
      bookingId: "booking-1",
      bookingNoteId: "note-1",
      recipientUserIds: [ALICE],
    });
    const [jobs] = vi.mocked(queueMentionJobs).mock.calls[0];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      data: { kind: "email", bookingNoteId: "note-1", organizationId: "org-1" },
      startAfter: new Date("2026-12-14T10:10:00Z"),
    });
  });

  it("refuses, and rolls back, a comment whose person left before the rows were written", async () => {
    // Bob passed the picker check but is no longer a member at the write.
    vi.mocked(createMentionNotifications).mockResolvedValue([ALICE]);
    vi.mocked(getMentionNames).mockResolvedValue({ [BOB]: "Bob Example" });

    await expect(
      createBookingComment({
        ...BASE,
        content: "hi @[0] and @[1]",
        mentionUserIds: [ALICE, BOB],
      })
    ).rejects.toMatchObject({
      status: 400,
      message:
        "Bob Example can no longer be mentioned here. Remove the mention and send again.",
    });
    expect(announceMentions).not.toHaveBeenCalled();
    expect(queueMentionJobs).not.toHaveBeenCalled();
  });

  it("names the people who left only after the transaction has ended", async () => {
    vi.mocked(createMentionNotifications).mockResolvedValue([ALICE]);
    const order: string[] = [];
    vi.mocked(db.$transaction).mockImplementationOnce((async (
      run: (client: typeof tx) => Promise<unknown>
    ) => {
      try {
        return await run(tx);
      } finally {
        order.push("transaction ended");
      }
    }) as never);
    vi.mocked(getMentionNames).mockImplementationOnce(() => {
      order.push("names read");
      return Promise.resolve({ [BOB]: "Bob Example" });
    });

    await expect(
      createBookingComment({
        ...BASE,
        content: "hi @[0] and @[1]",
        mentionUserIds: [ALICE, BOB],
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(order).toEqual(["transaction ended", "names read"]);
  });

  it("tells nobody and queues nothing when the transaction rolls back", async () => {
    vi.mocked(createMentionNotifications).mockRejectedValue(
      new Error("insert failed")
    );

    await expect(
      createBookingComment({
        ...BASE,
        content: "@[0]",
        mentionUserIds: [ALICE],
      })
    ).rejects.toThrow("Something went wrong while creating a booking note");

    expect(announceMentions).not.toHaveBeenCalled();
    expect(queueMentionJobs).not.toHaveBeenCalled();
  });

  it("skips the picker read for a comment with no ids", async () => {
    await createBookingComment({ ...BASE, content: "plain comment" });

    expect(getBookingMentionPickerUserIds).not.toHaveBeenCalled();
    expect(storedContent()).toBe("plain comment");
  });
});

/**
 * An admin author on a booking every role may read, with one member holding
 * each role a group can be: every role group is offered.
 */
function roleGroupContext() {
  const context = authorContext(["ADMIN"]);
  return {
    ...context,
    members: [
      ...context.members,
      { userId: "user-admin", roles: ["ADMIN"] },
      { userId: "user-manager", roles: ["MANAGER"] },
      { userId: "user-base", roles: ["BASE"] },
      { userId: "user-self", roles: ["SELF_SERVICE"] },
    ],
    workspace: {
      ...context.workspace,
      selfServiceCanSeeBookings: true,
      baseUserCanSeeBookings: true,
    },
  };
}

describe("createBookingComment with a role", () => {
  beforeEach(() => {
    vi.mocked(loadBookingMentionContext).mockResolvedValue(
      roleGroupContext() as never
    );
    vi.mocked(createRoleMentions).mockResolvedValue([
      { id: "rm-1", role: "BASE" },
    ]);
  });

  it("stores one role tag, writes its row, and queues its fan-out job after the commit", async () => {
    await createBookingComment({
      ...BASE,
      content: "ask @[0]",
      mentionUserIds: ["role:BASE"],
    });

    expect(mentionsIn(storedContent())).toEqual(["role:BASE"]);
    expect(createRoleMentions).toHaveBeenCalledWith(
      {
        organizationId: "org-1",
        authorUserId: "user-author",
        roles: ["BASE"],
        note: { bookingNoteId: "note-1", bookingId: "booking-1" },
      },
      tx
    );
    // A role-only comment reads no people picker; the role's members get
    // their rows from the fan-out job.
    expect(getBookingMentionPickerUserIds).not.toHaveBeenCalled();
    const [jobs] = vi.mocked(queueMentionJobs).mock.calls[0];
    expect(jobs).toEqual([
      expect.objectContaining({
        data: {
          kind: "fanOut",
          roleMentionId: "rm-1",
          organizationId: "org-1",
          bookingNoteId: "note-1",
        },
        singletonKey: "mention-fanout:rm-1",
      }),
    ]);
  });

  it("does not count a role toward the ten people", async () => {
    const ids = Array.from(
      { length: MAX_MENTIONS_PER_NOTE },
      (_, index) => `user-${index}`
    );
    vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue(ids);

    await createBookingComment({
      ...BASE,
      content: `${ids.map((_, index) => `@[${index}]`).join(" ")} @[10]`,
      mentionUserIds: [...ids, "role:MANAGER"],
    });

    expect(mentionsIn(storedContent())).toHaveLength(MAX_MENTIONS_PER_NOTE + 1);
  });

  it("refuses a role the picker no longer offers, writing nothing", async () => {
    const context = roleGroupContext();
    vi.mocked(loadBookingMentionContext).mockResolvedValue({
      ...context,
      // The only manager has left the workspace.
      members: context.members.filter(({ roles }) => roles[0] !== "MANAGER"),
    } as never);

    await expect(
      createBookingComment({
        ...BASE,
        content: "ask @[0]",
        mentionUserIds: ["role:MANAGER"],
      })
    ).rejects.toMatchObject({
      status: 400,
      title: "Comment not saved",
      message:
        "Managers can no longer be mentioned here. Remove the mention and send again.",
      additionalData: { [VALIDATION_ERROR]: { content: expect.anything() } },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("reads only the author and the members holding a picked role", async () => {
    await createBookingComment({
      ...BASE,
      content: "ask @[0]",
      mentionUserIds: ["role:BASE"],
    });

    expect(loadBookingMentionContext).toHaveBeenCalledWith(
      expect.objectContaining({ onlyRoles: ["BASE"] })
    );
  });

  it("refuses the same role twice with a field error", async () => {
    await expect(
      createBookingComment({
        ...BASE,
        content: "@[0] and @[1]",
        mentionUserIds: ["role:BASE", "role:BASE"],
      })
    ).rejects.toMatchObject({
      status: 400,
      message: ROLE_MENTIONED_TWICE_MESSAGE,
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([["BASE"], ["SELF_SERVICE"]])(
    "refuses a role from a %s author, writing nothing",
    async (role) => {
      vi.mocked(loadBookingMentionContext).mockResolvedValue(
        authorContext([role]) as never
      );

      await expect(
        createBookingComment({
          ...BASE,
          content: "ask @[0]",
          mentionUserIds: ["role:ADMIN"],
        })
      ).rejects.toMatchObject({
        status: 400,
        message: "Only owners, administrators and managers can mention a role.",
        additionalData: { [VALIDATION_ERROR]: { content: expect.anything() } },
      });
      expect(db.$transaction).not.toHaveBeenCalled();
    }
  );

  it("keeps an owner role pick as text: the owner is never a role group", async () => {
    await createBookingComment({
      ...BASE,
      content: "ask @[0]",
      mentionUserIds: ["role:OWNER"],
    });

    expect(mentionsIn(storedContent())).toEqual([]);
    expect(createRoleMentions).toHaveBeenCalledWith(
      expect.objectContaining({ roles: [] }),
      tx
    );
  });

  it.each([
    ["a typed role tag", '{% mention role="BASE" /%}', []],
    ["an unknown role", "@[0]", ["role:EVERYONE"]],
  ])("stores %s as text and mentions no role", async (_, content, ids) => {
    await createBookingComment({ ...BASE, content, mentionUserIds: ids });

    expect(mentionsIn(storedContent())).toEqual([]);
  });
});
