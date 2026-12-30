/**
 * Route tests for `/api/notifications/unread-count`, with the notification
 * service real and only the database stubbed: the count an open tab fetches
 * when the stream says its notifications changed.
 *
 * @see {@link file://../../../app/routes/api+/notifications.unread-count.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLoaderArgs } from "@mocks/remix";
import { db } from "~/database/db.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import * as route from "~/routes/api+/notifications.unread-count";

// @vitest-environment node

// why: no database in route tests; each case sets what the queries return
vi.mock("~/database/db.server", () => ({
  db: {
    userOrganization: { findFirst: vi.fn() },
    notification: { count: vi.fn(), findFirst: vi.fn() },
  },
}));

// why: the current workspace comes from a signed cookie checked against the
// member's workspaces and SSO state; the route's use of it is under test, not
// that lookup
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
}));

const context = { getSession: () => ({ userId: "user-reader" }) } as never;

const load = () =>
  route.loader(
    createLoaderArgs({
      context,
      request: new Request("http://localhost/api/notifications/unread-count"),
    })
  ) as unknown as Promise<{
    data: Record<string, unknown> & { error: unknown };
    init: { status: number } | null;
  }>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: "org-current",
  } as never);
  vi.mocked(db.userOrganization.findFirst).mockResolvedValue({
    id: "membership",
  } as never);
  vi.mocked(db.notification.count).mockResolvedValue(3);
  vi.mocked(db.notification.findFirst).mockResolvedValue({
    createdAt: new Date(4_000),
  } as never);
});

describe("unread notification count", () => {
  it("counts the signed-in person's unread rows in their current workspace, with the time it was read", async () => {
    const before = Date.now();

    const response = await load();

    expect(db.notification.count).toHaveBeenCalledWith({
      where: {
        recipientUserId: "user-reader",
        organizationId: "org-current",
        readAt: null,
      },
    });
    expect(response.data).toEqual({
      error: null,
      count: 3,
      userId: "user-reader",
      organizationId: "org-current",
      countedAt: expect.any(Number),
      newestAt: 4_000,
    });
    expect(response.data.countedAt as number).toBeGreaterThanOrEqual(before);
    // The newest row, read or not, so a reconnecting tab can tell whether
    // anything arrived after its inbox list; the membership is read once.
    expect(db.notification.findFirst).toHaveBeenCalledWith({
      where: { recipientUserId: "user-reader", organizationId: "org-current" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    expect(db.userOrganization.findFirst).toHaveBeenCalledTimes(1);
  });

  it("counts zero for a workspace the person left", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null);

    const response = await load();

    expect(response.data).toMatchObject({ count: 0, newestAt: null });
  });

  it("is read only: the route has no action", () => {
    expect("action" in route).toBe(false);
  });
});
