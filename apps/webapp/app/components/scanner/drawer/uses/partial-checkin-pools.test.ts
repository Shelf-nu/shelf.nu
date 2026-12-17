/**
 * Pins that every question the check-in drawer asks about a pool is answered
 * by a slice: a scan lands on a slice with units out, a kit answers for its
 * own slices only, and a pool's id enters the batch only through a slice in
 * play.
 *
 * @see {@link file://./partial-checkin-pools.ts}
 */

import type { BookingExpectedAsset } from "~/atoms/qr-scanner";
import {
  hasUnitsOut,
  isInCheckinBatch,
  isKitMemberCheckedIn,
  isKitMemberOnBooking,
  poolIdsWithNothingOut,
  resolveScannedPoolSlice,
} from "./partial-checkin-pools";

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
const kitBackLooseOutUnits = { "ba-kit": { out: 0 }, "ba-loose": { out: 3 } };

/** The loose slice has 3 to reconcile but none out; the kit's has 2 out. */
const looseNeverSentKitOut = [
  poolSlice("ba-loose", null, 3),
  poolSlice("ba-kit", "kit-a", 2),
];
const looseNeverSentKitOutUnits = {
  "ba-loose": { out: 0 },
  "ba-kit": { out: 2 },
};

describe("resolveScannedPoolSlice", () => {
  it("lands a pool scan on the slice with units out, skipping one whose units never left", () => {
    expect(
      resolveScannedPoolSlice({
        assetId: "pool-1",
        expectedAssets: looseNeverSentKitOut,
        outByBookingAssetId: looseNeverSentKitOutUnits,
      })
    ).toBe("ba-kit");
  });

  it("prefers the loose slice when both have units out", () => {
    expect(
      resolveScannedPoolSlice({
        assetId: "pool-1",
        expectedAssets: [
          poolSlice("ba-kit", "kit-a", 2),
          poolSlice("ba-loose", null, 3),
        ],
        outByBookingAssetId: { "ba-kit": { out: 2 }, "ba-loose": { out: 3 } },
      })
    ).toBe("ba-loose");
  });

  it("falls back to a slice still to reconcile when none has units out", () => {
    expect(
      resolveScannedPoolSlice({
        assetId: "pool-1",
        expectedAssets: [poolSlice("ba-loose", null, 3)],
        outByBookingAssetId: { "ba-loose": { out: 0 } },
      })
    ).toBe("ba-loose");
  });

  it("returns nothing for an individual asset", () => {
    expect(
      resolveScannedPoolSlice({
        assetId: "cam-1",
        expectedAssets: kitBackLooseOut,
        outByBookingAssetId: kitBackLooseOutUnits,
      })
    ).toBeUndefined();
  });
});

describe("isKitMemberCheckedIn", () => {
  it("reads a pool as checked in for the kit once the kit's slice is back, whatever its loose slice does", () => {
    expect(
      isKitMemberCheckedIn({
        assetId: "pool-1",
        kitId: "kit-a",
        checkedInAssetIds: new Set(),
        expectedAssets: kitBackLooseOut,
        outByBookingAssetId: kitBackLooseOutUnits,
      })
    ).toBe(true);
  });

  it("reads a pool as not checked in while the kit's slice has units out", () => {
    expect(
      isKitMemberCheckedIn({
        assetId: "pool-1",
        kitId: "kit-a",
        checkedInAssetIds: new Set(["pool-1"]),
        expectedAssets: [poolSlice("ba-kit", "kit-a", 2)],
        outByBookingAssetId: { "ba-kit": { out: 2 } },
      })
    ).toBe(false);
  });

  it("reads a pool as checked in when the kit's slice has units to reconcile but none out", () => {
    expect(
      isKitMemberCheckedIn({
        assetId: "pool-1",
        kitId: "kit-a",
        checkedInAssetIds: new Set(),
        expectedAssets: [poolSlice("ba-kit", "kit-a", 2)],
        outByBookingAssetId: { "ba-kit": { out: 0 } },
      })
    ).toBe(true);
  });

  it("answers an individual member from the booking's checked-in list", () => {
    const args = {
      assetId: "cam-1",
      kitId: "kit-a",
      expectedAssets: [],
      outByBookingAssetId: {},
    };
    expect(
      isKitMemberCheckedIn({ ...args, checkedInAssetIds: new Set(["cam-1"]) })
    ).toBe(true);
    expect(
      isKitMemberCheckedIn({ ...args, checkedInAssetIds: new Set() })
    ).toBe(false);
  });
});

