/**
 * Route tests for `/notifications`, with the notification services real and
 * only the database stubbed: the loader reads one page of the caller's own
 * inbox without writing and saves the page size; the action opens one row,
 * marks one, or marks all, always scoped to the caller and their current
 * workspace.
 *
 * @see {@link file://../../../app/routes/_layout+/notifications.tsx}
 */
import { OrganizationRoles } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { db } from "~/database/db.server";
import {
  encodeInboxCursor,
  NOTIFICATION_WRITE_MAX_MS,
  NOTIFICATION_INBOX_MAX_PER_PAGE,
  NOTIFICATION_INBOX_PER_PAGE,
} from "~/modules/notification/inbox.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import {
  action,
  loader,
  NotificationsActionSchema,
  shownUnreadIds,
} from "~/routes/_layout+/notifications";

// @vitest-environment node

// why: no database in route tests; each case sets what the queries return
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

// why: the current workspace comes from a signed cookie checked against the
// member's workspaces and SSO state; the route's use of it is under test, not
// that lookup
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
}));

// why: keep expected refusals out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    handledClientError: vi.fn(),
  },
}));

const READER = "user-reader";
const ORG = "org-current";
const context = { getSession: () => ({ userId: READER }) } as never;
const own = { recipientUserId: READER, organizationId: ORG };

type RouteAnswer = {
  data: Record<string, unknown> & { error: unknown };
  init: { status: number; headers?: [string, string][] } | null;
};

const submit = (method: string, fields: Record<string, string>) =>
  action(
    createActionArgs({
      context,
      request: new Request("http://localhost/notifications", {
        method,
        body: new URLSearchParams(fields),
      }),
    })
  );

const load = (search = "") =>
  loader(
    createLoaderArgs({
      context,
      request: new Request(`http://localhost/notifications${search}`),
    })
  ) as unknown as Promise<RouteAnswer>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: ORG,
  } as never);
  // The caller is an admin of the workspace.
  vi.mocked(db.userOrganization.findFirst).mockResolvedValue({
    roles: [OrganizationRoles.ADMIN],
    organization: ALL_TOGGLES_OFF,
  } as never);
  vi.mocked(db.notification.findMany).mockResolvedValue([]);
  vi.mocked(db.notification.count).mockResolvedValue(0);
  vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });
});

describe("notifications page loader", () => {
  it("reads the caller's own rows in their current workspace, and writes nothing", async () => {
    const response = await load();

    // Only rows created by the time the list was read, the same cutoff
    // "Mark all as read" uses.
    const listedAt = new Date(response.data.listedAt as number);
    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...own, createdAt: { lte: listedAt } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      })
    );
    expect(response.data).toMatchObject({
      header: { title: "Notifications" },
      items: [],
      isFirstPage: true,
      nextCursor: null,
    });
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it("starts after the cursor, still only within the caller's own rows", async () => {
    const after = {
      createdAt: new Date("2026-12-01T10:00:00.000Z"),
      id: "n-5",
      listedAt: new Date("2026-12-01T11:00:00.000Z"),
    };

    const response = await load(`?cursor=${encodeInboxCursor(after)}`);

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ...own,
          createdAt: { lte: after.listedAt },
          OR: [
            { createdAt: { lt: after.createdAt } },
            { createdAt: after.createdAt, id: { lt: "n-5" } },
          ],
        },
      })
    );
    expect(response.data).toMatchObject({ isFirstPage: false });
  });

  describe("an older page", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps the time the newest page was read, so 'Mark all as read' there leaves a later arrival unread", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const firstReadAt = new Date("2026-12-01T10:00:00.000Z");
      vi.setSystemTime(firstReadAt);
      // One row more than a page, so an older page exists.
      vi.mocked(db.notification.findMany).mockResolvedValue(
        Array.from({ length: NOTIFICATION_INBOX_PER_PAGE + 1 }, (_, index) => ({
          id: `n-${index}`,
          readAt: null,
          createdAt: new Date(firstReadAt.getTime() - 60_000 * (index + 1)),
          actorUserId: null,
          mention: null,
        })) as never
      );
      vi.mocked(db.booking.findMany).mockResolvedValue([]);
      vi.mocked(db.bookingNote.findMany).mockResolvedValue([]);
      vi.mocked(db.userOrganization.findMany).mockResolvedValue([]);
      const newest = await load();
      const cursor = String(newest.data.nextCursor);
      expect(newest.data.listedAt).toBe(firstReadAt.getTime());

      // A mention arrives; the reader opens the older page a minute later.
      const arrivedAt = new Date(firstReadAt.getTime() + 30_000);
      vi.setSystemTime(firstReadAt.getTime() + 60_000);
      const older = await load(`?cursor=${cursor}`);
      expect(older.data.listedAt).toBe(newest.data.listedAt);

      await submit("POST", {
        intent: "markAll",
        listedAt: String(older.data.listedAt),
        shownIds: "n-1",
      });

      const [{ where }] = vi.mocked(db.notification.updateMany).mock.calls[0];
      const cutoffs = (where?.OR as { createdAt: { lte: Date } }[]).map(
        ({ createdAt }) => createdAt.lte.getTime()
      );
      expect(cutoffs).toHaveLength(2);
      expect(Math.max(...cutoffs)).toBeLessThan(arrivedAt.getTime());
    });
  });

  it("saves the chosen page size in the preferences cookie, like the other lists", async () => {
    const response = await load("?per_page=50");

    expect(db.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 51 })
    );
    const setCookie = new Headers(response.init?.headers).get("Set-Cookie");
    expect(setCookie).toMatch(/^user-prefs=/);
  });
});

