// @vitest-environment node
/**
 * Booking overview page loader: the slice attribution it ships to the page.
 *
 * Pins that the loader asks for the booking's slice attribution (who checked
 * each slice out and in, and when) with the booking's id and the caller's own
 * workspace, and that the answer reaches the page unchanged as
 * `sliceAttribution`, which feeds the "Checked out on/by" and "Checked in
 * on/by" cells.
 *
 * Also pins that the lifecycle progress it ships knows whether the booking
 * has check-out sessions: with one and no departed slice, a never-scanned
 * item stays Booked on a finished booking.
 *
 * @see {@link file://./../../../app/routes/_layout+/bookings.$bookingId.overview.tsx}
 */

import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { permissionContext } from "@helpers/role-access";
import { createLoaderArgs } from "@mocks/remix";
import type { BookingSliceAttribution } from "~/modules/booking/slice-attribution";

// why: the permission gate is not under test; the caller is an admin of org-1
const { requirePermissionMock } = vi.hoisted(() => ({
  requirePermissionMock: vi.fn(),
}));
vi.mock("~/utils/roles.server", () => ({
  requirePermission: requirePermissionMock,
}));

// why: the approve check only decides whether a request version is read, a
// database read this booking (a draft) never uses
vi.mock("~/utils/permissions/permission.validator.server", () => ({
  hasPermission: vi.fn(async () => false),
}));

// why: the reader is the seam under test; its own queries have their own tests
const { getBookingSliceAttributionMock } = vi.hoisted(() => ({
  getBookingSliceAttributionMock: vi.fn(),
}));
vi.mock("~/modules/booking/slice-attribution.server", () => ({
  getBookingSliceAttribution: getBookingSliceAttributionMock,
}));

// why: the booking lookup and the booking flags each reach a database
const { getBookingMock } = vi.hoisted(() => ({ getBookingMock: vi.fn() }));
vi.mock("~/modules/booking/service.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("~/modules/booking/service.server")
  >()),
  getBooking: getBookingMock,
  getBookingFlags: vi.fn(async () => ({})),
  getOutOfServiceKitMembersStillToGoOut: vi.fn(async () => []),
}));

// why: the team member pickers are database reads the page passes through
vi.mock("~/modules/team-member/service.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("~/modules/team-member/service.server")
  >()),
  getTeamMemberForCustodianFilter: vi.fn(async () => ({
    teamMembers: [],
    totalTeamMembers: 0,
  })),
  getTeamMemberForForm: vi.fn(async () => ({ teamMembers: [] })),
  getTeamMembersForNotify: vi.fn(async () => ({
    teamMembersForNotify: [],
    totalTeamMembersForNotify: 0,
  })),
}));

// why: measuring the model reservations is a database read with its own tests
vi.mock("~/modules/booking-model-request/service.server", async () => ({
  measureModelRequestsForBooking: vi.fn(async () => ({
    shortfalls: [],
    notReturned: [],
  })),
}));

// why: the source location lookups are database reads with their own tests
vi.mock("~/modules/booking/checkout-source-location.server", async () => ({
  assertNoCheckoutSourceQuestions: vi.fn(),
  getCheckoutSourceQuestions: vi.fn(async () => []),
  loadMultiPlacedPoolIds: vi.fn(async () => new Set<string>()),
  loadSliceSourceLocations: vi.fn(async () => new Map()),
}));

// why: workspace availability is a database read with its own tests
vi.mock("~/modules/booking/booking-overview-availability.server", () => ({
  buildAvailableUnitsByAsset: vi.fn(async () => ({})),
}));

// why: the loader reads tags, assets, kits, removed-slice returns and the
// booking settings directly through Prisma
vi.mock("~/database/db.server", () => ({
  db: {
    tag: { findMany: vi.fn(async () => []) },
    asset: { findMany: vi.fn(async () => []) },
    kit: { findMany: vi.fn(async () => []) },
    consumptionLog: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
    },
    partialBookingCheckout: { findMany: vi.fn(async () => []) },
    partialBookingCheckin: { findMany: vi.fn(async () => []) },
    bookingAsset: { findMany: vi.fn(async () => []) },
    bookingSettings: { findUnique: vi.fn(async () => null) },
  },
}));

import { db } from "~/database/db.server";
import { measureModelRequestsForBooking } from "~/modules/booking-model-request/service.server";
import { loader } from "~/routes/_layout+/bookings.$bookingId.overview";

const ORG_ID = "org-1";
const BOOKING_ID = "booking-zz-1";

/** A recognisable attribution: one slice checked out by a made-up user. */
const ATTRIBUTION: BookingSliceAttribution = {
  slices: {
    "ba-zz-1": {
      checkedOut: { at: new Date("2026-11-01T09:00:00Z"), byId: "user-zz-1" },
      checkedIn: null,
    },
  },
  users: {
    "user-zz-1": {
      id: "user-zz-1",
      firstName: "ZZ",
      lastName: "Tester",
      displayName: "ZZ Tester",
      profilePicture: null,
    },
  },
};

/** An empty draft booking in org-1, the least the loader needs to render. */
function draftBooking() {
  return {
    id: BOOKING_ID,
    name: "ZZ Test Booking",
    status: "DRAFT",
    from: new Date("2026-12-20T09:00:00Z"),
    to: new Date("2026-12-21T17:00:00Z"),
    approvedAt: null,
    archivedWithoutCheckin: false,
    creatorId: "user-1",
    custodianUserId: "user-1",
    custodianTeamMemberId: null,
    organizationId: ORG_ID,
    bookingAssets: [],
    modelRequests: [],
  };
}

