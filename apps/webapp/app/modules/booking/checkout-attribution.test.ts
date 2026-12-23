import { describe, expect, it } from "vitest";

import {
  attributeSessionCheckoutToSlices,
  checkoutSessionsToLogsByAsset,
  computeAssetIdsStillOut,
  computeDepartedUnitsBySlice,
  computeDispatchedUnitsByAsset,
  computeDispatchedUnitsTotalByAsset,
  computeSlicesRemainingToCheckOut,
  computeUnitsStillOutByAsset,
  computeUnitsStillOutBySlice,
  pendingUnitsOfSourceRows,
  sliceIdsNeedingPendingUnits,
} from "./checkout-attribution";

/**
 * Unit tests for the positional-array checkout-session parser.
 *
 * These lock the positional `bookingAssetIds` contract (spec section D/F):
 * `assetIds[i]` / `quantities[i]` / `bookingAssetIds[i]` describe the same
 * slice; `""` and legacy short/empty arrays mean "greedy" (`bookingAssetId:
 * null`); non-QT assets are excluded.
 */
describe("checkoutSessionsToLogsByAsset", () => {
  it("attributes a tagged slice exactly to its bookingAssetId", () => {
    const result = checkoutSessionsToLogsByAsset(
      [
        {
          assetIds: ["asset-qt"],
          quantities: [7],
          bookingAssetIds: ["ba-standalone"],
        },
      ],
      () => true
    );

    expect(result.get("asset-qt")).toEqual([
      { bookingAssetId: "ba-standalone", quantity: 7 },
    ]);
  });

  it("treats the empty-string sentinel as null (greedy)", () => {
    const result = checkoutSessionsToLogsByAsset(
      [
        {
          assetIds: ["asset-qt"],
          quantities: [4],
          bookingAssetIds: [""],
        },
      ],
      () => true
    );

    expect(result.get("asset-qt")).toEqual([
      { bookingAssetId: null, quantity: 4 },
    ]);
  });

  it("treats a short/empty bookingAssetIds array as null per index (legacy rows)", () => {
    const result = checkoutSessionsToLogsByAsset(
      [
        {
          assetIds: ["asset-a", "asset-b"],
          quantities: [2, 3],
          // Legacy row: column absent → shorter than assetIds.
          bookingAssetIds: [],
        },
      ],
      () => true
    );

    expect(result.get("asset-a")).toEqual([
      { bookingAssetId: null, quantity: 2 },
    ]);
    expect(result.get("asset-b")).toEqual([
      { bookingAssetId: null, quantity: 3 },
    ]);
  });

  it("skips non-QT assets", () => {
    const qtAssetIds = new Set(["asset-qt"]);
    const result = checkoutSessionsToLogsByAsset(
      [
        {
          assetIds: ["asset-individual", "asset-qt"],
          quantities: [1, 5],
          bookingAssetIds: ["", "ba-kit"],
        },
      ],
      (assetId) => qtAssetIds.has(assetId)
    );

    expect(result.has("asset-individual")).toBe(false);
    expect(result.get("asset-qt")).toEqual([
      { bookingAssetId: "ba-kit", quantity: 5 },
    ]);
  });

  it("counts one unit per slice when quantities is misaligned with assetIds", () => {
    const result = checkoutSessionsToLogsByAsset(
      [
        {
          assetIds: ["asset-a", "asset-b"],
          // Legacy INDIVIDUAL-only session: quantities not aligned 1:1.
          quantities: [],
          bookingAssetIds: ["", ""],
        },
      ],
      () => true
    );

    expect(result.get("asset-a")).toEqual([
      { bookingAssetId: null, quantity: 1 },
    ]);
    expect(result.get("asset-b")).toEqual([
      { bookingAssetId: null, quantity: 1 },
    ]);
  });

  it("accumulates logs for the same asset across multiple sessions", () => {
    const result = checkoutSessionsToLogsByAsset(
      [
        {
          assetIds: ["asset-qt"],
          quantities: [10],
          bookingAssetIds: ["ba-standalone"],
        },
        {
          assetIds: ["asset-qt"],
          quantities: [6],
          bookingAssetIds: [""],
        },
      ],
      () => true
    );

    expect(result.get("asset-qt")).toEqual([
      { bookingAssetId: "ba-standalone", quantity: 10 },
      { bookingAssetId: null, quantity: 6 },
    ]);
  });
});

