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
  createMentionNotifications,
  getBookingAdminsGroupUserIds,
  getBookingMentionPickerUserIds,
  getMentionNames,
  queueNotifications,
} from "~/modules/notification/service.server";
import { MAX_MENTIONS_PER_NOTE } from "~/utils/mention-markdoc";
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

// why: who the picker offers and the rows a mention writes are tested in the
// notification service; here each case sets the picker's answer and asserts
// on what this service hands over
vi.mock("~/modules/notification/service.server", () => ({
  getMentionNames: vi.fn(),
  getBookingMentionPickerUserIds: vi.fn(),
  getBookingAdminsGroupUserIds: vi.fn(),
  createMentionNotifications: vi.fn(),
  queueNotifications: vi.fn(),
}));

const ALICE = "5f0c8a52-3d0e-4a53-9a4e-1f6c2f1f8a01";
const BOB = "clx9z3k2p0001abcd1234efgh";
const ADMIN = "clx9z3k2p0002admin000000a";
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

/** Every `mention` tag the parser finds: `user:<id>` or `group:<name>`. */
const mentionsIn = (content: string) =>
  [...Markdoc.parse(content).walk()]
    .filter((node) => node.type === "tag" && node.tag === "mention")
    .map((node) =>
      node.attributes.group
        ? `group:${node.attributes.group as string}`
        : `user:${node.attributes.id as string}`
    );

/** The content the service stored. */
const storedContent = () =>
  tx.bookingNote.create.mock.calls[0][0].data.content as string;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.$transaction).mockImplementation(((
    run: (client: typeof tx) => unknown
  ) => run(tx)) as never);
  tx.booking.findFirst.mockResolvedValue({ id: "booking-1" });
  tx.bookingNote.create.mockResolvedValue({ id: "note-1" });
  vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue([ALICE, BOB]);
  // The Admins group reaches one admin, who is not Alice or Bob.
  vi.mocked(getBookingAdminsGroupUserIds).mockResolvedValue([ADMIN]);
  vi.mocked(createMentionNotifications).mockResolvedValue(["n-1"]);
  vi.mocked(queueNotifications).mockResolvedValue(1);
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
      message:
        "Alice Example can no longer be mentioned here. Reload to update the list.",
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(createMentionNotifications).not.toHaveBeenCalled();
    expect(queueNotifications).not.toHaveBeenCalled();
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

  it(`mentions at most ${MAX_MENTIONS_PER_NOTE} people and groups in one comment`, async () => {
    const ids = Array.from(
      { length: MAX_MENTIONS_PER_NOTE + 3 },
      (_, index) => `user-${index}`
    );
    vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue(ids);

    await createBookingComment({
      ...BASE,
      content: ids.map((_, index) => `@[${index}]`).join(" "),
      mentionUserIds: ids,
    });

    const expected = ids.slice(0, MAX_MENTIONS_PER_NOTE);
    expect(MAX_MENTIONS_PER_NOTE).toBe(10);
    expect(mentionIdsIn(storedContent())).toEqual(expected);
    expect(
      vi.mocked(createMentionNotifications).mock.calls[0][0].mentionedUserIds
    ).toEqual(expected);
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

  it("writes the note and its notifications in one transaction and queues delivery only after it commits", async () => {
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
      return Promise.resolve({ id: "note-1" });
    });
    vi.mocked(createMentionNotifications).mockImplementation(() => {
      order.push("notifications");
      return Promise.resolve(["n-1"]);
    });
    vi.mocked(queueNotifications).mockImplementation(() => {
      order.push("queue");
      return Promise.resolve(1);
    });

    await createBookingComment({
      ...BASE,
      content: "@[0]",
      mentionUserIds: [ALICE],
    });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["note", "notifications", "commit", "queue"]);
    expect(queueNotifications).toHaveBeenCalledWith(["n-1"]);
  });

  it("queues nothing when the transaction rolls back", async () => {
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

    expect(queueNotifications).not.toHaveBeenCalled();
  });

  it("skips the picker read for a comment with no ids", async () => {
    await createBookingComment({ ...BASE, content: "plain comment" });

    expect(getBookingMentionPickerUserIds).not.toHaveBeenCalled();
    expect(storedContent()).toBe("plain comment");
  });
});

