/**
 * Tests for the notification inbox: which rows are read and in what order,
 * what each row shows, and marking all read.
 *
 * The real-database companion, `inbox.server.db.test.ts`, proves the same
 * scoping against Postgres.
 *
 * @see {@link file://./inbox.server.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { buildMentionRoleTag, buildMentionTag } from "~/utils/mention-markdoc";
import {
  getNotificationInbox,
  decodeInboxCursor,
  encodeInboxCursor,
  markAllNotificationsRead,
  NOTIFICATION_EXCERPT_MAX_LENGTH,
  openNotification,
  NOTIFICATION_INBOX_PER_PAGE,
  toNotificationExcerpt,
} from "./inbox.server";
import { publishNotificationsChanged } from "./live-update.server";

// @vitest-environment node

// why: no database in unit tests; each case sets what the queries return
vi.mock("~/database/db.server", () => ({
  db: {
    notification: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      updateMany: vi.fn(),
    },
    userOrganization: { findFirst: vi.fn(), findMany: vi.fn() },
    booking: { findFirst: vi.fn(), findMany: vi.fn() },
    bookingNote: { findMany: vi.fn() },
    user: { findFirst: vi.fn() },
  },
}));

// why: the publish goes to the cross-machine bus; what is published is
// asserted here, the delivery is tested on the stream route
vi.mock("./live-update.server", () => ({
  publishNotificationsChanged: vi.fn(),
}));

const ORG = "org-1";
const READER = "user-reader";
const AUTHOR = "user-author";

/** A notification row as the inbox query selects it. */
function row(
  id: string,
  {
    readAt = null,
    bookingId = "booking-1",
    bookingNoteId = `note-${id}`,
    viaRole = null,
  }: {
    readAt?: Date | null;
    bookingId?: string | null;
    bookingNoteId?: string | null;
    viaRole?: string | null;
  } = {}
) {
  return {
    id,
    readAt,
    createdAt: new Date("2026-12-01T10:00:00Z"),
    actorUserId: AUTHOR,
    mention: { authorUserId: AUTHOR, bookingId, bookingNoteId, viaRole },
  };
}

const RESERVED_BOOKING = {
  id: "booking-1",
  name: "ZZ Camera kit",
  status: "RESERVED",
  creatorId: AUTHOR,
  custodianUserId: null,
  custodianTeamMember: null,
};

/** Sets what each query answers. */
function given({
  roles = [OrganizationRoles.ADMIN],
  member = true,
  rows = [row("n-1")],
  bookings = [RESERVED_BOOKING],
  notes = rows.map((r) => ({
    id: r.mention.bookingNoteId ?? "",
    content: `Can you check this, ${buildMentionTag(READER)}?`,
    type: "COMMENT",
  })),
}: {
  roles?: OrganizationRoles[];
  member?: boolean;
  rows?: ReturnType<typeof row>[];
  bookings?: (typeof RESERVED_BOOKING)[];
  notes?: { id: string; content: string; type: string }[];
} = {}) {
  vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
    (member ? { roles, organization: ALL_TOGGLES_OFF } : null) as never
  );
  vi.mocked(db.notification.findMany).mockResolvedValue(rows as never);
  vi.mocked(db.booking.findMany).mockResolvedValue(bookings as never);
  vi.mocked(db.bookingNote.findMany).mockResolvedValue(notes as never);
  vi.mocked(db.userOrganization.findMany).mockResolvedValue([
    {
      userId: AUTHOR,
      user: { firstName: "Ada", lastName: "Author", displayName: "Ada A." },
    },
    {
      userId: READER,
      user: { firstName: "Rey", lastName: "Reader", displayName: "Rey R." },
    },
  ] as never);
  vi.mocked(db.user.findFirst).mockResolvedValue(null as never);
}

/** A cursor-shaped string this module never wrote. */
const encodeForged = (text: string) => Buffer.from(text).toString("base64url");

