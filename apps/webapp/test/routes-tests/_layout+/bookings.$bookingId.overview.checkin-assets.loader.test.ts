/**
 * Web partial check-in page loader: what it tells the scan drawer about each
 * quantity-tracked slice still to check in.
 *
 * Pins that a slice which came back in full and went out again reads as still
 * to check in, with nothing logged on its current trip. Its earlier trip's
 * returns must not count, or the drawer files the slice under "Already checked
 * in" and offers no way to bring its units back.
 *
 * Also pins `unitsOut`, each slice's units still off the shelf on its current
 * trip, on both the expected slices and the per-slice map. The drawer resolves
 * a bare scan and seeds its return quantity from it, so a slice whose units
 * never left is never offered for a return the server would refuse.
 *
 * @see {@link file://./../../../app/routes/_layout+/bookings.$bookingId.overview.checkin-assets.tsx}
 */

import { OrganizationRoles } from "@prisma/client";
import { permissionContext } from "@helpers/role-access";

// why: the permission gate is not under test; the caller is an admin
const { requirePermissionMock } = vi.hoisted(() => ({
  requirePermissionMock: vi.fn(),
}));
vi.mock("~/utils/roles.server", () => ({
  requirePermission: requirePermissionMock,
}));

// why: the booking lookup and the partial check-in records each reach a
// database; the per-slice counting they feed is the real code under test
const { getBookingMock } = vi.hoisted(() => ({ getBookingMock: vi.fn() }));
vi.mock("~/modules/booking/service.server", async () => ({
  ...(await vi.importActual<object>("~/modules/booking/service.server")),
  getBooking: getBookingMock,
  getDetailedPartialCheckinData: vi.fn(async () => ({
    checkedInAssetIds: [],
    partialCheckinDetails: {},
  })),
}));

// why: the loader reads the slice count, the disposition logs and the
// check-out and check-in sessions directly through Prisma
const {
  consumptionLogFindMany,
  partialCheckoutFindMany,
  partialCheckinFindMany,
} = vi.hoisted(() => ({
  consumptionLogFindMany: vi.fn(),
  partialCheckoutFindMany: vi.fn(),
  partialCheckinFindMany: vi.fn(),
}));
vi.mock("~/database/db.server", () => ({
  db: {
    bookingAsset: { count: vi.fn(async () => 1) },
    consumptionLog: { findMany: consumptionLogFindMany },
    partialBookingCheckout: { findMany: partialCheckoutFindMany },
    partialBookingCheckin: { findMany: partialCheckinFindMany },
  },
}));

import { loader } from "~/routes/_layout+/bookings.$bookingId.overview.checkin-assets";

// @vitest-environment node

/** A 3-unit standalone slice of a pool on an ongoing booking. */
function bookingWithSlice(markers: { checkedOutQuantity: number }) {
  return {
    id: "booking-1",
    name: "ZZ Test Booking",
    status: "ONGOING",
    creatorId: "user-1",
    custodianUserId: "user-1",
    bookingAssets: [
      {
        id: "ba-boards",
        assetId: "boards",
        quantity: 3,
        assetKitId: null,
        checkedOutAt: new Date("2026-11-01T09:00:00Z"),
        checkedOutQuantity: markers.checkedOutQuantity,
        asset: {
          id: "boards",
          title: "ZZ Boards",
          type: "QUANTITY_TRACKED",
          consumptionType: "TWO_WAY",
          mainImage: null,
          thumbnailImage: null,
          assetModel: null,
          assetKits: [],
        },
      },
    ],
  };
}

/** The pool asset both slices of {@link bookingWithKitSliceOut} belong to. */
const pencilsAsset = {
  id: "pencils",
  title: "ZZ Pencils",
  type: "QUANTITY_TRACKED",
  consumptionType: "TWO_WAY",
  mainImage: null,
  thumbnailImage: null,
  assetModel: null,
  assetKits: [
    { id: "ak-1", kit: { id: "kit-a", name: "ZZ Kit", image: null } },
  ],
};

