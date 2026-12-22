/**
 * Route action tests for `/bookings/:bookingId/activity`.
 *
 * These tests exist specifically to pin down the organization-scope guard
 * that closes the cross-organization BookingNote IDOR reported against the
 * `fix-create-note-permissions` branch. An attacker with `bookingNote.create`
 * in Org A must NOT be able to create or delete notes on a booking belonging
 * to Org B simply by knowing the target bookingId.
 *
 * Lives under `test/routes-tests/` rather than next to the route itself
 * because React Router's flat-routes scanner auto-registers any `*.ts` /
 * `*.tsx` file inside `app/routes/` as a route module and would try to
 * serve this test file to the client — crashing the dev server on its
 * server-only imports.
 */
import type { Booking } from "@prisma/client";
import { BookingStatus, OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";
import { permissionContext } from "@helpers/role-access";

import { action, loader } from "~/routes/_layout+/bookings.$bookingId.activity";
import { db } from "~/database/db.server";
import * as bookingService from "~/modules/booking/service.server";
import * as bookingNoteService from "~/modules/booking-note/service.server";
import * as linkPreviewService from "~/modules/link-preview/service.server";
import * as notificationService from "~/modules/notification/service.server";
import type * as HttpServerModule from "~/utils/http.server";
import * as httpServer from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import * as rolesServer from "~/utils/roles.server";

// @vitest-environment node

// why: exercises the route action in isolation — we are only testing the
// authorization wiring, not the DB behavior of findFirst/bookingNote.create.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: {
      findFirst: vi.fn(),
    },
  },
}));

// why: the route's authorization is what we're testing; mock permission so it
// always passes and the downstream booking lookup is the only gate.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: keep the note service from touching the DB during the action test.
vi.mock("~/modules/booking-note/service.server", () => ({
  createBookingComment: vi.fn().mockResolvedValue({}),
  deleteBookingNote: vi.fn().mockResolvedValue({ count: 1 }),
  getBookingNotes: vi.fn().mockResolvedValue([]),
}));

// why: reads stored titles from the DB and fetches pages over the network. The
// loader tests pin what the loader hands it and what it does with the answer.
vi.mock("~/modules/link-preview/service.server", () => ({
  getLinkTitles: vi.fn().mockResolvedValue({}),
}));

// why: both read the notification and membership tables. The loader tests
// pin what the loader hands them and what it returns from their answers.
vi.mock("~/modules/notification/service.server", () => ({
  getMentionedPeopleForNotes: vi
    .fn()
    .mockResolvedValue({ names: {}, memberIds: [] }),
  getUnreadNotificationIdsForNotes: vi.fn().mockResolvedValue([]),
}));

// why: the loader's gate reads the booking `getBooking` returns; stub the
// service so the custody links under test are the only thing driving the gate.
vi.mock("~/modules/booking/service.server", () => ({
  getBooking: vi.fn(),
}));

// why: avoid notification side-effects inside the test harness.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: inside the route we still rely on parseData/getParams/payload/etc. —
// mock just the param/body parsers while leaving the rest to the real module.
vi.mock("~/utils/http.server", async (importOriginal) => {
  const actual = await importOriginal<typeof HttpServerModule>();
  return {
    ...actual,
    getParams: vi.fn(),
    parseData: vi.fn(),
  };
});

const mockContext = {
  getSession: () => ({ userId: "user-attacker" }),
  appVersion: "1.0.0",
  isAuthenticated: true,
  setSession: vi.fn(),
  destroySession: vi.fn(),
  errorMessage: null,
} as any;

/**
 * What `requirePermission` resolves to in these tests: the fields the route
 * reads, built by `permissionContext` from the real policy table. The cast
 * only leaves out the fields the route never touches: a field the builder
 * types differently from the real result does not compile.
 */
function permissionFixture(
  args: Parameters<typeof permissionContext>[0]
): Awaited<ReturnType<typeof rolesServer.requirePermission>> {
  return permissionContext(args) as Awaited<
    ReturnType<typeof rolesServer.requirePermission>
  >;
}

function makeRequest(method: "POST" | "DELETE") {
  // The route calls `await request.formData()` before our mocked `parseData`.
  // Content doesn't matter because parseData is mocked to return a fixed
  // shape, but the body must be parseable as form-encoded to avoid a runtime
  // `TypeError` from undici during `.formData()`.
  return new Request("http://localhost/bookings/victim-booking/activity", {
    method,
    body: new URLSearchParams({ _: "_" }),
  });
}

