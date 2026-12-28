/**
 * Web partial check-out page: what a direct POST to its action, which skips the
 * loader, is held to before `checkoutAssets` runs.
 *
 * The page's guard runs in both loader and action:
 *  - SELF_SERVICE may check out only a booking they are the custodian of, while
 *    it is reserved, ongoing or overdue. Having created the booking is not
 *    enough, and the workspace toggle that lets them SEE other bookings does
 *    not let them check those out;
 *  - a refusal is a 403, not a 500.
 *
 * @see {@link file://./../../../app/routes/_layout+/bookings.$bookingId.overview.checkout-assets.tsx}
 */

import { OrganizationRoles } from "@prisma/client";
import { permissionContext } from "@helpers/role-access";
import type { WorkspaceAccessSettings } from "~/utils/permissions/role-access";

// why: React Router v7 single fetch — `data()` must return a real Response so
// the action's error path has an assertable status.
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return {
    ...actual,
    data: vi.fn(
      (body: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(body), {
          status: init?.status || 200,
          headers: { "Content-Type": "application/json" },
        })
    ),
  };
});

// why: the permission gate is not under test; each case chooses the caller's role
const { requirePermissionMock } = vi.hoisted(() => ({
  requirePermissionMock: vi.fn(),
}));
vi.mock("~/utils/roles.server", () => ({
  requirePermission: requirePermissionMock,
}));

// why: the booking lookup feeds the guard, and `checkoutAssets` is the sink a
// refused request must never reach; both avoid a database
const { getBookingMock, checkoutAssetsMock, findKitsBookedElsewhereMock } =
  vi.hoisted(() => ({
    getBookingMock: vi.fn(),
    checkoutAssetsMock: vi.fn(),
    findKitsBookedElsewhereMock: vi.fn(),
  }));
vi.mock("~/modules/booking/service.server", () => ({
  getBooking: getBookingMock,
  checkoutAssets: checkoutAssetsMock,
  computeBookingAssetRemainingToCheckOut: vi.fn(),
  computeBookingAssetSliceRemainingToCheckOut: vi.fn(),
  getDetailedPartialCheckoutData: vi.fn(),
  getPartiallyCheckedInAssetIds: vi.fn(),
  findKitsBookedElsewhereAtCheckout: findKitsBookedElsewhereMock,
  // why: the pending-request refusal has its own suite; not pending here.
  assertRequestMayBeCheckedOut: vi.fn().mockResolvedValue(undefined),
}));

// why: loader-only; the source-location question is not under test
vi.mock("~/modules/booking/checkout-source-location.server", () => ({
  getCheckoutSourceQuestions: vi.fn().mockResolvedValue([]),
}));

// why: loader-only database access on import
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the source summaries read the booking's source rows and competing
// holds from the database; each case chooses which slices are short
const { getSliceSourceSummariesMock } = vi.hoisted(() => ({
  getSliceSourceSummariesMock: vi.fn(),
}));
vi.mock("~/modules/booking/sources/booking-sources.server", () => ({
  getSliceSourceSummaries: getSliceSourceSummariesMock,
}));

import {
  action,
  loader,
} from "~/routes/_layout+/bookings.$bookingId.overview.checkout-assets";
import {
  getDetailedPartialCheckoutData,
  getPartiallyCheckedInAssetIds,
} from "~/modules/booking/service.server";

// @vitest-environment node

const CALLER = "user-1";

/** POSTs a check-out as a caller with `roles` against a booking shaped by the rest. */
async function postCheckout({
  roles,
  workspace = {},
  status = "RESERVED",
  creatorId = "someone-else",
  custodianUserId = "someone-else",
}: {
  roles: OrganizationRoles[];
  workspace?: Partial<WorkspaceAccessSettings>;
  status?: string;
  creatorId?: string;
  custodianUserId?: string | null;
}) {
  requirePermissionMock.mockResolvedValue(
    permissionContext({ roles, workspace })
  );
  getBookingMock.mockResolvedValue({
    id: "booking-1",
    status,
    creatorId,
    custodianUserId,
    from: new Date("2026-01-01T09:00:00Z"),
    to: new Date("2099-01-02T09:00:00Z"),
  });
  checkoutAssetsMock.mockResolvedValue(new Response(null, { status: 204 }));

  return (await action({
    request: new Request(
      "https://app.shelf.nu/bookings/booking-1/overview/checkout-assets",
      { method: "POST", body: new URLSearchParams({ "assetIds[0]": "a-1" }) }
    ),
    params: { bookingId: "booking-1" },
    context: { getSession: () => ({ userId: CALLER }) },
  } as never)) as Response;
}