/**
 * A QUANTITY_TRACKED asset can hold several slices on one booking — a
 * standalone one plus one per kit — so a session's units have to be placed on
 * the right one. The `checkedOutAt` marker makes the same choice from the same
 * comparator and the same capacity; these lock the capacity half, because a
 * slice counted past what it booked, or marked as departed with a count of
 * zero, is a departure nothing downstream can size.
 */
describe("attributeSessionCheckoutToSlices", () => {
  /** Standalone 5 units, kit-driven 5 units, same asset, same booking. */
  const TWO_SLICES = [
    { id: "s1", assetId: "x", quantity: 5, assetKitId: null },
    { id: "s2", assetId: "x", quantity: 5, assetKitId: "ak" },
  ];

  it("fills the standalone slice before the kit-driven one", () => {
    const out = attributeSessionCheckoutToSlices({
      sliceRows: TWO_SLICES,
      committedRemainingBySlice: new Map([
        ["s1", 5],
        ["s2", 5],
      ]),
      claims: [{ assetId: "x", bookingAssetId: null, quantity: 5 }],
    });
    expect(out.get("s1")).toBe(5);
    expect(out.get("s2")).toBeUndefined();
  });

  it("credits the next slice once an earlier one has nothing left to give", () => {
    // The state after a first session took all 5 of the standalone slice.
    const out = attributeSessionCheckoutToSlices({
      sliceRows: TWO_SLICES,
      committedRemainingBySlice: new Map([
        ["s1", 0],
        ["s2", 5],
      ]),
      claims: [{ assetId: "x", bookingAssetId: null, quantity: 5 }],
    });
    // Capping by booked quantity instead of remaining puts all 5 back on s1,
    // which is both double its booked total and not the slice the marker
    // stamped.
    expect(out.get("s1")).toBeUndefined();
    expect(out.get("s2")).toBe(5);
  });

  it("splits one claim across slices when the first cannot absorb it", () => {
    const out = attributeSessionCheckoutToSlices({
      sliceRows: TWO_SLICES,
      committedRemainingBySlice: new Map([
        ["s1", 2],
        ["s2", 5],
      ]),
      claims: [{ assetId: "x", bookingAssetId: null, quantity: 3 }],
    });
    expect(out.get("s1")).toBe(2);
    expect(out.get("s2")).toBe(1);
  });

  it("does not spend the same capacity twice when a session mixes tagged and untagged claims", () => {
    const out = attributeSessionCheckoutToSlices({
      sliceRows: TWO_SLICES,
      committedRemainingBySlice: new Map([
        ["s1", 5],
        ["s2", 5],
      ]),
      claims: [
        { assetId: "x", bookingAssetId: "s1", quantity: 4 },
        { assetId: "x", bookingAssetId: null, quantity: 3 },
      ],
    });
    // s1 has 1 of its 5 left after the tagged claim, so the untagged 3 puts 1
    // there and the rest on s2. Ignoring the tagged claim would report 7 units
    // on a slice that booked 5.
    expect(out.get("s1")).toBe(5);
    expect(out.get("s2")).toBe(2);
  });

  it("keeps one asset's untagged claim out of another asset's slices", () => {
    const out = attributeSessionCheckoutToSlices({
      sliceRows: [
        { id: "a1", assetId: "a", quantity: 2, assetKitId: null },
        { id: "b1", assetId: "b", quantity: 9, assetKitId: null },
      ],
      committedRemainingBySlice: new Map([
        ["a1", 2],
        ["b1", 9],
      ]),
      claims: [{ assetId: "a", bookingAssetId: null, quantity: 5 }],
    });
    expect(out.get("a1")).toBe(2);
    expect(out.get("b1")).toBeUndefined();
  });

  it("falls back to booked quantity for a slice the remaining map does not carry", () => {
    // The map covers QUANTITY_TRACKED slices only; an INDIVIDUAL slice is
    // absent, and a zero default would refuse to count it at all.
    const out = attributeSessionCheckoutToSlices({
      sliceRows: [{ id: "i1", assetId: "i", quantity: 1, assetKitId: null }],
      committedRemainingBySlice: new Map(),
      claims: [{ assetId: "i", bookingAssetId: null, quantity: 1 }],
    });
    expect(out.get("i1")).toBe(1);
  });
});

