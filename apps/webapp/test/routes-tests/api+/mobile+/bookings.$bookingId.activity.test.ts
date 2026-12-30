/**
 * The phone's booking comments: who may read them, and the page it gets.
 *
 * The route answers the same read rule as the web activity page, in the same
 * order: `bookingNote: read`, then `canSeeBooking` on the loaded booking, and
 * only then a read of the notes. Each refusal is asserted here together with
 * the fact that no note was read for it. The answers are checked against the
 * samples the companion reads (`apps/companion/lib/api/contracts/booking-activity.json`).
 *
 * @see {@link file://./../../../../app/routes/api+/mobile+/bookings.$bookingId.activity.ts} loader under test
 * @see {@link file://./../../../helpers/mobile-booking-activity-contract.ts}
 */
import type { Prisma } from "@prisma/client";
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLoaderArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import {
  assertMobileCanUseBookings,
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { bookingDraftVisibilityClause } from "~/modules/booking/draft-visibility";
import { loader } from "~/routes/api+/mobile+/bookings.$bookingId.activity";
import { ShelfError } from "~/utils/error";
import { buildMentionRoleTag, buildMentionTag } from "~/utils/mention-markdoc";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";

import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { mobileBookingActivityContract } from "@helpers/mobile-booking-activity-contract";
import { mobileUserContext } from "@helpers/mobile-user-context";

// @vitest-environment node

// why: the module instantiates a real Prisma client at load and would try to
// connect; the suite runs with no database. The reads are spies so the tests
// can assert what was queried and, for a refusal, that no note was read.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: { findFirst: vi.fn() },
    bookingNote: { findMany: vi.fn() },
    userOrganization: { findMany: vi.fn() },
  },
}));

// why: JWT validation, org membership, the tier lookup and the permission
// matrix read the database; the caller's context is the variable under test.
// The remaining exports stay real.
vi.mock("~/modules/api/mobile-auth.server", async () => {
  const actual = await vi.importActual<typeof MobileAuthServer>(
    "~/modules/api/mobile-auth.server"
  );
  return {
    ...actual,
    requireMobileAuth: vi.fn(),
    requireOrganizationAccess: vi.fn(),
    assertMobileCanUseBookings: vi.fn(),
    requireMobilePermission: vi.fn(),
    getMobileUserContext: vi.fn(),
  };
});

const CALLER = "user-1";
const SOMEONE_ELSE = "user-9";

const findBookingMock = vi.mocked(db.booking.findFirst);
const findNotesMock = vi.mocked(db.bookingNote.findMany);
const findMembersMock = vi.mocked(db.userOrganization.findMany);
const contextMock = vi.mocked(getMobileUserContext);

/** The booking row as the route selects it. */
function bookingRow(
  overrides: Partial<{
    status: string;
    creatorId: string | null;
    custodianUserId: string | null;
    custodianTeamMember: { userId: string | null } | null;
  }> = {}
) {
  return {
    id: "booking-1",
    name: "ZZ Test Shoot",
    status: "RESERVED",
    creatorId: SOMEONE_ELSE,
    custodianUserId: CALLER,
    custodianTeamMember: null,
    ...overrides,
  } as never;
}

/** The note rows behind the contract's `firstPage`, plus one past the page. */
function noteRows() {
  return [
    {
      id: "note-2",
      content: "Lens is in the **blue** case, see https://example.com",
      createdAt: new Date("2026-12-02T10:00:00.000Z"),
      user: {
        id: "user-2",
        firstName: "Legal",
        lastName: "Name",
        displayName: "ZZ Test User",
      },
    },
    {
      id: "note-1",
      content: "Picked up early.",
      createdAt: new Date("2026-12-01T09:00:00.000Z"),
      user: null,
    },
    {
      id: "note-0",
      content: "Booked.",
      createdAt: new Date("2026-11-30T09:00:00.000Z"),
      user: null,
    },
  ] as never;
}

/** Calls the loader with a query string. */
async function get(query = "") {
  const response = await loader(
    createLoaderArgs({
      request: new Request(
        `http://localhost:3000/api/mobile/bookings/booking-1/activity?orgId=org-1${query}`
      ),
      params: { bookingId: "booking-1" },
    })
  );
  assertIsDataWithResponseInit(response);
  return { status: response.init?.status ?? 200, body: response.data };
}