describe("checkout-assets action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("records the page's batch as scanned on the web, leaving ticked rows to the form", async () => {
    // The page is the scanner: everything on it was scanned unless the drawer
    // named the slice in `selectedBookingAssetIds[]`, which the sink reads off
    // the form.
    await postCheckout({ roles: [OrganizationRoles.ADMIN] });

    expect(checkoutAssetsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: { surface: "web", method: "scanned" },
      })
    );
  });

  it("refuses SELF_SERVICE on a booking they do not hold with a 403 and no check-out", async () => {
    const response = await postCheckout({
      roles: [OrganizationRoles.SELF_SERVICE],
    });

    expect(response.status).toBe(403);
    expect(checkoutAssetsMock).not.toHaveBeenCalled();
  });

  it("refuses SELF_SERVICE who created the booking but is not its custodian", async () => {
    const response = await postCheckout({
      roles: [OrganizationRoles.SELF_SERVICE],
      creatorId: CALLER,
    });

    expect(response.status).toBe(403);
    expect(checkoutAssetsMock).not.toHaveBeenCalled();
  });

  it("lets SELF_SERVICE check out a RESERVED booking they hold", async () => {
    await postCheckout({
      roles: [OrganizationRoles.SELF_SERVICE],
      custodianUserId: CALLER,
      status: "RESERVED",
    });

    expect(checkoutAssetsMock).toHaveBeenCalledTimes(1);
  });

  it("refuses SELF_SERVICE on someone else's live booking even with the see-toggle on", async () => {
    const response = await postCheckout({
      roles: [OrganizationRoles.SELF_SERVICE],
      workspace: { selfServiceCanSeeBookings: true },
      status: "ONGOING",
    });

    expect(response.status).toBe(403);
    expect(checkoutAssetsMock).not.toHaveBeenCalled();
  });

  it("lets ADMIN check out someone else's live booking", async () => {
    await postCheckout({
      roles: [OrganizationRoles.ADMIN],
      status: "ONGOING",
    });

    expect(checkoutAssetsMock).toHaveBeenCalledTimes(1);
  });
});