describe("createBookingComment with the Admins group", () => {
  /** Who the service asked to notify. */
  const notified = () =>
    vi.mocked(createMentionNotifications).mock.calls[0]?.[0].mentionedUserIds;

  it("stores a group tag and notifies everyone the group reaches", async () => {
    await createBookingComment({
      ...BASE,
      content: "please check @[0]",
      mentionUserIds: ["group:admins"],
    });

    expect(mentionsIn(storedContent())).toEqual(["group:admins"]);
    expect(getBookingAdminsGroupUserIds).toHaveBeenCalledWith({
      organizationId: "org-1",
      bookingId: "booking-1",
      authorUserId: "user-author",
    });
    expect(notified()).toEqual([ADMIN]);
  });

  it("gives someone named and reached through the group one notification", async () => {
    vi.mocked(getBookingAdminsGroupUserIds).mockResolvedValue([ALICE, ADMIN]);

    await createBookingComment({
      ...BASE,
      content: "@[0] and @[1]",
      mentionUserIds: [ALICE, "group:admins"],
    });

    expect(mentionsIn(storedContent())).toEqual([
      `user:${ALICE}`,
      "group:admins",
    ]);
    expect(notified()).toEqual([ALICE, ADMIN]);
  });

  it("stores the chip and notifies nobody when the group reaches nobody", async () => {
    vi.mocked(getBookingAdminsGroupUserIds).mockResolvedValue([]);

    await createBookingComment({
      ...BASE,
      content: "@[0]",
      mentionUserIds: ["group:admins"],
    });

    expect(mentionsIn(storedContent())).toEqual(["group:admins"]);
    expect(createMentionNotifications).not.toHaveBeenCalled();
  });

  it("refuses the group when the author may no longer mention anyone here", async () => {
    vi.mocked(getBookingAdminsGroupUserIds).mockResolvedValue(null);

    await expect(
      createBookingComment({
        ...BASE,
        content: "@[0]",
        mentionUserIds: ["group:admins"],
      })
    ).rejects.toThrow("Admins can no longer be mentioned here.");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["a typed group tag", '{% mention group="admins" /%}', []],
    ["an unknown group name", "@[0]", ["group:everyone"]],
  ])("keeps %s as text and notifies nobody", async (_case, content, ids) => {
    await createBookingComment({ ...BASE, content, mentionUserIds: ids });

    expect(mentionsIn(storedContent())).toEqual([]);
    expect(createMentionNotifications).not.toHaveBeenCalled();
  });

  it("refuses a group name sent as a user id, writing nothing", async () => {
    vi.mocked(getMentionNames).mockResolvedValue({ admins: "Former member" });

    await expect(
      createBookingComment({
        ...BASE,
        content: "@[0]",
        mentionUserIds: ["admins"],
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("counts the group as one of the ten", async () => {
    const people = Array.from(
      { length: MAX_MENTIONS_PER_NOTE },
      (_, index) => `clx9z3k2p0003person0000${String(index).padStart(2, "0")}`
    );
    vi.mocked(getBookingMentionPickerUserIds).mockResolvedValue(people);
    vi.mocked(getBookingAdminsGroupUserIds).mockResolvedValue([]);

    // The group first, then ten people: the tenth person is one too many.
    await createBookingComment({
      ...BASE,
      content: ["@[0]", ...people.map((_, index) => `@[${index + 1}]`)].join(
        " "
      ),
      mentionUserIds: ["group:admins", ...people],
    });

    const stored = mentionsIn(storedContent());
    expect(stored).toHaveLength(MAX_MENTIONS_PER_NOTE);
    expect(stored[0]).toBe("group:admins");
    expect(stored).not.toContain(`user:${people[people.length - 1]}`);
  });
});
