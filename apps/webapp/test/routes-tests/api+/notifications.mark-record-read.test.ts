/**
 * Route tests for `/api/notifications/mark-record-read`: the action call a
 * record's page makes to mark read the reader's notifications about the
 * comments it shows.
 *
 * @see {@link file://../../../app/routes/api+/notifications.mark-record-read.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs } from "@mocks/remix";
import { markNotificationsRead } from "~/modules/notification/service.server";
import * as route from "~/routes/api+/notifications.mark-record-read";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

// @vitest-environment node

// why: the permission check reads the session's workspace from the database
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the write itself is tested in the notification service; here the
// route's scoping of it is under test
vi.mock("~/modules/notification/service.server", () => ({
  MAX_ACKNOWLEDGED_NOTIFICATIONS: 200,
  markNotificationsRead: vi.fn(),
}));

const context = { getSession: () => ({ userId: "user-reader" }) } as never;

/** The form fields for a list of notification ids. */
const idFields = (ids: string[]) =>
  Object.fromEntries(ids.map((id, index) => [`notificationIds[${index}]`, id]));

const submit = (method: string, fields: Record<string, string>) =>
  route.action(
    createActionArgs({
      context,
      request: new Request(
        "http://localhost/api/notifications/mark-record-read",
        { method, body: new URLSearchParams(fields) }
      ),
    })
  ) as unknown as Promise<{
    data: { marked?: number; error: unknown };
    init: { status: number } | null;
  }>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requirePermission).mockResolvedValue({
    organizationId: "org-from-session",
  } as never);
  vi.mocked(markNotificationsRead).mockResolvedValue(2);
});

describe("mark record notifications read", () => {
  it("marks only the notifications the page listed, as the signed-in reader, in the session's workspace", async () => {
    const response = await submit("POST", idFields(["n-1", "n-2"]));

    expect(requirePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-reader",
        entity: PermissionEntity.bookingNote,
        action: PermissionAction.read,
      })
    );
    expect(markNotificationsRead).toHaveBeenCalledWith({
      userId: "user-reader",
      organizationId: "org-from-session",
      notificationIds: ["n-1", "n-2"],
    });
    expect(response.data).toEqual({ error: null, marked: 2 });
  });

  it("is an action only: the route has no loader that could mark on a read", () => {
    expect("loader" in route).toBe(false);
  });

  it("refuses any method but POST", async () => {
    const response = await submit("DELETE", idFields(["n-1"]));

    expect(response.init?.status).toBe(405);
    expect(markNotificationsRead).not.toHaveBeenCalled();
  });

  it("answers 400 for a call that names a record and no notifications", async () => {
    // Naming the record would clear notifications whose comments the page
    // never received.
    const response = await submit("POST", { bookingId: "booking-1" });

    expect(response.init?.status).toBe(400);
    expect(markNotificationsRead).not.toHaveBeenCalled();
  });

  it("answers 400 for more ids than one page acknowledges", async () => {
    const ids = Array.from({ length: 201 }, (_, index) => `n-${index}`);
    const response = await submit("POST", idFields(ids));

    expect(response.init?.status).toBe(400);
    expect(markNotificationsRead).not.toHaveBeenCalled();
  });
});