describe("checkout-assets loader: kits another booking holds", () => {
  const FROM = new Date("2026-01-01T09:00:00Z");
  const TO = new Date("2099-01-02T09:00:00Z");

  /** Loads the page for a booking in `status` holding one kit slice. */
  async function load(status: string, from = FROM) {
    requirePermissionMock.mockResolvedValue(
      permissionContext({ roles: [OrganizationRoles.ADMIN] })
    );
    getBookingMock.mockResolvedValue({
      id: "booking-1",
      name: "Shoot",
      status,
      creatorId: CALLER,
      custodianUserId: CALLER,
      from,
      to: TO,
      bookingAssets: [],
    });
    vi.mocked(getDetailedPartialCheckoutData).mockResolvedValue({
      checkedOutAssetIds: [],
    } as never);
    vi.mocked(getPartiallyCheckedInAssetIds).mockResolvedValue([]);
    findKitsBookedElsewhereMock.mockResolvedValue([
      { id: "kit-1", name: "Kit 1", assetIds: ["asset-1"] },
    ]);

    return (await loader({
      request: new Request(
        "https://app.shelf.nu/bookings/booking-1/overview/checkout-assets"
      ),
      params: { bookingId: "booking-1" },
      context: { getSession: () => ({ userId: CALLER }) },
    } as never)) as { kitsBookedElsewhere: unknown };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hands the drawer the held kits and their assets, judged over the booking's window", async () => {
    const result = await load("RESERVED");

    expect(findKitsBookedElsewhereMock).toHaveBeenCalledWith({
      slices: [],
      bookingId: "booking-1",
      // The start has passed, so the check-out leaves at it.
      departure: FROM,
      plannedFrom: FROM,
      to: TO,
      // A reserved booking has taken nothing yet, so a reservation conflicts.
      inFlight: false,
      organizationId: expect.any(String),
    });
    expect(result.kitsBookedElsewhere).toEqual([
      { id: "kit-1", assetIds: ["asset-1"] },
    ]);
  });

  it("lets an in-flight booking outrank reservations, as the submit does", async () => {
    await load("ONGOING");

    expect(findKitsBookedElsewhereMock).toHaveBeenCalledWith(
      expect.objectContaining({ inFlight: true })
    );
  });

  describe("before a start that is still ahead", () => {
    const NOW = new Date("2098-12-30T09:00:00Z");
    const START = new Date("2099-01-01T09:00:00Z");

    beforeEach(() => {
      // why: the check-out leaves at the current instant, so the clock is fixed
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("judges a reserved booking's kits from now", async () => {
      await load("RESERVED", START);

      expect(findKitsBookedElsewhereMock).toHaveBeenCalledWith(
        expect.objectContaining({
          departure: NOW,
          plannedFrom: START,
          inFlight: false,
        })
      );
    });

    it("judges a booking already out from now, with its planned start, so the stretch before it is read too", async () => {
      await load("ONGOING", START);

      expect(findKitsBookedElsewhereMock).toHaveBeenCalledWith(
        expect.objectContaining({
          departure: NOW,
          plannedFrom: START,
          inFlight: true,
        })
      );
    });
  });
});

describe("checkout-assets loader: pools short at their sources", () => {
  /** A standalone slice of a quantity-tracked pool in `mode`. */
  function poolSlice(id: string, assetId: string, mode: string) {
    return {
      id,
      assetId,
      assetKitId: null,
      sourceKitId: null,
      quantity: 5,
      sourceAllocation: mode,
      asset: {
        id: assetId,
        title: assetId,
        type: "QUANTITY_TRACKED",
        consumptionType: "TWO_WAY",
        unitOfMeasure: null,
        assetKits: [],
        mainImage: null,
        thumbnailImage: null,
        assetModel: null,
      },
    };
  }

  /** Loads the page for a RESERVED booking holding `slices`. */
  async function load(slices: ReturnType<typeof poolSlice>[]) {
    requirePermissionMock.mockResolvedValue(
      permissionContext({ roles: [OrganizationRoles.ADMIN] })
    );
    getBookingMock.mockResolvedValue({
      id: "booking-1",
      name: "Shoot",
      status: "RESERVED",
      creatorId: CALLER,
      custodianUserId: CALLER,
      from: new Date("2026-01-01T09:00:00Z"),
      to: new Date("2099-01-02T09:00:00Z"),
      bookingAssets: slices,
    });
    vi.mocked(getDetailedPartialCheckoutData).mockResolvedValue({
      checkedOutAssetIds: [],
    } as never);
    vi.mocked(getPartiallyCheckedInAssetIds).mockResolvedValue([]);
    findKitsBookedElsewhereMock.mockResolvedValue([]);

    return (await loader({
      request: new Request(
        "https://app.shelf.nu/bookings/booking-1/overview/checkout-assets"
      ),
      params: { bookingId: "booking-1" },
      context: { getSession: () => ({ userId: CALLER }) },
    } as never)) as { shortSourceAssetIds: string[] };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hands the drawer every pool whose slice is short", async () => {
    getSliceSourceSummariesMock.mockResolvedValue(
      new Map([
        ["ba-1", { parts: [], short: true, mode: "AUTO" }],
        ["ba-2", { parts: [], short: false, mode: "MANUAL" }],
      ])
    );

    const result = await load([
      poolSlice("ba-1", "cables", "AUTO"),
      poolSlice("ba-2", "tape", "MANUAL"),
    ]);

    expect(getSliceSourceSummariesMock).toHaveBeenCalledWith({
      organizationId: expect.any(String),
      bookingId: "booking-1",
    });
    expect(result.shortSourceAssetIds).toEqual(["cables"]);
  });

  it("does not block a short pool that still has pending units at a healthy source", async () => {
    getSliceSourceSummariesMock.mockResolvedValue(
      new Map([
        [
          "ba-1",
          {
            parts: [
              { kind: "LOCATION", planned: 7, out: 0, short: false },
              { kind: "UNASSIGNED", planned: 3, out: 0, short: true },
            ],
            short: true,
            mode: "AUTO",
          },
        ],
      ])
    );

    const result = await load([poolSlice("ba-1", "cables", "AUTO")]);

    expect(result.shortSourceAssetIds).toEqual([]);
  });

  it("reads no summaries for a booking of LEGACY slices", async () => {
    const result = await load([poolSlice("ba-1", "cables", "LEGACY")]);

    expect(getSliceSourceSummariesMock).not.toHaveBeenCalled();
    expect(result.shortSourceAssetIds).toEqual([]);
  });
});