const inbox = (
  cursor: string | null = null,
  perPage = NOTIFICATION_INBOX_PER_PAGE
) =>
  getNotificationInbox({
    userId: READER,
    organizationId: ORG,
    cursor,
    perPage,
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getNotificationInbox", () => {
  it("reads only the caller's own rows in the given workspace, newest first with an id tiebreaker", async () => {
    given();

    const { listedAt } = await inbox(null, 20);

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          recipientUserId: READER,
          organizationId: ORG,
          createdAt: { lte: listedAt },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        // One more than a page, to know whether an older page exists.
        take: 21,
      })
    );
    expect(db.notification.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ skip: expect.anything() })
    );
    // The page needs no total: nothing reads one.
    expect(db.notification.count).not.toHaveBeenCalled();
    expect(db.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["booking-1"] }, organizationId: ORG },
      })
    );
  });

  it("shows nothing for a workspace the caller is no longer a member of", async () => {
    given({ member: false });

    const result = await inbox();

    expect(result.items).toEqual([]);
    expect(db.notification.findMany).not.toHaveBeenCalled();
  });

  it("shows who mentioned them, on which booking, the read state and a plain-text excerpt", async () => {
    given({
      rows: [row("n-2"), row("n-1", { readAt: new Date() })],
    });

    const { items, nextCursor } = await inbox();

    expect(nextCursor).toBeNull();
    expect(items).toEqual([
      expect.objectContaining({
        id: "n-2",
        unread: true,
        actorName: "Ada A.",
        groupName: null,
        booking: {
          id: "booking-1",
          name: "ZZ Camera kit",
          // The exact comment, inside the app, so no workspace in the link.
          path: "/bookings/booking-1/activity?comment=note-n-2",
        },
        excerpt: "Can you check this, @Rey R.?",
      }),
      expect.objectContaining({ id: "n-1", unread: false }),
    ]);
  });

  it("names neither the booking nor the comment for someone else's draft, even to an admin", async () => {
    // A draft is visible only to its creator, whatever the reader's role.
    given({ bookings: [{ ...RESERVED_BOOKING, status: "DRAFT" }] });

    const { items } = await inbox();

    expect(items[0]).toEqual(
      expect.objectContaining({
        id: "n-1",
        booking: null,
        groupName: null,
        excerpt: null,
      })
    );
  });

  it("shows the reader's own draft", async () => {
    given({
      bookings: [{ ...RESERVED_BOOKING, status: "DRAFT", creatorId: READER }],
    });

    const { items } = await inbox();

    expect(items[0]).toEqual(
      expect.objectContaining({
        booking: expect.objectContaining({ id: "booking-1" }),
        excerpt: "Can you check this, @Rey R.?",
      })
    );
  });

  it("names neither the booking nor the comment once the caller may no longer read its activity", async () => {
    // A Base member with the bookings switch off sees only bookings that are
    // theirs; this one was created by the author and has no custodian.
    given({
      roles: [OrganizationRoles.BASE],
      notes: [
        {
          id: "note-n-1",
          content: `Check ${buildMentionRoleTag("ADMIN")}`,
          type: "COMMENT",
        },
      ],
    });

    const { items } = await inbox();

    expect(items[0]).toEqual(
      expect.objectContaining({
        id: "n-1",
        unread: true,
        booking: null,
        groupName: null,
        excerpt: null,
      })
    );
  });

  it("names the role when the comment reached them through one, as the push does", async () => {
    given({
      rows: [row("n-group", { viaRole: "ADMIN" }), row("n-named")],
      notes: [
        {
          id: "note-n-group",
          content: `Please check ${buildMentionRoleTag("ADMIN")}`,
          type: "COMMENT",
        },
        {
          id: "note-n-named",
          content: `${buildMentionRoleTag("ADMIN")} and ${buildMentionTag(
            READER
          )}`,
          type: "COMMENT",
        },
      ],
    });

    const { items } = await inbox();

    // Read from the mention's role, not from the text: a person named in the
    // comment was mentioned by name, whatever roles it also mentions.
    expect(items.map((item) => item.groupName)).toEqual([
      "Administrators",
      null,
    ]);
    // A role mention opens its own comment too.
    expect(items[0].booking?.path).toBe(
      "/bookings/booking-1/activity?comment=note-n-group"
    );
  });

  it("falls back to the default page size for an out-of-range one", async () => {
    given();

    await inbox(null, 5000);

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: NOTIFICATION_INBOX_PER_PAGE + 1 })
    );
  });

  it("starts the next page strictly after the last row shown, and hands back its cursor", async () => {
    const rows = [row("n-3"), row("n-2"), row("n-1")];
    given({ rows });

    const first = await inbox(null, 2);

    expect(first.items.map((item) => item.id)).toEqual(["n-3", "n-2"]);
    expect(first.isFirstPage).toBe(true);
    const cursor = decodeInboxCursor(first.nextCursor);
    expect(cursor).toEqual({
      createdAt: rows[1].createdAt,
      id: "n-2",
      listedAt: first.listedAt,
    });

    vi.mocked(db.notification.findMany).mockClear();
    await inbox(first.nextCursor, 2);

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          recipientUserId: READER,
          organizationId: ORG,
          createdAt: { lte: first.listedAt },
          OR: [
            { createdAt: { lt: rows[1].createdAt } },
            { createdAt: rows[1].createdAt, id: { lt: "n-2" } },
          ],
        },
      })
    );
  });

  it("ignores a cursor it did not write, and shows the newest page", async () => {
    given();

    for (const forged of ["not-a-cursor", encodeForged("x|y|z")]) {
      vi.mocked(db.notification.findMany).mockClear();
      const page = await inbox(forged);
      expect(page.isFirstPage).toBe(true);
      expect(db.notification.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            recipientUserId: READER,
            organizationId: ORG,
            createdAt: { lte: page.listedAt },
          },
        })
      );
    }
  });
});

