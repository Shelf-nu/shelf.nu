/**
 * Pins that a scanned kit answers for its own slices of a pool, never for the
 * pool's loose slice on the same booking.
 *
 * @see {@link file://./partial-checkin-kit-members.ts}
 */

import type { BookingExpectedAsset } from "~/atoms/qr-scanner";
import {
  isKitMemberCheckedIn,
  kitCoversMemberForCheckin,
} from "./partial-checkin-kit-members";

/** A quantity-tracked slice of the pool `pool-1`. */
function poolSlice(
  bookingAssetId: string,
  kitId: string | null,
  remaining: number
): BookingExpectedAsset {
  return {
    kind: "QUANTITY_TRACKED",
    id: "pool-1",
    bookingAssetId,
    title: "ZZ Cables",
    kitId,
    kitName: kitId ? "ZZ Test Kit" : null,
    booked: 3,
    logged: 3 - remaining,
    remaining,
    breakdown: { returned: 3 - remaining, consumed: 0, lost: 0, damaged: 0 },
    consumptionType: "TWO_WAY",
  };
}

/** Kit A's slice is back; the loose slice still has 3 out. */
const kitBackLooseOut = [
  poolSlice("ba-kit", "kit-a", 0),
  poolSlice("ba-loose", null, 3),
];

describe("isKitMemberCheckedIn", () => {
  it("reads a pool as checked in for the kit once the kit's slice is back, whatever its loose slice does", () => {
    expect(
      isKitMemberCheckedIn({
        assetId: "pool-1",
        kitId: "kit-a",
        checkedInAssetIds: new Set(),
        expectedAssets: kitBackLooseOut,
      })
    ).toBe(true);
  });

  it("reads a pool as not checked in while the kit's slice has units to reconcile", () => {
    expect(
      isKitMemberCheckedIn({
        assetId: "pool-1",
        kitId: "kit-a",
        checkedInAssetIds: new Set(["pool-1"]),
        expectedAssets: [poolSlice("ba-kit", "kit-a", 2)],
      })
    ).toBe(false);
  });

  it("answers an individual member from the booking's checked-in list", () => {
    const args = { assetId: "cam-1", kitId: "kit-a", expectedAssets: [] };
    expect(
      isKitMemberCheckedIn({ ...args, checkedInAssetIds: new Set(["cam-1"]) })
    ).toBe(true);
    expect(
      isKitMemberCheckedIn({ ...args, checkedInAssetIds: new Set() })
    ).toBe(false);
  });
});

describe("kitCoversMemberForCheckin", () => {
  it("leaves a pool out of the batch when none of the kit's slices of it is in play", () => {
    expect(
      kitCoversMemberForCheckin({
        assetId: "pool-1",
        kitId: "kit-a",
        expectedAssets: kitBackLooseOut,
        activatedBookingAssetIds: new Set(),
      })
    ).toBe(false);
  });

  it("does not count the loose slice in play as the kit's", () => {
    expect(
      kitCoversMemberForCheckin({
        assetId: "pool-1",
        kitId: "kit-a",
        expectedAssets: kitBackLooseOut,
        activatedBookingAssetIds: new Set(["ba-loose"]),
      })
    ).toBe(false);
  });

  it("puts a pool in the batch when the kit's own slice is in play", () => {
    expect(
      kitCoversMemberForCheckin({
        assetId: "pool-1",
        kitId: "kit-a",
        expectedAssets: [
          poolSlice("ba-kit", "kit-a", 2),
          poolSlice("ba-loose", null, 3),
        ],
        activatedBookingAssetIds: new Set(["ba-kit"]),
      })
    ).toBe(true);
  });

  it("puts an individual member in the batch", () => {
    expect(
      kitCoversMemberForCheckin({
        assetId: "cam-1",
        kitId: "kit-a",
        expectedAssets: kitBackLooseOut,
        activatedBookingAssetIds: new Set(),
      })
    ).toBe(true);
  });
});