/** The `findMany` arguments of the last notes read. */
function lastNotesQuery(): Prisma.BookingNoteFindManyArgs | undefined {
  return findNotesMock.mock.calls.at(-1)?.[0] as
    | Prisma.BookingNoteFindManyArgs
    | undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMobileAuth).mockResolvedValue({
    user: { id: CALLER },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  vi.mocked(requireOrganizationAccess).mockResolvedValue("org-1");
  vi.mocked(assertMobileCanUseBookings).mockResolvedValue(undefined);
  vi.mocked(requireMobilePermission).mockResolvedValue(undefined);
  contextMock.mockResolvedValue(
    mobileUserContext({ roles: [OrganizationRoles.ADMIN] })
  );
  findBookingMock.mockResolvedValue(bookingRow());
  findNotesMock.mockResolvedValue([]);
  findMembersMock.mockResolvedValue([]);
});

describe("GET /api/mobile/bookings/:bookingId/activity: the answer", () => {
  const contract = mobileBookingActivityContract();

  it("answers a page with more after it with exactly the firstPage sample", async () => {
    findNotesMock.mockResolvedValue(noteRows());

    const answer = await get("&limit=2");

    expect(answer).toEqual({ status: 200, body: contract.firstPage });
    // Nobody is mentioned on this page, so no member is looked up.
    expect(findMembersMock).not.toHaveBeenCalled();
    // The author is named by their display name, so it must be read.
    expect(lastNotesQuery()?.select?.user).toMatchObject({
      select: {
        id: true,
        displayName: true,
        firstName: true,
        lastName: true,
      },
    });
  });

  it("reads comments only, of this booking in this workspace, newest first", async () => {
    await get();

    const query = lastNotesQuery();
    expect(query?.where).toEqual({
      bookingId: "booking-1",
      booking: { organizationId: "org-1" },
      type: "COMMENT",
    });
    expect(query?.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    // One more than a page tells whether another page follows.
    expect(query?.take).toBe(21);
  });

  it("answers the page after the last comment with exactly the lastPage sample", async () => {
    const answer = await get();

    expect(answer).toEqual({ status: 200, body: contract.lastPage });
  });

  it("reads the next page strictly after the cursor it sent", async () => {
    findNotesMock.mockResolvedValue([]);

    const answer = await get(
      `&cursor=${encodeURIComponent(contract.firstPage.nextCursor!)}`
    );

    expect(answer.status).toBe(200);
    const after = new Date("2026-12-01T09:00:00.000Z");
    expect(lastNotesQuery()?.where?.OR).toEqual([
      { createdAt: { lt: after } },
      { createdAt: after, id: { lt: "note-1" } },
    ]);
  });

  it("answers a page with mentions with exactly the mentionsPage sample", async () => {
    // The tags are written as the web writes them, so the sample the phone
    // reads holds the stored tag format.
    findNotesMock.mockResolvedValue([
      {
        id: "note-3",
        content: `Ask ${buildMentionTag("user-3")} or ${buildMentionRoleTag(
          OrganizationRoles.MANAGER
        )} for the key.`,
        createdAt: new Date("2026-12-03T10:00:00.000Z"),
        user: null,
      },
      {
        id: "note-2",
        content: `${buildMentionTag("user-left")} has the lens.`,
        createdAt: new Date("2026-12-02T10:00:00.000Z"),
        user: null,
      },
      {
        id: "note-1",
        content: "Picked up early.",
        createdAt: new Date("2026-12-01T09:00:00.000Z"),
        user: null,
      },
      // The row past the page: read to know that more follows, never sent.
      {
        id: "note-0",
        content: `Thanks ${buildMentionTag("user-later")}`,
        createdAt: new Date("2026-11-30T09:00:00.000Z"),
        user: null,
      },
    ] as never);
    // user-left has no membership in this workspace.
    findMembersMock.mockResolvedValue([
      {
        userId: "user-3",
        user: { firstName: "Legal", lastName: "Name", displayName: "ZZ Third" },
      },
    ] as never);

    const answer = await get("&limit=3");

    expect(answer).toEqual({ status: 200, body: contract.mentionsPage });
    // Members of this workspace only, and only the people this page mentions.
    expect(findMembersMock).toHaveBeenCalledTimes(1);
    expect(findMembersMock.mock.calls[0]?.[0]?.where).toEqual({
      organizationId: "org-1",
      userId: { in: ["user-3", "user-left"] },
    });
  });

  it("sends no next cursor when the page is exactly full and nothing follows", async () => {
    // Three comments and a page of three: the extra row the query asks for is
    // not there, so this is the last page.
    findNotesMock.mockResolvedValue(noteRows());

    const answer = await get("&limit=3");

    expect(answer.status).toBe(200);
    const body = answer.body as { comments: unknown[]; nextCursor: unknown };
    expect(body.comments).toHaveLength(3);
    expect(body.nextCursor).toBeNull();
  });

  it("caps a page at 50 comments", async () => {
    await get("&limit=500");

    expect(lastNotesQuery()?.take).toBe(51);
  });

  it.each([
    ["not base64 JSON", "&cursor=nonsense"],
    [
      "JSON of the wrong shape",
      `&cursor=${Buffer.from(JSON.stringify({ id: "x" })).toString(
        "base64url"
      )}`,
    ],
    ["a page size of zero", "&limit=0"],
  ])("refuses %s with 400 and reads no note", async (_label, query) => {
    const answer = await get(query);

    expect(answer.status).toBe(400);
    expect(findNotesMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/mobile/bookings/:bookingId/activity: who may read", () => {
  const contract = mobileBookingActivityContract();

  it("checks the bookings tier and bookingNote: read before reading anything", async () => {
    await get();

    expect(assertMobileCanUseBookings).toHaveBeenCalledWith("org-1");
    // Every role holds bookingNote: read in the matrix, so the check itself
    // is what is pinned here.
    expect(requireMobilePermission).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: "org-1",
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    });
  });

  it("refuses a workspace without bookings and reads no booking", async () => {
    vi.mocked(assertMobileCanUseBookings).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Bookings need a Team workspace.",
        label: "Booking",
        status: 403,
      })
    );

    const answer = await get();

    expect(answer.status).toBe(403);
    expect(findBookingMock).not.toHaveBeenCalled();
    expect(findNotesMock).not.toHaveBeenCalled();
  });

  it("refuses a member without bookingNote: read and reads no booking", async () => {
    vi.mocked(requireMobilePermission).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "You do not have permission.",
        label: "Permission",
        status: 403,
      })
    );

    const answer = await get();

    expect(answer.status).toBe(403);
    expect(findBookingMock).not.toHaveBeenCalled();
    expect(findNotesMock).not.toHaveBeenCalled();
  });

  it("reads the booking in the caller's workspace with the draft clause", async () => {
    await get();

    expect(findBookingMock.mock.calls.at(-1)?.[0]?.where).toEqual({
      id: "booking-1",
      organizationId: "org-1",
      AND: [bookingDraftVisibilityClause(CALLER)],
    });
  });

  it("answers 404 for a booking in another workspace or someone else's draft", async () => {
    // Both are left out by the query's workspace scope and draft clause.
    findBookingMock.mockResolvedValue(null);

    const answer = await get();

    // The phone tells this refusal from a server without the route by the
    // error body, so the body is pinned too.
    expect(answer).toEqual({ status: 404, body: contract.notFound });
    expect(findNotesMock).not.toHaveBeenCalled();
  });

  it.each([
    [OrganizationRoles.BASE, { baseUserCanSeeBookings: false }],
    [OrganizationRoles.SELF_SERVICE, { selfServiceCanSeeBookings: false }],
  ])(
    "refuses a %s member who does not hold the booking with exactly the refused sample",
    async (role, workspace) => {
      contextMock.mockResolvedValue(
        mobileUserContext({ roles: [role], workspace })
      );
      findBookingMock.mockResolvedValue(
        bookingRow({ custodianUserId: SOMEONE_ELSE })
      );

      const answer = await get();

      expect(answer).toEqual({ status: 403, body: contract.refused });
      expect(findNotesMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    [OrganizationRoles.BASE, { baseUserCanSeeBookings: true }],
    [OrganizationRoles.SELF_SERVICE, { selfServiceCanSeeBookings: true }],
  ])(
    "lets a %s member read another's booking once the workspace lets them see bookings",
    async (role, workspace) => {
      contextMock.mockResolvedValue(
        mobileUserContext({ roles: [role], workspace })
      );
      findBookingMock.mockResolvedValue(
        bookingRow({ custodianUserId: SOMEONE_ELSE })
      );

      const answer = await get();

      expect(answer.status).toBe(200);
      expect(findNotesMock).toHaveBeenCalledTimes(1);
    }
  );

  it("lets a BASE member read the booking they hold through the team-member link", async () => {
    contextMock.mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.BASE] })
    );
    findBookingMock.mockResolvedValue(
      bookingRow({
        custodianUserId: null,
        custodianTeamMember: { userId: CALLER },
      })
    );

    const answer = await get();

    expect(answer.status).toBe(200);
    // The rule reads both custody links, so both must be read; the id and
    // name are what the answer names the booking by.
    expect(findBookingMock.mock.calls[0]![0]!.select).toEqual({
      id: true,
      name: true,
      status: true,
      creatorId: true,
      custodianUserId: true,
      custodianTeamMember: { select: { userId: true } },
    });
  });
});
