/**
 * Unit test for `computeBookingSliceUnitCounts`, the per-slice checked-out and
 * dispositioned unit counts for quantity-tracked assets booked across several
 * `BookingAsset` slices. The web booking overview shows and sorts its rows by
 * these counts, and the mobile booking detail orders its assets by them.
 *
 * Pins that an entry naming a slice lands on that slice, that an untagged
 * entry spreads across the slices' capacity (standalone first, shared across
 * the return categories), and that only the assets passed in receive counts.
 *
 * @see {@link file://./booking-slice-unit-counts.server.ts} module under test
 */
import { describe, expect, it } from "vitest";
import {
  computeBookingSliceUnitCounts,
  type QtyBookingAssetRow,
} from "./booking-slice-unit-counts.server";

// @vitest-environment node

/** Markers of a slice that has not gone out. */
const NOT_OUT = { checkedOutAt: null, checkedOutQuantity: 0 };

/**
 * A quantity-tracked asset with a 3-unit standalone slice and a 2-unit kit
 * slice, neither out yet.
 */
const batteries = new Map<string, QtyBookingAssetRow[]>([
  [
    "batteries",
    [
      { id: "ba-kit", quantity: 2, assetKitId: "ak-power", ...NOT_OUT },
      { id: "ba-standalone", quantity: 3, assetKitId: null, ...NOT_OUT },
    ],
  ],
]);

const OUT_AT = new Date("2026-11-01T09:00:00Z");

