/**
 * Route tests for `/notifications`: the loader reads one page of the caller's
 * own inbox without writing, and the action marks one row or all rows, always
 * scoped to the caller and their current workspace.
 *
 * @see {@link file://../../../app/routes/_layout+/notifications.tsx}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";
import {
  getNotificationInbox,
  markAllNotificationsRead,
  openNotification,
} from "~/modules/notification/inbox.server";
import { markNotificationsRead } from "~/modules/notification/service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import { action, loader } from "~/routes/_layout+/notifications";

// @vitest-environment node

// why: the selected workspace is read from a cookie and the database
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
}));

// why: the queries are tested in the inbox and notification services; here
// the route's scoping of them is under test
vi.mock("~/modules/notification/inbox.server", () => ({
  getNotificationInbox: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  openNotification: vi.fn(),
}));
vi.mock("~/modules/notification/service.server", () => ({
  markNotificationsRead: vi.fn(),
}));

const context = { getSession: () => ({ userId: "user-reader" }) } as never;

type RouteAnswer = {
  data: Record<string, unknown> & { error: unknown };
  init: { status: number } | null;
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
  ) as unknown as Promise<RouteAnswer>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: "org-current",
  } as never);
  vi.mocked(getNotificationInbox).mockResolvedValue({
    items: [],
    totalItems: 0,
    page: 2,
    perPage: 20,
    totalPages: 0,
  });
  vi.mocked(markNotificationsRead).mockResolvedValue(1);
  vi.mocked(markAllNotificationsRead).mockResolvedValue(4);
});

describe("notifications page loader", () => {
  it("reads the requested page of the caller's inbox in their current workspace, and writes nothing", async () => {
    const response = (await loader(
      createLoaderArgs({
        context,
        request: new Request("http://localhost/notifications?page=2"),
      })
    )) as unknown as RouteAnswer;

    expect(getNotificationInbox).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-reader",
        organizationId: "org-current",
        page: 2,
      })
    );
    expect(response.data).toMatchObject({
      header: { title: "Notifications" },
      items: [],
      page: 2,
    });
    expect(markNotificationsRead).not.toHaveBeenCalled();
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
  });
});

describe("notifications page action", () => {
  it("marks one row read, matching only the caller's rows in their current workspace", async () => {
    const response = await submit("POST", {
      intent: "markRead",
      notificationId: "notification-1",
    });

    expect(markNotificationsRead).toHaveBeenCalledWith({
      userId: "user-reader",
      organizationId: "org-current",
      notificationIds: ["notification-1"],
    });
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
    expect(response.data).toEqual({ error: null, marked: 1 });
  });

  it("opens a row: marks it read and redirects to the booking the stored row names", async () => {
    vi.mocked(openNotification).mockResolvedValue({ bookingId: "booking-9" });

    const response = (await submit("POST", {
      intent: "open",
      notificationId: "notification-1",
    })) as unknown as Response;

    expect(openNotification).toHaveBeenCalledWith({
      userId: "user-reader",
      organizationId: "org-current",
      notificationId: "notification-1",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/bookings/booking-9/activity"
    );
  });

  it("sends an opened row whose booking is gone back to the inbox", async () => {
    vi.mocked(openNotification).mockResolvedValue({ bookingId: null });

    const response = (await submit("POST", {
      intent: "open",
      notificationId: "notification-1",
    })) as unknown as Response;

    expect(response.headers.get("Location")).toBe("/notifications");
  });

  it("marks all the caller's rows in their current workspace", async () => {
    const response = await submit("POST", { intent: "markAll" });

    expect(markAllNotificationsRead).toHaveBeenCalledWith({
      userId: "user-reader",
      organizationId: "org-current",
    });
    expect(markNotificationsRead).not.toHaveBeenCalled();
    expect(response.data).toEqual({ error: null, marked: 4 });
  });

  it("answers 400 for a row without an id or an unknown intent", async () => {
    for (const fields of [{ intent: "markRead" }, { intent: "deleteAll" }]) {
      const response = await submit("POST", fields);
      expect(response.init?.status).toBe(400);
    }
    expect(markNotificationsRead).not.toHaveBeenCalled();
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
  });

  it("refuses any method but POST", async () => {
    const response = await submit("DELETE", { intent: "markAll" });

    expect(response.init?.status).toBe(405);
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
  });
});