describe("bookings.$bookingId.activity action — organization scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // The attacker's session org (Org A)
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionFixture({ roles: ["BASE"], organizationId: "org-attacker" })
    );

    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "victim-booking",
    });
  });

  it("rejects a POST when the booking is not in the requester's organization and does NOT create a note", async () => {
    // Booking lookup scoped to attacker org returns null (bookingId belongs to Org B)
    vi.mocked(db.booking.findFirst).mockResolvedValue(null);

    vi.mocked(httpServer.parseData).mockReturnValue({ content: "hi" });

    const response = await action(
      createActionArgs({
        request: makeRequest("POST"),
        params: { bookingId: "victim-booking" },
        context: mockContext,
      })
    );

    // Response shape: the route `makeShelfError`s and returns data(error(...), { status })
    expect((response as any).init?.status).toBe(404);

    // Cross-org bookingId must not reach the service
    expect(bookingNoteService.createBookingComment).not.toHaveBeenCalled();

    // And the booking lookup must have been scoped to the attacker's org.
    // Both custody links are selected so the route can also gate self-service /
    // base callers to their own bookings (custody recorded on the team-member
    // link alone still belongs to the user behind it), and status and creator
    // so someone else's draft is refused.
    expect(db.booking.findFirst).toHaveBeenCalledWith({
      where: { id: "victim-booking", organizationId: "org-attacker" },
      select: {
        id: true,
        custodianUserId: true,
        status: true,
        creatorId: true,
        custodianTeamMember: { select: { userId: true } },
      },
    });
  });

  it("rejects a DELETE when the booking is not in the requester's organization and does NOT delete a note", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(null);
    vi.mocked(httpServer.parseData).mockReturnValue({ noteId: "note-xyz" });

    const response = await action(
      createActionArgs({
        request: makeRequest("DELETE"),
        params: { bookingId: "victim-booking" },
        context: mockContext,
      })
    );

    expect((response as any).init?.status).toBe(404);
    expect(bookingNoteService.deleteBookingNote).not.toHaveBeenCalled();
  });

  it("creates a note and forwards organizationId to the service on the happy path", async () => {
    // Booking IS in the requester's org
    // The requester is this booking's custodian — the happy path for a caller
    // who may only touch their own bookings.
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "own-booking",
      custodianUserId: "user-attacker",
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "own-booking",
    });
    vi.mocked(httpServer.parseData).mockReturnValue({
      content: "Looks good @[0]",
      mentions: ["user-picked"],
    });

    await action(
      createActionArgs({
        request: makeRequest("POST"),
        params: { bookingId: "own-booking" },
        context: mockContext,
      })
    );

    expect(bookingNoteService.createBookingComment).toHaveBeenCalledWith({
      content: "Looks good @[0]",
      mentionUserIds: ["user-picked"],
      userId: "user-attacker",
      bookingId: "own-booking",
      organizationId: "org-attacker",
    });
  });

  it("requests `bookingNote.create` permission on POST", async () => {
    // The requester is this booking's custodian — the happy path for a caller
    // who may only touch their own bookings.
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "own-booking",
      custodianUserId: "user-attacker",
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "own-booking",
    });
    vi.mocked(httpServer.parseData).mockReturnValue({ content: "ok" });

    await action(
      createActionArgs({
        request: makeRequest("POST"),
        params: { bookingId: "own-booking" },
        context: mockContext,
      })
    );

    expect(rolesServer.requirePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: PermissionEntity.bookingNote,
        action: PermissionAction.create,
      })
    );
  });

  it("requests `bookingNote.delete` permission on DELETE (not `create`)", async () => {
    // Guards against a regression where the DELETE branch inherited the
    // POST permission check, letting roles with only `bookingNote.create`
    // delete notes they shouldn't be able to touch.
    // The requester is this booking's custodian — the happy path for a caller
    // who may only touch their own bookings.
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "own-booking",
      custodianUserId: "user-attacker",
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "own-booking",
    });
    vi.mocked(httpServer.parseData).mockReturnValue({ noteId: "note-abc" });

    await action(
      createActionArgs({
        request: makeRequest("DELETE"),
        params: { bookingId: "own-booking" },
        context: mockContext,
      })
    );

    expect(rolesServer.requirePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: PermissionEntity.bookingNote,
        action: PermissionAction.delete,
      })
    );
  });

  it("deletes a note and forwards organizationId to the service on the happy path", async () => {
    // The requester is this booking's custodian — the happy path for a caller
    // who may only touch their own bookings.
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "own-booking",
      custodianUserId: "user-attacker",
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "own-booking",
    });
    vi.mocked(httpServer.parseData).mockReturnValue({ noteId: "note-abc" });

    await action(
      createActionArgs({
        request: makeRequest("DELETE"),
        params: { bookingId: "own-booking" },
        context: mockContext,
      })
    );

    expect(bookingNoteService.deleteBookingNote).toHaveBeenCalledWith({
      id: "note-abc",
      bookingId: "own-booking",
      userId: "user-attacker",
      organizationId: "org-attacker",
    });
  });

  /**
   * Custody scoping is orthogonal to the organization scoping above: a booking
   * can be in the requester's own org and still not be theirs. `bookingNote`
   * `create`/`delete` reaching this far only proves the role holds the
   * permission, and BASE / SELF_SERVICE both do.
   */
  it("rejects a POST on a same-org booking the requester is not the custodian of", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "someone-elses-booking",
      custodianUserId: "user-victim",
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "someone-elses-booking",
    });
    vi.mocked(httpServer.parseData).mockReturnValue({ content: "hi" });

    const response = await action(
      createActionArgs({
        request: makeRequest("POST"),
        params: { bookingId: "someone-elses-booking" },
        context: mockContext,
      })
    );

    expect((response as any).init?.status).toBe(403);
    expect(bookingNoteService.createBookingComment).not.toHaveBeenCalled();
  });

  it.each([
    ["its custodian", "BASE", "user-attacker"],
    ["an ADMIN", "ADMIN", "user-victim"],
  ] as const)(
    "rejects a POST from %s on a draft someone else created",
    async (_label, role, custodianUserId) => {
      vi.mocked(rolesServer.requirePermission).mockResolvedValue(
        permissionFixture({
          roles: [OrganizationRoles[role]],
          organizationId: "org-attacker",
        })
      );
      /** The row the action's ownership lookup selects. */
      const draft: Pick<
        Booking,
        "id" | "status" | "creatorId" | "custodianUserId"
      > & { custodianTeamMember: null } = {
        id: "someone-elses-draft",
        status: BookingStatus.DRAFT,
        creatorId: "user-victim",
        custodianUserId,
        custodianTeamMember: null,
      };
      // `findFirst` is typed as the full row; the action selects only these.
      vi.mocked(db.booking.findFirst).mockResolvedValue(draft as never);
      vi.mocked(httpServer.getParams).mockReturnValue({
        bookingId: "someone-elses-draft",
      });
      vi.mocked(httpServer.parseData).mockReturnValue({ content: "hi" });

      const response = await action(
        createActionArgs({
          request: makeRequest("POST"),
          params: { bookingId: "someone-elses-draft" },
          context: mockContext,
        })
      );

      expect(response).toMatchObject({ init: { status: 403 } });
      expect(bookingNoteService.createBookingComment).not.toHaveBeenCalled();
    }
  );

  /**
   * A booking assigned to the requester's team member before a user was
   * attached to it keeps `custodianUserId = NULL` forever — the index lists it
   * (its restriction matches either link) so the write gate must recognise it
   * too, or the note form on a row the user can see rejects them.
   */
  it("allows a POST on a legacy booking held via the requester's team-member link alone", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "legacy-booking",
      custodianUserId: null,
      custodianTeamMember: { userId: "user-attacker" },
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "legacy-booking",
    });
    vi.mocked(httpServer.parseData).mockReturnValue({ content: "hi" });

    await action(
      createActionArgs({
        request: makeRequest("POST"),
        params: { bookingId: "legacy-booking" },
        context: mockContext,
      })
    );

    expect(bookingNoteService.createBookingComment).toHaveBeenCalled();
  });

  it("refuses a POST on a booking whose team-member link belongs to another user", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "someone-elses-booking",
      custodianUserId: null,
      custodianTeamMember: { userId: "user-victim" },
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "someone-elses-booking",
    });
    vi.mocked(httpServer.parseData).mockReturnValue({ content: "hi" });

    const response = await action(
      createActionArgs({
        request: makeRequest("POST"),
        params: { bookingId: "someone-elses-booking" },
        context: mockContext,
      })
    );

    expect((response as any).init?.status).toBe(403);
    expect(bookingNoteService.createBookingComment).not.toHaveBeenCalled();
  });

  it("allows a POST on another user's booking when the requester can see all bookings", async () => {
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionFixture({
        roles: ["ADMIN"],
        organizationId: "org-attacker",
      })
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: "someone-elses-booking",
      custodianUserId: "user-victim",
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "someone-elses-booking",
    });
    vi.mocked(httpServer.parseData).mockReturnValue({ content: "hi" });

    await action(
      createActionArgs({
        request: makeRequest("POST"),
        params: { bookingId: "someone-elses-booking" },
        context: mockContext,
      })
    );

    expect(bookingNoteService.createBookingComment).toHaveBeenCalled();
  });
});