describe("computeBookingSliceUnitCounts", () => {
  it("credits a check-out entry to the slice it names and spreads an untagged one standalone first", () => {
    const { checkedOutByBookingAsset } = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset: batteries,
      dispositionLogs: [],
      checkoutSessions: [
        {
          assetIds: ["batteries"],
          quantities: [1],
          bookingAssetIds: ["ba-kit"],
        },
        { assetIds: ["batteries"], quantities: [4], bookingAssetIds: [""] },
      ],
    });

    // The untagged 4 fill the standalone slice's 3, then 1 more of the kit's.
    expect(Object.fromEntries(checkedOutByBookingAsset)).toEqual({
      "ba-kit": 2,
      "ba-standalone": 3,
    });
  });

  it("counts a slice sent out with the Check out button, which writes no session", () => {
    // The button stamps every slice and leaves the counter at its booked
    // units; an older row may carry the marker with no counter at all.
    const { checkedOutByBookingAsset } = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset: new Map<string, QtyBookingAssetRow[]>([
        [
          "batteries",
          [
            {
              id: "ba-kit",
              quantity: 2,
              assetKitId: "ak-power",
              checkedOutAt: OUT_AT,
              checkedOutQuantity: 2,
            },
            {
              id: "ba-standalone",
              quantity: 3,
              assetKitId: null,
              checkedOutAt: OUT_AT,
              checkedOutQuantity: 0,
            },
          ],
        ],
      ]),
      dispositionLogs: [],
      checkoutSessions: [],
    });

    expect(Object.fromEntries(checkedOutByBookingAsset)).toEqual({
      "ba-kit": 2,
      "ba-standalone": 3,
    });
  });

  it("keeps a still-out slice counted after a sibling slice is checked in", () => {
    // All out with the button, then the kit's 2 came back: the standalone 3
    // are still out, whatever the asset's global status now says.
    const { checkedOutByBookingAsset, dispositionedByBookingAsset } =
      computeBookingSliceUnitCounts({
        bookingAssetRowsByAsset: new Map<string, QtyBookingAssetRow[]>([
          [
            "batteries",
            [
              {
                id: "ba-kit",
                quantity: 2,
                assetKitId: "ak-power",
                checkedOutAt: OUT_AT,
                checkedOutQuantity: 2,
              },
              {
                id: "ba-standalone",
                quantity: 3,
                assetKitId: null,
                checkedOutAt: OUT_AT,
                checkedOutQuantity: 3,
              },
            ],
          ],
        ]),
        dispositionLogs: [
          {
            assetId: "batteries",
            bookingAssetId: "ba-kit",
            category: "RETURN",
            quantity: 2,
          },
        ],
        checkoutSessions: [],
      });

    expect(checkedOutByBookingAsset.get("ba-standalone")).toBe(3);
    expect(dispositionedByBookingAsset.get("ba-standalone")).toBe(0);
    expect(checkedOutByBookingAsset.get("ba-kit")).toBe(2);
    expect(dispositionedByBookingAsset.get("ba-kit")).toBe(2);
  });

  it("never counts more units out than a slice booked, though its counter adds up every trip", () => {
    // Booked 3: all 3 went out, 2 came back, 2 went out again.
    const { checkedOutByBookingAsset } = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset: new Map<string, QtyBookingAssetRow[]>([
        [
          "batteries",
          [
            {
              id: "ba-standalone",
              quantity: 3,
              assetKitId: null,
              checkedOutAt: OUT_AT,
              checkedOutQuantity: 5,
            },
          ],
        ],
      ]),
      dispositionLogs: [],
      checkoutSessions: [],
    });

    expect(checkedOutByBookingAsset.get("ba-standalone")).toBe(3);
  });

  describe("a slice that goes out more than once", () => {
    /**
     * Counts for one 2-unit standalone slice whose counter says `sent` units
     * have left over all its trips, with these returns logged against it.
     */
    const countsFor = (
      sent: number,
      logs: Array<{ category: string; quantity: number }>
    ) =>
      computeBookingSliceUnitCounts({
        bookingAssetRowsByAsset: new Map<string, QtyBookingAssetRow[]>([
          [
            "batteries",
            [
              {
                id: "ba-standalone",
                quantity: 2,
                assetKitId: null,
                checkedOutAt: OUT_AT,
                checkedOutQuantity: sent,
              },
            ],
          ],
        ]),
        dispositionLogs: logs.map((log) => ({
          assetId: "batteries",
          bookingAssetId: "ba-standalone",
          ...log,
        })),
        checkoutSessions: [],
      });

    it("counts no more units back than it booked once every trip is back", () => {
      // Out 2, back 2, out 2, back 2.
      const counts = countsFor(4, [
        { category: "RETURN", quantity: 2 },
        { category: "RETURN", quantity: 2 },
      ]);

      expect(counts.dispositionedByBookingAsset.get("ba-standalone")).toBe(2);
      expect(counts.breakdownByBookingAsset.get("ba-standalone")).toEqual({
        returned: 2,
        consumed: 0,
        lost: 0,
        damaged: 0,
      });
    });

    it("reads nothing back while it is out again after an earlier trip came back", () => {
      // Out 2, back 2, out 2: both units are out right now.
      const counts = countsFor(4, [{ category: "RETURN", quantity: 2 }]);

      expect(counts.checkedOutByBookingAsset.get("ba-standalone")).toBe(2);
      expect(counts.dispositionedByBookingAsset.get("ba-standalone")).toBe(0);
      expect(counts.breakdownByBookingAsset.get("ba-standalone")).toEqual({
        returned: 0,
        consumed: 0,
        lost: 0,
        damaged: 0,
      });
    });

    it("keeps the latest trip's losses when it drops the earlier trips' returns", () => {
      // Out 2, back 2, out 2, then 1 back and 1 lost.
      const counts = countsFor(4, [
        { category: "RETURN", quantity: 2 },
        { category: "RETURN", quantity: 1 },
        { category: "LOSS", quantity: 1 },
      ]);

      expect(counts.dispositionedByBookingAsset.get("ba-standalone")).toBe(2);
      expect(counts.breakdownByBookingAsset.get("ba-standalone")).toEqual({
        returned: 1,
        consumed: 0,
        lost: 1,
        damaged: 0,
      });
    });

    it("reads a unit still out on a partly returned slice that sent its returns out again", () => {
      // Booked 2: out 2, 1 back, that 1 out again (counter 3), 1 back.
      const counts = countsFor(3, [
        { category: "RETURN", quantity: 1 },
        { category: "RETURN", quantity: 1 },
      ]);

      expect(counts.checkedOutByBookingAsset.get("ba-standalone")).toBe(2);
      expect(counts.dispositionedByBookingAsset.get("ba-standalone")).toBe(1);
    });

    it("counts an untagged return from an earlier trip before dropping that trip", () => {
      // Out 2, back 2 with no slice named, out 2, back 2 on the slice.
      const counts = computeBookingSliceUnitCounts({
        bookingAssetRowsByAsset: new Map<string, QtyBookingAssetRow[]>([
          [
            "batteries",
            [
              {
                id: "ba-standalone",
                quantity: 2,
                assetKitId: null,
                checkedOutAt: OUT_AT,
                checkedOutQuantity: 4,
              },
            ],
          ],
        ]),
        dispositionLogs: [
          {
            assetId: "batteries",
            bookingAssetId: null,
            category: "RETURN",
            quantity: 2,
          },
          {
            assetId: "batteries",
            bookingAssetId: "ba-standalone",
            category: "RETURN",
            quantity: 2,
          },
        ],
        checkoutSessions: [],
      });

      expect(counts.dispositionedByBookingAsset.get("ba-standalone")).toBe(2);
    });

    it("leaves a kit slice its own untagged returns while a loose slice of the asset is out again", () => {
      // Loose slice (booked 3): out 3, back 3, out 3. Kit slice (booked 2):
      // out 2, back 2. Every return was logged with no slice named.
      const counts = computeBookingSliceUnitCounts({
        bookingAssetRowsByAsset: new Map<string, QtyBookingAssetRow[]>([
          [
            "batteries",
            [
              {
                id: "ba-standalone",
                quantity: 3,
                assetKitId: null,
                checkedOutAt: OUT_AT,
                checkedOutQuantity: 6,
              },
              {
                id: "ba-kit",
                quantity: 2,
                assetKitId: "asset-kit-1",
                checkedOutAt: OUT_AT,
                checkedOutQuantity: 2,
              },
            ],
          ],
        ]),
        dispositionLogs: [
          {
            assetId: "batteries",
            bookingAssetId: null,
            category: "RETURN",
            quantity: 5,
          },
        ],
        checkoutSessions: [],
      });

      expect(counts.dispositionedByBookingAsset.get("ba-standalone")).toBe(0);
      expect(counts.dispositionedByBookingAsset.get("ba-kit")).toBe(2);
    });

    it("keeps an earlier trip's untagged return off a sibling slice that never left", () => {
      // Loose slice (booked 2): out 2, back 2 with no slice named, out 2, back
      // 2 on the slice. Kit slice (booked 2): never left.
      const counts = computeBookingSliceUnitCounts({
        bookingAssetRowsByAsset: new Map<string, QtyBookingAssetRow[]>([
          [
            "batteries",
            [
              {
                id: "ba-standalone",
                quantity: 2,
                assetKitId: null,
                checkedOutAt: OUT_AT,
                checkedOutQuantity: 4,
              },
              {
                id: "ba-kit",
                quantity: 2,
                assetKitId: "asset-kit-1",
                checkedOutAt: null,
                checkedOutQuantity: 0,
              },
            ],
          ],
        ]),
        dispositionLogs: [
          {
            assetId: "batteries",
            bookingAssetId: null,
            category: "RETURN",
            quantity: 2,
          },
          {
            assetId: "batteries",
            bookingAssetId: "ba-standalone",
            category: "RETURN",
            quantity: 2,
          },
        ],
        checkoutSessions: [],
      });

      expect(counts.dispositionedByBookingAsset.get("ba-standalone")).toBe(2);
      expect(counts.dispositionedByBookingAsset.get("ba-kit")).toBe(0);
    });

    it("takes an earlier trip's loss off once its returns are used up", () => {
      // Out 2, 1 back and 1 lost, out 2 again, 1 lost: 1 unit is still out.
      const counts = countsFor(4, [
        { category: "RETURN", quantity: 1 },
        { category: "LOSS", quantity: 1 },
        { category: "LOSS", quantity: 1 },
      ]);

      expect(counts.dispositionedByBookingAsset.get("ba-standalone")).toBe(1);
      expect(counts.breakdownByBookingAsset.get("ba-standalone")).toEqual({
        returned: 0,
        consumed: 0,
        lost: 1,
        damaged: 0,
      });
    });
  });

  it("takes whichever of the sessions and the markers says more units left", () => {
    const counts = (sessionUnits: number, counter: number) =>
      computeBookingSliceUnitCounts({
        bookingAssetRowsByAsset: new Map<string, QtyBookingAssetRow[]>([
          [
            "batteries",
            [
              {
                id: "ba-standalone",
                quantity: 3,
                assetKitId: null,
                checkedOutAt: OUT_AT,
                checkedOutQuantity: counter,
              },
            ],
          ],
        ]),
        dispositionLogs: [],
        checkoutSessions: [
          {
            assetIds: ["batteries"],
            quantities: [sessionUnits],
            bookingAssetIds: ["ba-standalone"],
          },
        ],
      }).checkedOutByBookingAsset.get("ba-standalone");

    expect(counts(3, 1)).toBe(3);
    expect(counts(1, 3)).toBe(3);
  });

  it("spreads untagged dispositions across one shared capacity per slice", () => {
    const { dispositionedByBookingAsset, breakdownByBookingAsset } =
      computeBookingSliceUnitCounts({
        bookingAssetRowsByAsset: batteries,
        dispositionLogs: [
          {
            assetId: "batteries",
            bookingAssetId: null,
            category: "RETURN",
            quantity: 2,
          },
          {
            assetId: "batteries",
            bookingAssetId: null,
            category: "LOSS",
            quantity: 2,
          },
        ],
        checkoutSessions: [],
      });

    // The standalone slice takes 2 returned + 1 lost, filling its 3; the lost
    // unit left over lands on the kit slice rather than overfilling.
    expect(Object.fromEntries(dispositionedByBookingAsset)).toEqual({
      "ba-kit": 1,
      "ba-standalone": 3,
    });
    expect(breakdownByBookingAsset.get("ba-standalone")).toEqual({
      returned: 2,
      consumed: 0,
      lost: 1,
      damaged: 0,
    });
    expect(breakdownByBookingAsset.get("ba-kit")).toEqual({
      returned: 0,
      consumed: 0,
      lost: 1,
      damaged: 0,
    });
  });

  it("counts only the assets it is given, with a zero entry for every slice nothing names", () => {
    const counts = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset: batteries,
      dispositionLogs: [
        // Not a disposition: a check-out log names no returned unit.
        {
          assetId: "batteries",
          bookingAssetId: "ba-standalone",
          category: "CHECKOUT",
          quantity: 3,
        },
        {
          assetId: "tripod",
          bookingAssetId: "ba-tripod",
          category: "RETURN",
          quantity: 1,
        },
      ],
      checkoutSessions: [
        { assetIds: ["tripod"], quantities: [1], bookingAssetIds: [""] },
      ],
    });

    expect(Object.fromEntries(counts.checkedOutByBookingAsset)).toEqual({
      "ba-kit": 0,
      "ba-standalone": 0,
    });
    expect(Object.fromEntries(counts.dispositionedByBookingAsset)).toEqual({
      "ba-kit": 0,
      "ba-standalone": 0,
    });
    expect(counts.breakdownByBookingAsset.has("ba-tripod")).toBe(false);
  });
});