describe("computeUnitsStillOutBySlice", () => {
  const slice = {
    id: "s1",
    quantity: 10,
    assetKitId: null,
    checkedOutAt: null,
    checkedOutQuantity: 10,
  };

  it("never reports more out than the slice booked", () => {
    const out = computeUnitsStillOutBySlice({
      slices: [{ ...slice, checkedOutQuantity: 30 }],
      checkoutClaims: [],
      dispositions: [],
    });

    expect(out.get("s1")).toBe(10);
  });

  it("never goes below zero when more is logged back than went out", () => {
    const out = computeUnitsStillOutBySlice({
      slices: [slice],
      checkoutClaims: [],
      dispositions: [{ bookingAssetId: "s1", quantity: 12 }],
    });

    expect(out.get("s1")).toBe(0);
  });

  it("reads nothing out for a slice with no departure on record", () => {
    const out = computeUnitsStillOutBySlice({
      slices: [{ ...slice, checkedOutQuantity: 0 }],
      checkoutClaims: [],
      dispositions: [],
    });

    expect(out.get("s1")).toBe(0);
  });
});

describe("computeUnitsStillOutByAsset", () => {
  const OUT_AT = new Date("2026-12-01T09:00:00Z");
  /** 2 standalone units out; 22 booked through a kit, none sent. */
  const slices = [
    {
      id: "s-standalone",
      assetId: "pencils",
      quantity: 2,
      assetKitId: null,
      checkedOutAt: OUT_AT,
      checkedOutQuantity: 2,
    },
    {
      id: "s-kit",
      assetId: "pencils",
      quantity: 22,
      assetKitId: "ak-1",
      checkedOutAt: null,
      checkedOutQuantity: 0,
    },
  ];

  it("counts only the units that went out, not a slice never sent", () => {
    const out = computeUnitsStillOutByAsset({
      slices,
      checkoutSessions: [],
      dispositionLogs: [],
    });

    expect(out.get("pencils")).toBe(2);
  });

  it("subtracts every unit already accounted for on the asset", () => {
    const out = computeUnitsStillOutByAsset({
      slices: [
        { ...slices[0], quantity: 10, checkedOutQuantity: 10 },
        slices[1],
      ],
      checkoutSessions: [],
      dispositionLogs: [
        { assetId: "pencils", quantity: 3 },
        { assetId: "pencils", quantity: 1 },
      ],
    });

    expect(out.get("pencils")).toBe(6);
  });

  it("leaves out an asset whose units are all back", () => {
    const out = computeUnitsStillOutByAsset({
      slices,
      checkoutSessions: [],
      dispositionLogs: [{ assetId: "pencils", quantity: 2 }],
    });

    expect(out.has("pencils")).toBe(false);
  });
});

describe("computeAssetIdsStillOut", () => {
  const OUT_AT = new Date("2026-12-01T09:00:00Z");
  const BACK_AT = new Date("2026-12-02T09:00:00Z");
  const qt = (assetId: string) => ({
    assetId,
    checkedOutAt: OUT_AT,
    checkedInAt: null,
    asset: { type: "QUANTITY_TRACKED" },
  });
  const individual = (assetId: string, checkedInAt: Date | null) => ({
    assetId,
    checkedOutAt: OUT_AT,
    checkedInAt,
    asset: { type: "INDIVIDUAL" },
  });

  it("lists a pool asset once however many of its slices are on the booking", () => {
    const out = computeAssetIdsStillOut({
      slices: [qt("pencils"), qt("pencils")],
      checkinSessions: [],
      checkoutSessions: [],
      unitsOutByAssetId: new Map([["pencils", 2]]),
    });

    expect(out).toEqual(["pencils"]);
  });

  it("leaves out a pool asset with no units out", () => {
    const out = computeAssetIdsStillOut({
      slices: [qt("pencils")],
      checkinSessions: [],
      checkoutSessions: [],
      unitsOutByAssetId: new Map(),
    });

    expect(out).toEqual([]);
  });

  it("lists an individual asset until its slice is back", () => {
    const out = computeAssetIdsStillOut({
      slices: [individual("camera", null), individual("tripod", BACK_AT)],
      checkinSessions: [],
      checkoutSessions: [],
      unitsOutByAssetId: new Map(),
    });

    expect(out).toEqual(["camera"]);
  });
});