/** Runs the loader as an admin of org-1 and returns its unwrapped payload. */
async function loadOverview(): Promise<Record<string, unknown>> {
  const result = (await loader(
    createLoaderArgs({
      request: new Request(`https://app.example.com/bookings/${BOOKING_ID}`),
      params: { bookingId: BOOKING_ID },
      context: { getSession: () => ({ userId: "user-1" }) } as never,
    }) as never
  )) as unknown as Record<string, unknown>;
  // `data(payload(...))` wraps the payload; a bare `payload(...)` does not.
  return (
    result.type === "DataWithResponseInit" ? result.data : result
  ) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  const context = permissionContext({ organizationId: ORG_ID });
  // why: `calculateTotalValueOfAssets` formats in the workspace currency
  requirePermissionMock.mockResolvedValue({
    ...context,
    currentOrganization: { ...context.currentOrganization, currency: "USD" },
  });
  // why: the booking row is a database read; this one is a draft in org-1
  getBookingMock.mockResolvedValue(draftBooking());
  // why: the attribution reader is replaced so its answer is recognisable
  getBookingSliceAttributionMock.mockResolvedValue(ATTRIBUTION);
});

describe("booking overview loader: slice attribution", () => {
  it("reads the attribution for this booking in the caller's workspace", async () => {
    await loadOverview();

    expect(getBookingSliceAttributionMock).toHaveBeenCalledTimes(1);
    expect(getBookingSliceAttributionMock).toHaveBeenCalledWith({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
    });
  });

  it("ships the attribution to the page as sliceAttribution", async () => {
    const payload = await loadOverview();

    expect(payload.sliceAttribution).toEqual(ATTRIBUTION);
  });
});

describe("booking overview loader: the tag picker", () => {
  it("offers the booking tags A to Z", async () => {
    vi.mocked(db.tag.findMany).mockResolvedValue([
      { id: "1", name: "ZZ Zone 10" },
      { id: "2", name: "ZZ Zone 2" },
      { id: "3", name: "zz easel" },
    ] as never);

    const payload = await loadOverview();

    expect(payload.tags).toEqual([
      { id: "3", name: "zz easel" },
      { id: "2", name: "ZZ Zone 2" },
      { id: "1", name: "ZZ Zone 10" },
    ]);
  });
});

describe("booking overview loader: progress on a booking checked out by scan", () => {
  /**
   * A finished booking holding one camera that never left: its slice carries
   * no check-out marker.
   */
  function finishedBookingWithUnscannedCamera() {
    return {
      ...draftBooking(),
      status: "COMPLETE",
      bookingAssets: [
        {
          id: "ba-zz-1",
          assetId: "asset-zz-1",
          quantity: 1,
          assetKitId: null,
          assetKit: null,
          checkedOutAt: null,
          checkedOutById: null,
          checkedInAt: null,
          checkedInById: null,
          asset: {
            id: "asset-zz-1",
            title: "ZZ Test Camera",
            status: "AVAILABLE",
            type: "INDIVIDUAL",
            availableToBook: true,
            valuation: null,
            quantity: null,
            category: null,
            assetKits: [],
          },
        },
      ],
    };
  }

  beforeEach(() => {
    getBookingMock.mockResolvedValue(finishedBookingWithUnscannedCamera());
    // No slice attribution entry: the camera's slice has no recorded move.
    getBookingSliceAttributionMock.mockResolvedValue({ slices: {}, users: {} });
  });

  it("keeps a never-scanned item Booked when the scanned item has left the booking", async () => {
    // The session of an item removed since: it names no asset on the booking.
    vi.mocked(db.partialBookingCheckout.findMany).mockResolvedValue([
      {
        assetIds: ["asset-zz-removed"],
        checkoutTimestamp: new Date("2026-12-20T10:00:00Z"),
        checkedOutBy: null,
      },
    ] as never);

    const payload = await loadOverview();

    expect(payload.lifecycleProgress).toMatchObject({
      bookedCount: 1,
      returnedCount: 0,
    });
  });

  it("reads the same booking as returned when it has no check-out session", async () => {
    vi.mocked(db.partialBookingCheckout.findMany).mockResolvedValue([]);

    const payload = await loadOverview();

    expect(payload.lifecycleProgress).toMatchObject({
      bookedCount: 0,
      returnedCount: 1,
    });
  });
});

describe("booking overview loader: model reservations", () => {
  /** One reserved model with a late unit, as the service reports it. */
  const MEASURE = {
    shortfalls: [],
    notReturned: [
      { assetModelId: "model-zz-1", count: 1, bookings: [], needed: true },
    ],
  };

  beforeEach(() => {
    vi.mocked(measureModelRequestsForBooking).mockResolvedValue(MEASURE);
  });

  it("ships the late units to the page and lets an admin have their bookings named", async () => {
    const payload = await loadOverview();

    expect(payload.modelUnitsNotReturned).toEqual(MEASURE.notReturned);
    expect(payload.modelShortfalls).toEqual([]);
    expect(measureModelRequestsForBooking).toHaveBeenCalledWith(
      expect.objectContaining({ viewer: { seesAllBookings: true } })
    );
  });

  it("does not let a member who sees only their own bookings have them named", async () => {
    const context = permissionContext({
      organizationId: ORG_ID,
      roles: [OrganizationRoles.SELF_SERVICE],
    });
    requirePermissionMock.mockResolvedValue({
      ...context,
      currentOrganization: { ...context.currentOrganization, currency: "USD" },
    });

    await loadOverview();

    expect(measureModelRequestsForBooking).toHaveBeenCalledWith(
      expect.objectContaining({ viewer: { seesAllBookings: false } })
    );
  });
});