describe("toNotificationExcerpt", () => {
  it("keeps a short comment whole, on one line", () => {
    expect(toNotificationExcerpt("Hi\n\nthere  you")).toBe("Hi there you");
  });

  it("cuts a long comment at a word, within the limit", () => {
    const long = "word ".repeat(100);
    const excerpt = toNotificationExcerpt(long) ?? "";

    expect(excerpt.length).toBeLessThanOrEqual(NOTIFICATION_EXCERPT_MAX_LENGTH);
    expect(excerpt.endsWith("word...")).toBe(true);
  });

  it("answers null for an empty comment", () => {
    expect(toNotificationExcerpt("   ")).toBeNull();
  });
});

describe("markAllNotificationsRead", () => {
  it("marks only the caller's unread rows in the workspace that existed when the list was read, and tells their tabs", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 3 });
    const listedAt = new Date("2026-12-01T10:00:00.000Z");

    const marked = await markAllNotificationsRead({
      userId: READER,
      organizationId: ORG,
      listedAt,
    });

    expect(marked).toBe(3);
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: {
        recipientUserId: READER,
        organizationId: ORG,
        readAt: null,
        // A row stamped in the last few seconds before the list was read
        // may have committed after it, unseen: it stays unread.
        OR: [{ createdAt: { lte: new Date("2026-12-01T09:59:55.000Z") } }],
      },
      data: { readAt: expect.any(Date) },
    });
    expect(publishNotificationsChanged).toHaveBeenCalledWith({
      userId: READER,
      organizationId: ORG,
    });
  });

  it("also marks the unread rows the list showed, even the newest ones", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 2 });
    const listedAt = new Date("2026-12-01T10:00:00.000Z");

    await markAllNotificationsRead({
      userId: READER,
      organizationId: ORG,
      listedAt,
      shownIds: ["n-new", "n-old"],
    });

    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: {
        recipientUserId: READER,
        organizationId: ORG,
        readAt: null,
        OR: [
          { createdAt: { lte: new Date("2026-12-01T09:59:55.000Z") } },
          // Rows the reader saw, within the list's time: never a row that
          // arrived after it.
          { id: { in: ["n-new", "n-old"] }, createdAt: { lte: listedAt } },
        ],
      },
      data: { readAt: expect.any(Date) },
    });
  });

  it("tells no tab when nothing changed", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 0 });

    await markAllNotificationsRead({
      userId: READER,
      organizationId: ORG,
      listedAt: new Date(),
    });

    expect(publishNotificationsChanged).not.toHaveBeenCalled();
  });
});

