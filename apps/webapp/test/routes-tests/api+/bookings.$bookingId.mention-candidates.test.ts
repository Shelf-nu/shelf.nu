/**
 * Route tests for the mention picker's source,
 * `/api/bookings/:bookingId/mention-candidates`.
 *
 * `MENTION_CANDIDATES_FIXTURE` is the shape the route emits. The consumer
 * test (`app/components/editor-v2/mention-helpers.test.ts`) feeds the same
 * fixture to the reader the editor uses, so the two sides cannot drift apart
 * unnoticed.
 *
 * @see {@link file://../../../app/routes/api+/bookings.$bookingId.mention-candidates.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MENTION_CANDIDATES_FIXTURE } from "@helpers/mention-candidates-fixture";
import { createLoaderArgs } from "@mocks/remix";
import { getBookingMentionPicker } from "~/modules/notification/service.server";
import { loader } from "~/routes/api+/bookings.$bookingId.mention-candidates";
import { ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

// @vitest-environment node

// why: the permission check reads the session's workspace from the database
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: who the picker offers is tested in the notification service; here the
// route's wiring and the shape it emits are under test
vi.mock("~/modules/notification/service.server", () => ({
  getBookingMentionPicker: vi.fn(),
}));

const context = { getSession: () => ({ userId: "user-author" }) } as never;

const load = () =>
  loader(
    createLoaderArgs({
      context,
      request: new Request(
        "http://localhost/api/bookings/booking-1/mention-candidates"
      ),
      params: { bookingId: "booking-1" },
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requirePermission).mockResolvedValue({
    organizationId: "org-from-session",
  } as never);
  vi.mocked(getBookingMentionPicker).mockResolvedValue(
    MENTION_CANDIDATES_FIXTURE
  );
});

describe("mention candidates loader", () => {
  it("asks for the right to write a comment and reads the picker for the session's workspace and author", async () => {
    await load();

    expect(requirePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-author",
        entity: PermissionEntity.bookingNote,
        action: PermissionAction.create,
      })
    );
    expect(getBookingMentionPicker).toHaveBeenCalledWith({
      organizationId: "org-from-session",
      bookingId: "booking-1",
      authorUserId: "user-author",
    });
  });

  it("emits the people as `users` and the role groups as `roles`, in the shape the picker reads", async () => {
    const response = (await load()) as unknown as { data: unknown };

    expect(response.data).toEqual({
      error: null,
      ...MENTION_CANDIDATES_FIXTURE,
    });
  });

  it("answers with the error status and no people when the caller may not comment", async () => {
    vi.mocked(requirePermission).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Not allowed",
        label: "Permission",
        status: 403,
      })
    );

    const response = (await load()) as unknown as {
      data: { users?: unknown };
      init: { status: number };
    };

    expect(response.init.status).toBe(403);
    expect(response.data.users).toBeUndefined();
    expect(getBookingMentionPicker).not.toHaveBeenCalled();
  });
});