/**
 * The loader is the read half of the same gate the action enforces on writes:
 * `bookingNote.read` is granted to BASE and SELF_SERVICE and `getBooking` is
 * org-scoped only, so without this gate any booking's activity feed — every
 * note on it — is readable by id within the workspace.
 */
describe("bookings.$bookingId.activity loader — custody scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionFixture({ roles: ["BASE"], organizationId: "org-attacker" })
    );

    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "victim-booking",
    });
  });

  function makeLoaderRequest() {
    return new Request("http://localhost/bookings/victim-booking/activity");
  }

  it("refuses to read another user's booking activity", async () => {
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "victim-booking",
      name: "Victim booking",
      custodianUserId: "user-victim",
      custodianTeamMember: { userId: "user-victim" },
    } as any);

    // The loader `throw`s `data(error(...), { status })` on failure rather than
    // returning it, so the rejected value carries the status.
    await expect(
      loader(
        createLoaderArgs({
          request: makeLoaderRequest(),
          params: { bookingId: "victim-booking" },
          context: mockContext,
        })
      )
    ).rejects.toMatchObject({ init: { status: 403 } });

    // The gate is a precondition: an unauthorized request must never read the
    // notes table at all, not fetch-then-discard. Notes are queried only after
    // the custody check passes.
    expect(bookingNoteService.getBookingNotes).not.toHaveBeenCalled();
  });

  it("reads the caller's own booking activity", async () => {
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "own-booking",
      name: "My booking",
      custodianUserId: "user-attacker",
      custodianTeamMember: null,
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "own-booking",
    });

    const response = await loader(
      createLoaderArgs({
        request: makeLoaderRequest(),
        params: { bookingId: "own-booking" },
        context: mockContext,
      })
    );

    expect((response as any).booking?.id).toBe("own-booking");
  });

  /**
   * The legacy class: custody recorded on the team-member link only. The index
   * lists these rows, so refusing them here is what made a visible booking 403
   * on click.
   */
  it("reads a legacy booking held via the caller's team-member link alone", async () => {
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "legacy-booking",
      name: "Legacy booking",
      custodianUserId: null,
      custodianTeamMember: { userId: "user-attacker" },
    } as any);
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "legacy-booking",
    });

    const response = await loader(
      createLoaderArgs({
        request: makeLoaderRequest(),
        params: { bookingId: "legacy-booking" },
        context: mockContext,
      })
    );

    expect((response as any).booking?.id).toBe("legacy-booking");
  });

  it("reads another user's booking when the caller can see all bookings", async () => {
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionFixture({
        roles: ["ADMIN"],
        organizationId: "org-attacker",
      })
    );
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "victim-booking",
      name: "Victim booking",
      custodianUserId: "user-victim",
      custodianTeamMember: { userId: "user-victim" },
    } as any);

    const response = await loader(
      createLoaderArgs({
        request: makeLoaderRequest(),
        params: { bookingId: "victim-booking" },
        context: mockContext,
      })
    );

    expect((response as any).booking?.id).toBe("victim-booking");
  });

  it("reads another user's booking for a Base user once the workspace lets Base users see all bookings", async () => {
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionFixture({
        roles: ["BASE"],
        organizationId: "org-attacker",
        workspace: { baseUserCanSeeBookings: true },
      })
    );
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "victim-booking",
      name: "Victim booking",
      custodianUserId: "user-victim",
      custodianTeamMember: { userId: "user-victim" },
    } as any);

    const response = await loader(
      createLoaderArgs({
        request: makeLoaderRequest(),
        params: { bookingId: "victim-booking" },
        context: mockContext,
      })
    );

    expect((response as any).booking?.id).toBe("victim-booking");
  });

  it("reads the titles of the links in the booking's notes once, for the session's workspace", async () => {
    // The workspace comes from the permission check, never from the URL.
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionFixture({
        roles: ["ADMIN"],
        organizationId: "org-from-session",
      })
    );
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "victim-booking",
      name: "Shoot day",
      custodianUserId: "user-victim",
      custodianTeamMember: { userId: "user-victim" },
    } as any);
    const notes = [
      {
        id: "note-1",
        type: "COMMENT",
        content: "Call sheet: https://example.com/m.pdf",
      },
      { id: "note-2", type: "UPDATE", content: "Booking checked out" },
    ];
    vi.mocked(bookingNoteService.getBookingNotes).mockResolvedValue(
      notes as any
    );
    const linkTitles = {
      "https://example.com/m.pdf": { pageTitle: "Manual", customTitle: null },
    };
    vi.mocked(linkPreviewService.getLinkTitles).mockResolvedValue(linkTitles);

    const response = (await loader(
      createLoaderArgs({
        request: makeLoaderRequest(),
        params: { bookingId: "victim-booking" },
        context: mockContext,
      })
    )) as any;

    expect(linkPreviewService.getLinkTitles).toHaveBeenCalledTimes(1);
    expect(linkPreviewService.getLinkTitles).toHaveBeenCalledWith({
      organizationId: "org-from-session",
      notes,
    });
    // The very notes the page shows, not a copy or a subset.
    expect(
      vi.mocked(linkPreviewService.getLinkTitles).mock.calls[0][0].notes
    ).toBe(response.booking.notes);
    expect(response.linkTitles).toEqual(linkTitles);
  });

  it("returns the current names of the people the notes mention, and the reader's unread notifications about the comments it returns", async () => {
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionFixture({
        roles: ["ADMIN"],
        organizationId: "org-from-session",
      })
    );
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "victim-booking",
      name: "Shoot day",
      custodianUserId: "user-victim",
      custodianTeamMember: { userId: "user-victim" },
    } as never);
    const notes = [
      { id: "note-1", type: "COMMENT", content: 'hi {% mention id="u-1" /%}' },
    ];
    vi.mocked(bookingNoteService.getBookingNotes).mockResolvedValue(
      notes as never
    );
    const mentionNames = { "u-1": "Sam", "u-2": "Former member" };
    vi.mocked(notificationService.getMentionedPeopleForNotes).mockResolvedValue(
      { names: mentionNames, memberIds: ["u-1"] }
    );
    vi.mocked(
      notificationService.getUnreadNotificationIdsForNotes
    ).mockResolvedValue(["n-1", "n-2"]);

    // The fields of the loader's data this test reads.
    const response = (await loader(
      createLoaderArgs({
        request: makeLoaderRequest(),
        params: { bookingId: "victim-booking" },
        context: mockContext,
      })
    )) as unknown as {
      mentionNames: Record<string, string>;
      mentionMemberIds: string[];
      unreadMentionIds: string[];
    };

    expect(notificationService.getMentionedPeopleForNotes).toHaveBeenCalledWith(
      {
        organizationId: "org-from-session",
        notes,
      }
    );
    expect(response.mentionNames).toEqual(mentionNames);
    // Only a current member's chip may link.
    expect(response.mentionMemberIds).toEqual(["u-1"]);
    // Asked for the comments the loader read, never for the whole booking: a
    // mention that commits after that read is not acknowledged by this page.
    expect(
      notificationService.getUnreadNotificationIdsForNotes
    ).toHaveBeenCalledWith({
      userId: "user-attacker",
      organizationId: "org-from-session",
      bookingNoteIds: ["note-1"],
    });
    expect(response.unreadMentionIds).toEqual(["n-1", "n-2"]);
  });

  it("still returns the comments when the unread notification read fails", async () => {
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionFixture({
        roles: ["ADMIN"],
        organizationId: "org-from-session",
      })
    );
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "victim-booking",
      name: "Shoot day",
      custodianUserId: "user-victim",
      custodianTeamMember: { userId: "user-victim" },
    } as never);
    const notes = [{ id: "note-1", type: "COMMENT", content: "hi" }];
    vi.mocked(bookingNoteService.getBookingNotes).mockResolvedValue(
      notes as never
    );
    vi.mocked(
      notificationService.getUnreadNotificationIdsForNotes
    ).mockRejectedValueOnce(new Error("notification read failed"));

    const response = (await loader(
      createLoaderArgs({
        request: makeLoaderRequest(),
        params: { bookingId: "victim-booking" },
        context: mockContext,
      })
    )) as unknown as {
      booking: { notes: unknown[] };
      unreadMentionIds: string[];
    };

    expect(response.booking.notes).toEqual(notes);
    // Nothing is marked read when the page could not tell what was unread.
    expect(response.unreadMentionIds).toEqual([]);
  });
});