/**
 * A converted slice sent out by the all-at-once checkout (marker set, no
 * session claim) and then raised while the booking is out: its new units are
 * pending on its source rows, never departed.
 */
describe("a converted slice raised after an all-at-once check-out", () => {
  const OUT_AT = new Date("2026-12-01T09:00:00Z");
  /** Booked 5, all 5 sent with the button, then raised to 8. */
  const standalone = {
    id: "s-pool",
    assetId: "pencils",
    quantity: 8,
    assetKitId: null,
    checkedOutAt: OUT_AT,
    checkedInAt: null,
    checkedOutQuantity: 5,
    sourceAllocation: "AUTO" as const,
  };
  /** The same shape on a kit slice raised through the kit's quantity. */
  const kit = {
    ...standalone,
    id: "s-kit",
    assetKitId: "ak-1",
    sourceAllocation: "KIT" as const,
  };

  it.each([
    ["standalone", standalone],
    ["kit", kit],
  ])("leaves the pending units of a %s slice to check out", (_, slice) => {
    const remaining = computeSlicesRemainingToCheckOut({
      slices: [slice],
      checkoutClaims: [],
      isActiveBooking: true,
      pendingUnitsBySlice: new Map([[slice.id, 3]]),
    });

    expect(remaining.get(slice.id)).toBe(3);
  });

  it("keeps a LEGACY slice sent all at once at nothing left to send", () => {
    const remaining = computeSlicesRemainingToCheckOut({
      slices: [{ ...standalone, sourceAllocation: "LEGACY" as const }],
      checkoutClaims: [],
      isActiveBooking: true,
    });

    expect(remaining.get("s-pool")).toBe(0);
  });

  it.each([
    ["standalone", standalone],
    ["kit", kit],
  ])("counts only the units that left a %s slice as out", (_, slice) => {
    expect(
      computeDepartedUnitsBySlice({ slices: [slice], checkoutClaims: [] }).get(
        slice.id
      )
    ).toBe(5);
    expect(
      computeUnitsStillOutBySlice({
        slices: [slice],
        checkoutClaims: [],
        dispositions: [],
      }).get(slice.id)
    ).toBe(5);
  });

  it("keeps a LEGACY slice sent all at once fully out", () => {
    const legacy = { ...standalone, sourceAllocation: "LEGACY" as const };
    expect(
      computeDepartedUnitsBySlice({ slices: [legacy], checkoutClaims: [] }).get(
        "s-pool"
      )
    ).toBe(8);
  });

  it("does not hold the booking open for pending units once 5 are back", () => {
    const stillOut = computeUnitsStillOutByAsset({
      slices: [standalone],
      checkoutSessions: [],
      dispositionLogs: [{ assetId: "pencils", quantity: 5 }],
    });

    expect(stillOut.has("pencils")).toBe(false);
    expect(
      computeDispatchedUnitsTotalByAsset({
        slices: [standalone],
        checkoutSessions: [],
      }).get("pencils")
    ).toBe(5);
  });
});

describe("remaining on a converted slice out by its markers", () => {
  const OUT_AT = new Date("2026-12-01T09:00:00Z");
  /** Out 5 with the button, raised to 8, then 3 sent by "check out remaining". */
  const slice = {
    id: "s-pool",
    quantity: 8,
    assetKitId: null,
    checkedOutAt: OUT_AT,
    checkedInAt: null,
    sourceAllocation: "MANUAL" as const,
  };

  it("reads its source rows, not its claims, once a later scan sent the rest", () => {
    const remaining = computeSlicesRemainingToCheckOut({
      slices: [slice],
      checkoutClaims: [{ bookingAssetId: "s-pool", quantity: 3 }],
      isActiveBooking: true,
      pendingUnitsBySlice: new Map([["s-pool", 0]]),
    });

    expect(remaining.get("s-pool")).toBe(0);
  });

  it("names the slices whose source rows must be read", () => {
    expect(
      sliceIdsNeedingPendingUnits(
        [
          slice,
          { ...slice, id: "s-legacy", sourceAllocation: "LEGACY" as const },
          { ...slice, id: "s-back", checkedInAt: new Date("2026-12-02") },
        ],
        true
      )
    ).toEqual(["s-pool"]);
    expect(sliceIdsNeedingPendingUnits([slice], false)).toEqual([]);
  });

  it("sums the pending units of a slice's source rows", () => {
    expect(
      pendingUnitsOfSourceRows([
        { quantity: 5, outQuantity: 5, releasedQuantity: 0 },
        { quantity: 3, outQuantity: 0, releasedQuantity: 0 },
        { quantity: 2, outQuantity: 0, releasedQuantity: 2 },
      ])
    ).toBe(3);
  });
});