describe("notifications page action", () => {
  it("marks one row read, matching only the caller's rows in their current workspace", async () => {
    const response = (await submit("POST", {
      intent: "markRead",
      notificationId: "notification-1",
    })) as unknown as RouteAnswer;

    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["notification-1"] }, ...own, readAt: null },
      data: { readAt: expect.any(Date) },
    });
    expect(response.data).toEqual({ error: null, marked: 1 });
  });

  it("marks all the caller's rows in their current workspace that existed when their list was read", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 4 });
    const listedAt = Date.parse("2026-12-01T10:00:00.000Z");

    const response = (await submit("POST", {
      intent: "markAll",
      listedAt: String(listedAt),
      shownIds: "n-1,n-2",
    })) as unknown as RouteAnswer;

    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: {
        ...own,
        readAt: null,
        OR: [
          // Rows stamped just before the list was read may have committed
          // after it, unseen, and stay unread...
          {
            createdAt: { lte: new Date(listedAt - NOTIFICATION_WRITE_MAX_MS) },
          },
          // ...unless the list showed them.
          {
            id: { in: ["n-1", "n-2"] },
            createdAt: { lte: new Date(listedAt) },
          },
        ],
      },
      data: { readAt: expect.any(Date) },
    });
    expect(response.data).toEqual({ error: null, marked: 4 });
  });

  it("opens a row: marks it read and redirects to the comment the stored row names", async () => {
    vi.mocked(db.notification.findFirst).mockResolvedValue({
      mention: {
        authorUserId: "user-author",
        bookingId: "booking-9",
        bookingNoteId: "note-7",
      },
    } as never);
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "booking-9",
      name: "ZZ Camera kit",
      status: "RESERVED",
      creatorId: "user-author",
      custodianUserId: null,
      custodianTeamMember: null,
    } as never);

    const response = (await submit("POST", {
      intent: "open",
      notificationId: "notification-1",
    })) as Response;

    expect(db.notification.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "notification-1", ...own } })
    );
    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["notification-1"] }, ...own, readAt: null },
      data: { readAt: expect.any(Date) },
    });
    expect(response.status).toBe(302);
    // The exact comment, inside the app, so no workspace in the link.
    expect(response.headers.get("Location")).toBe(
      "/bookings/booking-9/activity?comment=note-7"
    );
  });

  it("sends an opened row the caller may not open back to the inbox", async () => {
    vi.mocked(db.notification.findFirst).mockResolvedValue(null);

    const response = (await submit("POST", {
      intent: "open",
      notificationId: "someone-elses",
    })) as Response;

    expect(db.booking.findFirst).not.toHaveBeenCalled();
    expect(response.headers.get("Location")).toBe("/notifications");
  });

  it("answers 400 for a row without an id, an unknown intent, or a mark all without its list time", async () => {
    const invalid: Record<string, string>[] = [
      { intent: "markRead" },
      { intent: "deleteAll" },
      // Mark all must say which list it acts on.
      { intent: "markAll" },
      { intent: "markAll", listedAt: "yesterday" },
      { intent: "markAll", listedAt: "1", shownIds: "x".repeat(6501) },
    ];
    for (const fields of invalid) {
      const response = (await submit("POST", fields)) as unknown as RouteAnswer;
      expect(response.init?.status).toBe(400);
    }
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it("refuses any method but POST", async () => {
    const response = (await submit("DELETE", {
      intent: "markAll",
    })) as unknown as RouteAnswer;

    expect(response.init?.status).toBe(405);
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });
});

describe("shownUnreadIds and the mark-all field", () => {
  it("sends the unread rows on screen, comma separated, and no read row", () => {
    expect(
      shownUnreadIds([
        { id: "n-3", unread: true },
        { id: "n-2", unread: false },
        { id: "n-1", unread: true },
      ])
    ).toBe("n-3,n-1");
    expect(shownUnreadIds([{ id: "n-1", unread: false }])).toBe("");
  });

  it("accepts a full page of the largest size", () => {
    const fullPage = shownUnreadIds(
      Array.from({ length: NOTIFICATION_INBOX_MAX_PER_PAGE }, (_, i) => ({
        id: String(i).padStart(64, "x"),
        unread: true,
      }))
    );

    expect(
      NotificationsActionSchema.safeParse({
        intent: "markAll",
        listedAt: "1",
        shownIds: fullPage,
      }).success
    ).toBe(true);
  });
});
