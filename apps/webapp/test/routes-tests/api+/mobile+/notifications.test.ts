/**
 * The phone's Notifications inbox, unread count and "mark this booking read".
 *
 * Asserts each route reads and writes only the caller's rows in the
 * workspace the mobile auth validated, through the web's own services, behind
 * the same gates as the web twins, and answers in the shape the companion
 * reads.
 *
 * @see {@link file://./../../../../app/routes/api+/mobile+/notifications.ts}
 * @see {@link file://./../../../../app/routes/api+/mobile+/notifications.unread-count.ts}
 * @see {@link file://./../../../../app/routes/api+/mobile+/notifications.mark-record-read.ts}
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { mobileMentionsContract } from "@helpers/mobile-mentions-contract";

import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import {
  getNotificationInbox,
  markAllNotificationsRead,
  openNotification,
} from "~/modules/notification/inbox.server";
import {
  getUnreadNotificationCount,
  markNotificationsRead,
  markRecordNotificationsRead,
} from "~/modules/notification/service.server";
import { action as markRecordRead } from "~/routes/api+/mobile+/notifications.mark-record-read";
import { action, loader } from "~/routes/api+/mobile+/notifications";
import { loader as unreadCountLoader } from "~/routes/api+/mobile+/notifications.unread-count";
import { ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";

// @vitest-environment node

// why: JWT validation, membership and the matrix lookup need a database.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(),
  requireOrganizationAccess: vi.fn(),
  requireMobilePermission: vi.fn(),
}));

// why: the inbox services read and write the database; their own suites
// cover membership, excerpts and scoping. The route's job is what it passes.
vi.mock("~/modules/notification/inbox.server", () => ({
  NOTIFICATION_INBOX_PER_PAGE: 20,
  getNotificationInbox: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  openNotification: vi.fn(),
}));

// why: database reads and writes covered by the service's own suites.
vi.mock("~/modules/notification/service.server", () => ({
  getUnreadNotificationCount: vi.fn(),
  markNotificationsRead: vi.fn(),
  markRecordNotificationsRead: vi.fn(),
}));

const CALLER = "user-1";
const ORG = "org-1";
const BASE_URL = "http://localhost/api/mobile/notifications";
const contract = mobileMentionsContract();

function answerOf(response: unknown) {
  assertIsDataWithResponseInit(response);
  return { status: response.init?.status ?? 200, body: response.data };
}

function postTo(url: string, body: Record<string, unknown>) {
  return createActionArgs({
    request: new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMobileAuth).mockResolvedValue({
    user: { id: CALLER },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  vi.mocked(requireOrganizationAccess).mockResolvedValue(ORG);
  vi.mocked(requireMobilePermission).mockResolvedValue(undefined);
  // why: the route stamps the page with the clock; the sample pins its value.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(contract.notifications.listedAt);
  const {
    unreadCount,
    items,
    listedAt: _listedAt,
    ...paging
  } = contract.notifications;
  vi.mocked(getNotificationInbox).mockResolvedValue({
    ...paging,
    isFirstPage: true,
    // The service also answers the web's link; the phone gets the ids only.
    items: items.map((item) => ({
      ...item,
      booking: item.booking && {
        ...item.booking,
        path: `/bookings/${item.booking.id}/activity?comment=${item.booking.noteId}`,
      },
      createdAt: new Date(item.createdAt),
    })),
  });
  vi.mocked(getUnreadNotificationCount).mockResolvedValue(unreadCount);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/mobile/notifications", () => {
  it("answers the caller's inbox page and unread count in the shape the app reads", async () => {
    const { status, body } = answerOf(
      await loader(
        createLoaderArgs({
          request: new Request(
            `${BASE_URL}?orgId=${ORG}&cursor=abc_123&perPage=5`
          ),
        })
      )
    );

    expect(status).toBe(200);
    expect(body).toEqual(contract.notifications);
    expect(getNotificationInbox).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      cursor: "abc_123",
      perPage: 5,
    });
    expect(getUnreadNotificationCount).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
    });
  });

  it("reads the newest page without a cursor, and the default size for a bad one", async () => {
    await loader(
      createLoaderArgs({
        request: new Request(`${BASE_URL}?orgId=${ORG}&perPage=abc`),
      })
    );

    expect(getNotificationInbox).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: null, perPage: 20 })
    );
  });

  it("names no booking, group or excerpt on a row the reader can no longer open", async () => {
    vi.mocked(getNotificationInbox).mockResolvedValue({
      items: [
        {
          id: "notification-2",
          unread: true,
          createdAt: new Date("2026-12-09T09:00:00.000Z"),
          actorName: "ZZ Author",
          groupName: null,
          booking: null,
          excerpt: null,
        },
      ],
      totalItems: 1,
      perPage: 20,
      nextCursor: null,
      isFirstPage: true,
    });

    const { body } = answerOf(
      await loader(
        createLoaderArgs({ request: new Request(`${BASE_URL}?orgId=${ORG}`) })
      )
    );

    expect(body).toMatchObject({
      items: [{ booking: null, groupName: null, excerpt: null }],
    });
  });

  it("reads nothing for a workspace the caller is not a member of", async () => {
    vi.mocked(requireOrganizationAccess).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Not a member",
        label: "Auth",
        status: 403,
      })
    );

    const { status } = answerOf(
      await loader(
        createLoaderArgs({ request: new Request(`${BASE_URL}?orgId=org-9`) })
      )
    );

    expect(status).toBe(403);
    expect(getNotificationInbox).not.toHaveBeenCalled();
  });
});

describe("POST /api/mobile/notifications", () => {
  it("opens a row: marks it read and answers its booking and comment from the stored row", async () => {
    vi.mocked(openNotification).mockResolvedValue({
      ...contract.notificationOpen,
      path: "/bookings/booking-1/activity?comment=note-1",
    });

    const { body } = answerOf(
      await action(
        postTo(`${BASE_URL}?orgId=${ORG}`, {
          intent: "open",
          notificationId: "notification-1",
        })
      )
    );

    expect(body).toEqual(contract.notificationOpen);
    expect(openNotification).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      notificationId: "notification-1",
    });
  });

  it("marks one row read, scoped to the caller and workspace", async () => {
    vi.mocked(markNotificationsRead).mockResolvedValue(1);

    const { body } = answerOf(
      await action(
        postTo(`${BASE_URL}?orgId=${ORG}`, {
          intent: "markRead",
          notificationId: "notification-1",
        })
      )
    );

    expect(body).toEqual(contract.notificationsMarked);
    expect(markNotificationsRead).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      notificationIds: ["notification-1"],
    });
  });

  it("marks every row the reader listed read, scoped to the caller and workspace", async () => {
    vi.mocked(markAllNotificationsRead).mockResolvedValue(1);
    const listedAt = Date.UTC(2026, 11, 9, 9, 0);

    const { body } = answerOf(
      await action(
        postTo(`${BASE_URL}?orgId=${ORG}`, { intent: "markAll", listedAt })
      )
    );

    expect(body).toEqual(contract.notificationsMarked);
    expect(markAllNotificationsRead).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      listedAt: new Date(listedAt),
    });
  });

  it("refuses mark all without the time the list was read and writes nothing", async () => {
    const { status } = answerOf(
      await action(postTo(`${BASE_URL}?orgId=${ORG}`, { intent: "markAll" }))
    );

    expect(status).toBe(400);
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
  });

  it("refuses an unknown intent and writes nothing", async () => {
    const { status } = answerOf(
      await action(postTo(`${BASE_URL}?orgId=${ORG}`, { intent: "delete" }))
    );

    expect(status).toBe(400);
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
    expect(markNotificationsRead).not.toHaveBeenCalled();
    expect(openNotification).not.toHaveBeenCalled();
  });
});

describe("GET /api/mobile/notifications/unread-count", () => {
  it("answers the caller's count in the workspace, in the shape the app reads", async () => {
    const { body } = answerOf(
      await unreadCountLoader(
        createLoaderArgs({
          request: new Request(`${BASE_URL}/unread-count?orgId=${ORG}`),
        })
      )
    );

    expect(body).toEqual(contract.unreadCount);
    expect(getUnreadNotificationCount).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
    });
  });
});

describe("POST /api/mobile/notifications/mark-record-read", () => {
  it("marks the caller's notifications about the booking read", async () => {
    vi.mocked(markRecordNotificationsRead).mockResolvedValue(1);

    const { body } = answerOf(
      await markRecordRead(
        postTo(`${BASE_URL}/mark-record-read?orgId=${ORG}`, {
          bookingId: "booking-1",
        })
      )
    );

    expect(body).toEqual(contract.markRecordRead);
    expect(markRecordNotificationsRead).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      record: { bookingId: "booking-1" },
    });
  });

  it("asks for bookingNote:read, as the web twin does, and writes nothing without it", async () => {
    vi.mocked(requireMobilePermission).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "You do not have permission",
        label: "Permission",
        status: 403,
      })
    );

    const { status } = answerOf(
      await markRecordRead(
        postTo(`${BASE_URL}/mark-record-read?orgId=${ORG}`, {
          bookingId: "booking-1",
        })
      )
    );

    expect(status).toBe(403);
    expect(requireMobilePermission).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    });
    expect(markRecordNotificationsRead).not.toHaveBeenCalled();
  });
});
