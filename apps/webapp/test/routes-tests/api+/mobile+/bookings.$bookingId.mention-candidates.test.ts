/**
 * The phone's "@" picker list for a booking comment.
 *
 * Asserts the route answers from the web's own picker service, behind the
 * same permission and the booking gate of the activity route, and in the
 * shape the companion reads.
 *
 * @see {@link file://./../../../../app/routes/api+/mobile+/bookings.$bookingId.mention-candidates.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLoaderArgs } from "@mocks/remix";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { mobileMentionsContract } from "@helpers/mobile-mentions-contract";
import { mobileUserContext } from "@helpers/mobile-user-context";

import { db } from "~/database/db.server";
import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import {
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { getBookingMentionPicker } from "~/modules/notification/service.server";
import { loader } from "~/routes/api+/mobile+/bookings.$bookingId.mention-candidates";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";

// @vitest-environment node

// why: the module opens a real Prisma client at load; the suite has no
// database. `booking.findFirst` answers the booking gate.
vi.mock("~/database/db.server", () => ({
  db: { booking: { findFirst: vi.fn() } },
}));

// why: JWT validation, membership and the matrix lookup need a database; the
// caller's context is the variable under test. The rest stays real.
vi.mock("~/modules/api/mobile-auth.server", async () => {
  const actual = await vi.importActual<typeof MobileAuthServer>(
    "~/modules/api/mobile-auth.server"
  );
  return {
    ...actual,
    requireMobileAuth: vi.fn(),
    requireOrganizationAccess: vi.fn(),
    requireMobilePermission: vi.fn(),
    assertMobileCanUseBookings: vi.fn(),
    getMobileUserContext: vi.fn(),
  };
});

// why: the picker service reads members from the database; its own suite
// covers who it offers (roles, custody switch, drafts, the author).
vi.mock("~/modules/notification/service.server", () => ({
  getBookingMentionPicker: vi.fn(),
}));

const CALLER = "user-1";
const ORG = "org-1";
const BOOKING = "booking-1";
const contract = mobileMentionsContract();

function get() {
  return loader(
    createLoaderArgs({
      request: new Request(
        `http://localhost/api/mobile/bookings/${BOOKING}/mention-candidates?orgId=${ORG}`
      ),
      params: { bookingId: BOOKING },
    })
  );
}

function answerOf(response: unknown) {
  assertIsDataWithResponseInit(response);
  return { status: response.init?.status ?? 200, body: response.data };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMobileAuth).mockResolvedValue({
    user: { id: CALLER },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  vi.mocked(requireOrganizationAccess).mockResolvedValue(ORG);
  vi.mocked(requireMobilePermission).mockResolvedValue(undefined);
  vi.mocked(getMobileUserContext).mockResolvedValue(mobileUserContext());
  vi.mocked(db.booking.findFirst).mockResolvedValue({
    id: BOOKING,
    status: "RESERVED",
    creatorId: "user-9",
    custodianUserId: "user-9",
    custodianTeamMember: null,
  } as never);
  vi.mocked(getBookingMentionPicker).mockResolvedValue(
    contract.mentionCandidates
  );
});

describe("GET /api/mobile/bookings/:bookingId/mention-candidates", () => {
  it("answers the web picker's people and groups in the shape the app reads", async () => {
    const { status, body } = answerOf(await get());

    expect(status).toBe(200);
    expect(body).toEqual(contract.mentionCandidates);
    expect(getBookingMentionPicker).toHaveBeenCalledWith({
      organizationId: ORG,
      bookingId: BOOKING,
      authorUserId: CALLER,
    });
  });

  it("answers an empty groups list when the service offers no group", async () => {
    vi.mocked(getBookingMentionPicker).mockResolvedValue(
      contract.mentionCandidatesNoGroups
    );

    const { status, body } = answerOf(await get());

    expect(status).toBe(200);
    expect(body).toEqual(contract.mentionCandidatesNoGroups);
    expect(body).toMatchObject({ groups: [] });
  });

  it("asks for bookingNote:create, as the web route does", async () => {
    await get();

    expect(requireMobilePermission).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.create,
    });
  });

  it("offers the picker to a draft's creator and names nobody on someone else's draft, even to its custodian", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: BOOKING,
      status: "DRAFT",
      creatorId: CALLER,
      custodianUserId: "user-9",
      custodianTeamMember: null,
    } as never);
    expect(answerOf(await get()).status).toBe(200);

    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.BASE] })
    );
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      id: BOOKING,
      status: "DRAFT",
      creatorId: "user-9",
      custodianUserId: CALLER,
      custodianTeamMember: null,
    } as never);
    expect(answerOf(await get()).status).toBe(403);
    expect(getBookingMentionPicker).toHaveBeenCalledTimes(1);
  });

  it("names nobody for another workspace's booking", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(null);

    const { status } = answerOf(await get());

    expect(status).toBe(404);
    expect(getBookingMentionPicker).not.toHaveBeenCalled();
  });

  it("names nobody to a Base user with the switches off on someone else's booking", async () => {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.BASE] })
    );

    const { status } = answerOf(await get());

    expect(status).toBe(403);
    expect(getBookingMentionPicker).not.toHaveBeenCalled();
  });
});
