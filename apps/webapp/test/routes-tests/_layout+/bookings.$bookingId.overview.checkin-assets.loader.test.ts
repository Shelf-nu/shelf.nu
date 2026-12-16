/**
 * Web partial check-in page loader: what it tells the scan drawer about each
 * quantity-tracked slice still to check in.
 *
 * Pins that a slice which came back in full and went out again reads as still
 * to check in, with nothing logged on its current trip. Its earlier trip's
 * returns must not count, or the drawer files the slice under "Already checked
 * in" and offers no way to bring its units back.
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

/** Runs the loader and returns the drawer's entry for the slice. */
async function slicePassedToDrawer(sent: number, returned: number) {
  requirePermissionMock.mockResolvedValue(
    permissionContext({ roles: [OrganizationRoles.ADMIN] })
  );
  getBookingMock.mockResolvedValue(
    bookingWithSlice({ checkedOutQuantity: sent })
  );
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
  partialCheckoutFindMany.mockResolvedValue([]);
  partialCheckinFindMany.mockResolvedValue([]);

  const response = (await loader({
    request: new Request(
      "https://app.shelf.nu/bookings/booking-1/overview/checkin-assets"
    ),
    params: { bookingId: "booking-1" },
    context: { getSession: () => ({ userId: "user-1" }) },
  } as never)) as unknown as {
    expectedAssets: Array<{
      bookingAssetId: string;
      logged?: number;
      remaining?: number;
    }>;
  };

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
    });
  });

  it("counts the units back on a slice's only trip", async () => {
    expect(await slicePassedToDrawer(3, 2)).toMatchObject({
      logged: 2,
      remaining: 1,
    });
  });
});