/**
 * A converted slice's counter is the exact record of what left it. An untagged
 * claim is spread over the slices by their CURRENT booked quantity, so once a
 * slice grows while out, that spread no longer matches where the units went.
 */
describe("a converted slice that grew after an untagged check-out", () => {
  const OUT_AT = new Date("2026-12-01T09:00:00Z");
  /** Booked 5 when 5 went out untagged, then raised to 8 while out. */
  const standalone = {
    id: "s-pool",
    assetId: "pencils",
    quantity: 8,
    assetKitId: null,
    checkedOutAt: OUT_AT,
    checkedInAt: null,
    checkedOutQuantity: 5,
    sourceAllocation: "AUTO" as const,
  };
  /** The kit's 3 units, sent in the same untagged claim. */
  const kit = {
    ...standalone,
    id: "s-kit",
    assetKitId: "ak-1",
    quantity: 3,
    checkedOutQuantity: 3,
    sourceAllocation: "KIT" as const,
  };
  /** One session claiming all 8 units with no slice named. */
  const untaggedEight = {
    assetIds: ["pencils"],
    quantities: [8],
    bookingAssetIds: [""],
  };

  it("counts each slice's departures from its counter, not the claim spread", () => {
    const departed = computeDepartedUnitsBySlice({
      slices: [standalone, kit],
      checkoutClaims: [{ bookingAssetId: null, quantity: 8 }],
    });

    expect(departed.get("s-pool")).toBe(5);
    expect(departed.get("s-kit")).toBe(3);
  });

  it("reads 8 units out across the asset, not 11", () => {
    const stillOut = computeUnitsStillOutBySlice({
      slices: [standalone, kit],
      checkoutClaims: [{ bookingAssetId: null, quantity: 8 }],
      dispositions: [],
    });

    expect(stillOut.get("s-pool")).toBe(5);
    expect(stillOut.get("s-kit")).toBe(3);
    expect(
      computeUnitsStillOutByAsset({
        slices: [standalone, kit],
        checkoutSessions: [untaggedEight],
        dispositionLogs: [],
      }).get("pencils")
    ).toBe(8);
  });

  it("keeps a LEGACY group on the claim reading", () => {
    const departed = computeDepartedUnitsBySlice({
      slices: [
        { ...standalone, sourceAllocation: "LEGACY" as const },
        { ...kit, sourceAllocation: "LEGACY" as const },
      ],
      checkoutClaims: [{ bookingAssetId: null, quantity: 8 }],
    });

    expect(departed.get("s-pool")).toBe(8);
    expect(departed.get("s-kit")).toBe(3);
  });
});

describe("dispatched units of a converted slice scanned out after it grew", () => {
  const OUT_AT = new Date("2026-12-01T09:00:00Z");
  /**
   * 5 sent with the button (no session), raised to 8, then the 3 pending
   * units scanned out in a 3-unit session: the counter reads 8.
   */
  const slice = {
    id: "s-pool",
    assetId: "pencils",
    quantity: 8,
    assetKitId: null,
    checkedOutAt: OUT_AT,
    checkedOutQuantity: 8,
    sourceAllocation: "MANUAL" as const,
  };
  const scanThree = {
    assetIds: ["pencils"],
    quantities: [3],
    bookingAssetIds: ["s-pool"],
  };

  it("reads every unit that left, not only the scanned session", () => {
    expect(
      computeDispatchedUnitsByAsset({
        slices: [slice],
        checkoutSessions: [scanThree],
      }).get("pencils")
    ).toBe(8);
    expect(
      computeDispatchedUnitsTotalByAsset({
        slices: [slice],
        checkoutSessions: [scanThree],
      }).get("pencils")
    ).toBe(8);
  });

  it("keeps a LEGACY slice on its session units", () => {
    expect(
      computeDispatchedUnitsByAsset({
        slices: [{ ...slice, sourceAllocation: "LEGACY" as const }],
        checkoutSessions: [scanThree],
      }).get("pencils")
    ).toBe(3);
  });
});
