/**
 * Tests for the mobile Book-by-Model picker endpoint.
 *
 * Two behaviors matter: (1) the booking read is custodian-scoped for
 * SELF_SERVICE / BASE — they may only pick models against a booking they own
 * (same rule as the booking detail read), and (2) the response is trimmed to a
 * mobile shape (drops the web-only DynamicSelect seed list).
 *
 * @see {@link file://./bookings.available-models.ts} route under test
 */

import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLoaderArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import {
  requireMobileAuth,
  requireOrganizationAccess,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import { getBookingModelTabData } from "~/modules/booking-model-request/service.server";

import { loader } from "~/routes/api+/mobile+/bookings.available-models";

import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { mobileUserContext } from "@helpers/mobile-user-context";

// @vitest-environment node

// why: db is the integration boundary — we assert the `where` the route builds
// so the custodian scoping is provably applied. Mock booking.findFirst only.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: { findFirst: vi.fn() },
    // why: a custody-restricted read resolves every team-member row the caller
    // holds in the org, so `resolveCustodianScope` reaches this. Defaults to
    // none; the scoping test supplies its own.
    teamMember: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

// why: auth/entitlement helpers are out of scope; stub them but keep
// getMobileUserContext a spy so tests can vary the caller's role.
vi.mock("~/modules/api/mobile-auth.server", async () => {
  const actual = await vi.importActual<typeof MobileAuthServer>(
    "~/modules/api/mobile-auth.server"
  );
  return {
    ...actual,
    requireMobileAuth: vi.fn(),
    requireOrganizationAccess: vi.fn(),
    assertMobileCanUseBookings: vi.fn(),
    getMobileUserContext: vi.fn(),
  };
});

// why: the availability math is covered by the service's own unit tests; here
// we only assert the route forwards the booking and trims the payload.
vi.mock("~/modules/booking-model-request/service.server", () => ({
  getBookingModelTabData: vi.fn(),
}));

const findFirstMock = vi.mocked(db.booking.findFirst);
const requireMobileAuthMock = vi.mocked(requireMobileAuth);
const requireOrganizationAccessMock = vi.mocked(requireOrganizationAccess);
const getMobileUserContextMock = vi.mocked(getMobileUserContext);
const getTabDataMock = vi.mocked(getBookingModelTabData);

const CALLER_ID = "user-self";
const ORG_ID = "org-1";
const BOOKING_ID = "booking-1";

function withRole(role: OrganizationRoles) {
  getMobileUserContextMock.mockResolvedValue(
    // The guard reads the full array, not roles[0].
    mobileUserContext({ roles: [role] })
  );
}

function makeArgs() {
  return createLoaderArgs({
    request: new Request(
      `http://localhost:3000/api/mobile/bookings/available-models?bookingId=${BOOKING_ID}`
    ),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  requireMobileAuthMock.mockResolvedValue({
    user: { id: CALLER_ID },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  requireOrganizationAccessMock.mockResolvedValue(ORG_ID);
  findFirstMock.mockResolvedValue({
    id: BOOKING_ID,
    from: null,
    to: null,
    modelRequests: [],
  } as never);
  getTabDataMock.mockResolvedValue({
    showModelsTab: true,
    assetModels: [],
    totalAssetModels: 0,
    matchedAssetModels: 0,
    modelsPage: 1,
    modelsPerPage: 50,
    modelRequests: [],
  });
});

describe("GET /api/mobile/bookings/available-models", () => {
  it("scopes the booking read to the caller's custody for SELF_SERVICE", async () => {
    withRole(OrganizationRoles.SELF_SERVICE);

    await loader(makeArgs());

    const where = findFirstMock.mock.calls[0]![0]!.where;
    expect(where).toMatchObject({ id: BOOKING_ID, organizationId: ORG_ID });

    // Custody sits on the caller's user link OR on any team-member row they
    // hold — a booking assigned to a team member before a user was attached to
    // it keeps `custodianUserId` NULL, and matching that link alone hides
    // exactly the bookings those callers own. AND-ed, so nothing beside it can
    // widen the restriction away.
    expect(where).not.toHaveProperty("custodianUserId");
    expect(where!.AND).toContainEqual({ custodianUserId: CALLER_ID });
  });

  it("includes the caller's team-member links in the custody scope", async () => {
    withRole(OrganizationRoles.SELF_SERVICE);
    // why: this is the lookup `resolveCustodianScope` performs; a user may hold
    // more than one team-member row in an org (no unique on the pair).
    vi.mocked(db.teamMember.findMany).mockResolvedValueOnce([
      { id: "tm-1" },
      { id: "tm-2" },
    ] as never);

    await loader(makeArgs());

    const where = findFirstMock.mock.calls[0]![0]!.where;
    expect(where!.AND).toContainEqual({
      OR: [
        { custodianUserId: CALLER_ID },
        { custodianTeamMemberId: { in: ["tm-1", "tm-2"] } },
      ],
    });
  });

  it("hides another member's DRAFT booking, even from an ADMIN", async () => {
    // A DRAFT booking is private to its creator, which is the rule the detail
    // route enforces. Custody scoping cannot stand in for it: ADMIN and OWNER
    // are not custody-scoped at all, so without this clause naming a
    // colleague's draft id returns its model reservations and availability.
    withRole(OrganizationRoles.ADMIN);

    await loader(makeArgs());

    const where = findFirstMock.mock.calls[0]![0]!.where;
    expect(where!.AND).toContainEqual({
      OR: [
        { status: { not: "DRAFT" } },
        { AND: [{ status: "DRAFT" }, { creatorId: CALLER_ID }] },
      ],
    });
  });

  it("does NOT custody-scope the booking read for ADMIN", async () => {
    withRole(OrganizationRoles.ADMIN);

    await loader(makeArgs());

    const where = findFirstMock.mock.calls[0]![0]!.where;
    expect(where).not.toHaveProperty("custodianUserId");
    // The AND carries draft privacy for every role, but no custody branch.
    expect(where!.AND).toHaveLength(1);
  });

  it("forwards the `s` query param to getBookingModelTabData as `search` (server-side model search)", async () => {
    // Regression for the >50-models gap: the picker list is capped, so search
    // must reach the server — a client-only filter can't find later models.
    withRole(OrganizationRoles.ADMIN);

    await loader(
      createLoaderArgs({
        request: new Request(
          `http://localhost:3000/api/mobile/bookings/available-models?bookingId=${BOOKING_ID}&s=dell`
        ),
      })
    );

    expect(getTabDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG_ID, search: "dell" })
    );
  });

  it("404s when the booking is not visible to the caller", async () => {
    withRole(OrganizationRoles.SELF_SERVICE);
    findFirstMock.mockResolvedValue(null);

    const response = await loader(makeArgs());

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(404);
    expect(getTabDataMock).not.toHaveBeenCalled();
  });

  it("trims each model to the mobile shape (availability fields only)", async () => {
    withRole(OrganizationRoles.ADMIN);
    getTabDataMock.mockResolvedValue({
      showModelsTab: true,
      assetModels: [
        {
          id: "m-1",
          name: "Dell XPS",
          image: "https://cdn.example/dell.jpg",
          thumbnailImage: "https://cdn.example/dell-thumb.jpg",
          defaultCategory: { id: "c-1", name: "Laptops", color: "#123456" },
          namedNotInCustody: 1,
          total: 10,
          available: 6,
          inCustody: 1,
          reservedConcrete: 2,
          reservedViaRequest: 1,
          notReturned: {
            count: 1,
            bookings: [{ id: "late", name: "Late shoot", units: 1 }],
          },
        },
      ],
      totalAssetModels: 1,
      matchedAssetModels: 1,
      modelsPage: 1,
      modelsPerPage: 50,
      modelRequests: [
        {
          assetModelId: "m-1",
          assetModelName: "Dell XPS",
          quantity: 3,
          fulfilledQuantity: 1,
          fulfilledAt: null,
        },
      ],
    });

    const response = await loader(makeArgs());
    assertIsDataWithResponseInit(response);
    const body = response.data as {
      showModelsTab: boolean;
      assetModels: Array<Record<string, unknown>>;
      totalAssetModels: number;
      modelRequests: Array<{ assetModelId: string }>;
    };

    expect(body.showModelsTab).toBe(true);
    expect(body.assetModels[0]).toMatchObject({ id: "m-1", available: 6 });
    expect(body.totalAssetModels).toBe(1);
    expect(body.modelRequests[0]).toMatchObject({ assetModelId: "m-1" });
    // The app's contract is the availability fields, including the named
    // units its reservation cap needs and the late units its row notes; the
    // web table's image and category stay out of the mobile payload.
    expect(Object.keys(body.assetModels[0]).sort()).toEqual([
      "available",
      "id",
      "inCustody",
      "name",
      "namedNotInCustody",
      "notReturned",
      "reservedConcrete",
      "reservedViaRequest",
      "total",
    ]);
    expect(body.assetModels[0]?.namedNotInCustody).toBe(1);
    // The late units travel as the service reduced them for this caller.
    expect(body.assetModels[0]?.notReturned).toEqual({
      count: 1,
      bookings: [{ id: "late", name: "Late shoot", units: 1 }],
    });
  });

  it("asks for late bookings by name only for a member who sees every booking", async () => {
    // The service names other members' late bookings for whoever it is told
    // sees every booking, so the route must pass the caller's own reach.
    withRole(OrganizationRoles.ADMIN);
    await loader(makeArgs());
    expect(getTabDataMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ viewer: { seesAllBookings: true } })
    );

    withRole(OrganizationRoles.SELF_SERVICE);
    await loader(makeArgs());
    expect(getTabDataMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ viewer: { seesAllBookings: false } })
    );
  });
});