describe("isInCheckinBatch", () => {
  it("leaves a loose pool scan out of the batch when none of its slices is in play", () => {
    expect(
      isInCheckinBatch({
        assetId: "pool-1",
        expectedAssets: looseNeverSentKitOut,
        activatedBookingAssetIds: new Set(),
      })
    ).toBe(false);
  });

  it("puts a loose pool scan in the batch through any slice in play", () => {
    expect(
      isInCheckinBatch({
        assetId: "pool-1",
        expectedAssets: looseNeverSentKitOut,
        activatedBookingAssetIds: new Set(["ba-kit"]),
      })
    ).toBe(true);
  });

  it("leaves a kit's pool out when only the loose slice is in play", () => {
    expect(
      isInCheckinBatch({
        assetId: "pool-1",
        kitId: "kit-a",
        expectedAssets: kitBackLooseOut,
        activatedBookingAssetIds: new Set(["ba-loose"]),
      })
    ).toBe(false);
  });

  it("puts a kit's pool in the batch when the kit's own slice is in play", () => {
    expect(
      isInCheckinBatch({
        assetId: "pool-1",
        kitId: "kit-a",
        expectedAssets: looseNeverSentKitOut,
        activatedBookingAssetIds: new Set(["ba-kit"]),
      })
    ).toBe(true);
  });

  it("puts an individual asset in the batch, loose or in a kit", () => {
    const args = {
      assetId: "cam-1",
      expectedAssets: kitBackLooseOut,
      activatedBookingAssetIds: new Set<string>(),
    };
    expect(isInCheckinBatch(args)).toBe(true);
    expect(isInCheckinBatch({ ...args, kitId: "kit-a" })).toBe(true);
  });
});

describe("hasUnitsOut", () => {
  it("is true only for a slice with units out", () => {
    expect(
      hasUnitsOut({ bookingAssetId: "ba-kit" }, { "ba-kit": { out: 2 } })
    ).toBe(true);
    expect(
      hasUnitsOut({ bookingAssetId: "ba-kit" }, { "ba-kit": { out: 0 } })
    ).toBe(false);
    expect(hasUnitsOut({ bookingAssetId: "ba-kit" }, {})).toBe(false);
  });
});

describe("poolIdsWithNothingOut", () => {
  const base = {
    bookingAssetIds: new Set(["pool-1", "cam-1"]),
    checkedInAssetIds: new Set<string>(),
    neverCheckedOutAssetIds: new Set<string>(),
  };

  it("names a scanned pool with nothing out", () => {
    expect(
      poolIdsWithNothingOut({
        ...base,
        scannedAssetIds: ["pool-1", "pool-1", "cam-1"],
        outByAssetId: { "pool-1": { out: 0 } },
      })
    ).toEqual(["pool-1"]);
  });

  it("leaves out a pool with units out, and rows other blockers report", () => {
    const scannedAssetIds = ["pool-1"];
    expect(
      poolIdsWithNothingOut({
        ...base,
        scannedAssetIds,
        outByAssetId: { "pool-1": { out: 2 } },
      })
    ).toEqual([]);
    const nothingOut = { "pool-1": { out: 0 } };
    expect(
      poolIdsWithNothingOut({
        ...base,
        scannedAssetIds,
        outByAssetId: nothingOut,
        checkedInAssetIds: new Set(["pool-1"]),
      })
    ).toEqual([]);
    expect(
      poolIdsWithNothingOut({
        ...base,
        scannedAssetIds,
        outByAssetId: nothingOut,
        neverCheckedOutAssetIds: new Set(["pool-1"]),
      })
    ).toEqual([]);
    expect(
      poolIdsWithNothingOut({
        ...base,
        scannedAssetIds,
        outByAssetId: nothingOut,
        bookingAssetIds: new Set(),
      })
    ).toEqual([]);
  });
});

describe("isKitMemberOnBooking", () => {
  const bookingAssetIds = new Set(["pool-1", "cam-1"]);

  it("reaches a pool only through the kit's own slice", () => {
    const args = { assetId: "pool-1", bookingAssetIds };
    expect(
      isKitMemberOnBooking({
        ...args,
        kitId: "kit-a",
        expectedAssets: kitBackLooseOut,
      })
    ).toBe(true);
    expect(
      isKitMemberOnBooking({
        ...args,
        kitId: "kit-b",
        expectedAssets: kitBackLooseOut,
      })
    ).toBe(false);
  });

  it("reaches an individual member when its asset is on the booking", () => {
    const args = { kitId: "kit-b", bookingAssetIds, expectedAssets: [] };
    expect(isKitMemberOnBooking({ ...args, assetId: "cam-1" })).toBe(true);
    expect(isKitMemberOnBooking({ ...args, assetId: "cam-2" })).toBe(false);
  });
});