/**
 * A converted slice counts its departures from its counter alone: an untagged
 * claim spread by the slices' current booked quantity misplaces units once a
 * slice grows while out.
 */
describe("computeBookingSliceUnitCounts on a converted slice that grew while out", () => {
  /**
   * 8 units went out in one untagged claim, 5 off the standalone slice and 3
   * off the kit's; the standalone slice was then raised to 8.
   */
  const pencils = (sourceAllocation: "AUTO" | "LEGACY") =>
    new Map<string, QtyBookingAssetRow[]>([
      [
        "pencils",
        [
          {
            id: "ba-standalone",
            quantity: 8,
            assetKitId: null,
            checkedOutAt: OUT_AT,
            checkedOutQuantity: 5,
            sourceAllocation,
          },
          {
            id: "ba-kit",
            quantity: 3,
            assetKitId: "ak-desk",
            checkedOutAt: OUT_AT,
            checkedOutQuantity: 3,
            sourceAllocation: sourceAllocation === "AUTO" ? "KIT" : "LEGACY",
          },
        ],
      ],
    ]);
  const untaggedEight = {
    assetIds: ["pencils"],
    quantities: [8],
    bookingAssetIds: [""],
  };

  it("reads 5 out on the standalone slice and 3 on the kit's, 8 in all", () => {
    const { checkedOutByBookingAsset } = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset: pencils("AUTO"),
      dispositionLogs: [],
      checkoutSessions: [untaggedEight],
    });

    expect(Object.fromEntries(checkedOutByBookingAsset)).toEqual({
      "ba-standalone": 5,
      "ba-kit": 3,
    });
  });

  it("keeps a LEGACY group on the claim reading", () => {
    const { checkedOutByBookingAsset } = computeBookingSliceUnitCounts({
      bookingAssetRowsByAsset: pencils("LEGACY"),
      dispositionLogs: [],
      checkoutSessions: [untaggedEight],
    });

    expect(checkedOutByBookingAsset.get("ba-standalone")).toBe(8);
  });
});