/**
 * A pool booked twice on an ongoing booking: a 4-unit standalone slice that
 * was never checked out, and a 3-unit kit slice that is out in full.
 */
function bookingWithKitSliceOut() {
  return {
    id: "booking-1",
    name: "ZZ Test Booking",
    status: "ONGOING",
    creatorId: "user-1",
    custodianUserId: "user-1",
    bookingAssets: [
      {
        id: "ba-own",
        assetId: "pencils",
        quantity: 4,
        assetKitId: null,
        checkedOutAt: null,
        checkedOutQuantity: null,
        asset: pencilsAsset,
      },
      {
        id: "ba-kit",
        assetId: "pencils",
        quantity: 3,
        assetKitId: "ak-1",
        checkedOutAt: new Date("2026-11-01T09:00:00Z"),
        checkedOutQuantity: 3,
        asset: pencilsAsset,
      },
    ],
  };
}

/** The loader payload fields these cases read. */
type DrawerPayload = {
  expectedAssets: Array<{
    bookingAssetId: string;
    logged?: number;
    remaining?: number;
    unitsOut?: number;
  }>;
  qtyRemainingByBookingAssetId: Record<
    string,
    { remaining: number; unitsOut: number }
  >;
};

/** Runs the loader against the given booking with no sessions recorded. */
async function runLoader(
  booking: ReturnType<typeof bookingWithSlice | typeof bookingWithKitSliceOut>
): Promise<DrawerPayload> {
  requirePermissionMock.mockResolvedValue(
    permissionContext({ roles: [OrganizationRoles.ADMIN] })
  );
  getBookingMock.mockResolvedValue(booking);
  partialCheckoutFindMany.mockResolvedValue([]);
  partialCheckinFindMany.mockResolvedValue([]);

  return (await loader({
    request: new Request(
      "https://app.shelf.nu/bookings/booking-1/overview/checkin-assets"
    ),
    params: { bookingId: "booking-1" },
    context: { getSession: () => ({ userId: "user-1" }) },
  } as never)) as unknown as DrawerPayload;
}

/** Runs the loader and returns the drawer's entry for the slice. */
async function slicePassedToDrawer(sent: number, returned: number) {
  consumptionLogFindMany.mockResolvedValue(
    returned > 0
      ? [
          {
            assetId: "boards",
            bookingAssetId: "ba-boards",
            category: "RETURN",
            quantity: returned,
          },
        ]
      : []
  );
  const response = await runLoader(
    bookingWithSlice({ checkedOutQuantity: sent })
  );

  return response.expectedAssets.find(
    (asset) => asset.bookingAssetId === "ba-boards"
  );
}

describe("checkin-assets loader", () => {
  it("offers a slice that went out again after coming back in full for check-in", async () => {
    // Out 3, back 3, out 3 again.
    expect(await slicePassedToDrawer(6, 3)).toMatchObject({
      logged: 0,
      remaining: 3,
      unitsOut: 3,
    });
  });

  it("counts the units back on a slice's only trip", async () => {
    expect(await slicePassedToDrawer(3, 2)).toMatchObject({
      logged: 2,
      remaining: 1,
      unitsOut: 1,
    });
  });

  it("reports no units out on a slice that never left, beside a kit slice that is out", async () => {
    consumptionLogFindMany.mockResolvedValue([]);
    const payload = await runLoader(bookingWithKitSliceOut());

    const bySlice = new Map(
      payload.expectedAssets.map((asset) => [asset.bookingAssetId, asset])
    );
    // Both slices still have units to reconcile, but only the kit's are out.
    expect(bySlice.get("ba-own")).toMatchObject({ remaining: 4, unitsOut: 0 });
    expect(bySlice.get("ba-kit")).toMatchObject({ remaining: 3, unitsOut: 3 });
    expect(payload.qtyRemainingByBookingAssetId).toMatchObject({
      "ba-own": { remaining: 4, unitsOut: 0 },
      "ba-kit": { remaining: 3, unitsOut: 3 },
    });
  });
});