describe("openNotification", () => {
  const open = () =>
    openNotification({
      userId: READER,
      organizationId: ORG,
      notificationId: "n-1",
    });

  /** The caller's row, their membership with these roles, and the booking. */
  function arrange({
    roles = [OrganizationRoles.ADMIN],
    booking = RESERVED_BOOKING,
  }: {
    roles?: OrganizationRoles[];
    booking?: typeof RESERVED_BOOKING | null;
  } = {}) {
    vi.mocked(db.notification.findFirst).mockResolvedValue({
      mention: {
        authorUserId: AUTHOR,
        bookingId: "booking-1",
        bookingNoteId: "note-1",
      },
    } as never);
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue({
      roles,
      organization: ALL_TOGGLES_OFF,
    } as never);
    vi.mocked(db.booking.findFirst).mockResolvedValue(booking as never);
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });
  }

  it("reads the caller's own row in the workspace, marks it read and answers its booking", async () => {
    arrange();

    expect(await open()).toEqual({
      path: "/bookings/booking-1/activity?comment=note-1",
    });
    expect(db.notification.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "n-1", recipientUserId: READER, organizationId: ORG },
      })
    );
    expect(db.booking.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", organizationId: ORG },
      })
    );
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["n-1"] },
        recipientUserId: READER,
        organizationId: ORG,
        readAt: null,
      },
      data: { readAt: expect.any(Date) },
    });
  });

  it("answers no booking for someone else's draft, even to an admin, but still marks the row read", async () => {
    // A draft is visible only to its creator, whatever the reader's role.
    arrange({ booking: { ...RESERVED_BOOKING, status: "DRAFT" } });

    expect(await open()).toEqual({ path: null });
    expect(db.notification.updateMany).toHaveBeenCalled();
  });

  it("opens the comment on the reader's own draft", async () => {
    arrange({
      booking: { ...RESERVED_BOOKING, status: "DRAFT", creatorId: READER },
    });

    expect(await open()).toEqual({
      path: "/bookings/booking-1/activity?comment=note-1",
    });
  });

  it("answers no booking, but still marks the row read, once the caller may not read its activity", async () => {
    arrange({ roles: [OrganizationRoles.BASE] });

    expect(await open()).toEqual({ path: null });
    expect(db.notification.updateMany).toHaveBeenCalled();
  });

  it("answers no booking for a row that is not the caller's", async () => {
    vi.mocked(db.notification.findFirst).mockResolvedValue(null);
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 0 });

    expect(await open()).toEqual({ path: null });
    expect(db.booking.findFirst).not.toHaveBeenCalled();
  });
});

describe("inbox cursors", () => {
  it("round-trip the last row of a page", () => {
    const cursor = {
      createdAt: new Date("2026-12-01T10:00:00.123Z"),
      id: "n-9",
      listedAt: new Date("2026-12-02T08:30:00.456Z"),
    };

    expect(decodeInboxCursor(encodeInboxCursor(cursor))).toEqual(cursor);
  });

  it("refuse anything else", () => {
    for (const value of [
      null,
      "",
      encodeForged("2026-12-01T10:00:00.123Z"),
      encodeForged("2026-12-01T10:00:00.123Z|n-1"),
      encodeForged("not-a-date|n-1|2026-12-01T10:00:00.123Z"),
      encodeForged("2026-12-01T10:00:00.123Z|n-1|not-a-date"),
      encodeForged("2026-12-01T10:00:00.123Z|bad id!|2026-12-01T10:00:00.123Z"),
      encodeForged(
        "2026-12-01T10:00:00.123Z|n-1|2026-12-01T10:00:00.123Z|extra"
      ),
      "x".repeat(500),
    ]) {
      expect(decodeInboxCursor(value)).toBeNull();
    }
  });
});
