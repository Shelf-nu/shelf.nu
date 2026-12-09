/**
 * Route tests for `/api/notifications/unread-count`: the count an open tab
 * fetches when the stream says its notifications changed.
 *
 * @see {@link file://../../../app/routes/api+/notifications.unread-count.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLoaderArgs } from "@mocks/remix";
import { getUnreadNotificationCount } from "~/modules/notification/service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import * as route from "~/routes/api+/notifications.unread-count";

// @vitest-environment node

// why: the selected workspace is read from a cookie and the database
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
}));

// why: the count query itself is tested in the notification service; here
// the route's scoping of it is under test
vi.mock("~/modules/notification/service.server", () => ({
  getUnreadNotificationCount: vi.fn(),
}));

const context = { getSession: () => ({ userId: "user-reader" }) } as never;

const load = () =>
  route.loader(
    createLoaderArgs({
      context,
      request: new Request("http://localhost/api/notifications/unread-count"),
    })
  ) as unknown as Promise<{
    data: { count?: number; organizationId?: string; error: unknown };
    init: { status: number } | null;
  }>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: "org-current",
  } as never);
  vi.mocked(getUnreadNotificationCount).mockResolvedValue(3);
});

describe("unread notification count", () => {
  it("counts the signed-in person's rows in their current workspace", async () => {
    const response = await load();

    expect(getUnreadNotificationCount).toHaveBeenCalledWith({
      userId: "user-reader",
      organizationId: "org-current",
    });
    expect(response.data).toEqual({
      error: null,
      count: 3,
      organizationId: "org-current",
    });
  });

  it("is read only: the route has no action", () => {
    expect("action" in route).toBe(false);
  });
});
