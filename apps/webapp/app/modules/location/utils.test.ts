import { describe, expect, it } from "vitest";
import {
  getPlacementBreakdownAtLocation,
  getPoolUnitsAtLocation,
  getUnitsAtLocation,
} from "./utils";

describe("getUnitsAtLocation", () => {
  it("returns the units of a single placement", () => {
    expect(getUnitsAtLocation({ stock: 143, placedQuantities: [99] })).toBe(99);
  });

  it("adds a manual row and a kit slice that fit within the stock", () => {
    expect(getUnitsAtLocation({ stock: 100, placedQuantities: [60, 30] })).toBe(
      90
    );
  });

  it("never holds more units than the stock", () => {
    // 100 placed by hand plus a 50-unit kit slice at the same location are
    // the same physical units.
    expect(
      getUnitsAtLocation({ stock: 100, placedQuantities: [100, 50] })
    ).toBe(100);
  });

  it("counts an INDIVIDUAL asset (no stock) as one unit", () => {
    expect(getUnitsAtLocation({ stock: null, placedQuantities: [1] })).toBe(1);
  });

  it("returns 0 when nothing is placed", () => {
    expect(getUnitsAtLocation({ stock: 10, placedQuantities: [] })).toBe(0);
  });
});

describe("getPoolUnitsAtLocation", () => {
  it("never shows more than the pool when hand-placed and kit rows overlap", () => {
    // 14 placed by hand at the studio, and a 5-unit kit slice there too.
    expect(
      getPoolUnitsAtLocation({
        quantity: 14,
        assetLocations: [
          { locationId: "loc-studio", quantity: 14 },
          { locationId: "loc-studio", quantity: 5 },
        ],
        locationId: "loc-studio",
      })
    ).toBe(14);
  });

  it("adds the rows at the location while they fit in the pool", () => {
    expect(
      getPoolUnitsAtLocation({
        quantity: 14,
        assetLocations: [
          { locationId: "loc-studio", quantity: 6 },
          { locationId: "loc-studio", quantity: 5 },
        ],
        locationId: "loc-studio",
      })
    ).toBe(11);
  });

  it("leaves out rows at other locations", () => {
    expect(
      getPoolUnitsAtLocation({
        quantity: 14,
        assetLocations: [
          { locationId: "loc-studio", quantity: 4 },
          { locationId: "loc-store", quantity: 10 },
        ],
        locationId: "loc-studio",
      })
    ).toBe(4);
  });

  it("shows the placed units as they are when the pool has no quantity", () => {
    expect(
      getPoolUnitsAtLocation({
        quantity: null,
        assetLocations: [{ locationId: "loc-studio", quantity: 20 }],
        locationId: "loc-studio",
      })
    ).toBe(20);
  });
});

describe("getPlacementBreakdownAtLocation", () => {
  const KIT_B1 = { kit: { id: "kit-b1", name: "b1" } };
  const KIT_B2 = { kit: { id: "kit-b2", name: "b2" } };

  it("lists the hand-placed units next to each kit's units", () => {
    // A pool of 10, all placed by hand, with 3 in each of two kits there.
    expect(
      getPlacementBreakdownAtLocation({
        quantity: 10,
        assetLocations: [
          { locationId: "loc-studio", quantity: 10, assetKit: null },
          { locationId: "loc-studio", quantity: 3, assetKit: KIT_B1 },
          { locationId: "loc-studio", quantity: 3, assetKit: KIT_B2 },
        ],
        locationId: "loc-studio",
      })
    ).toEqual({
      total: 10,
      placedByHand: 10,
      kits: [
        { kit: KIT_B1.kit, quantity: 3 },
        { kit: KIT_B2.kit, quantity: 3 },
      ],
      exceedsPool: true,
    });
  });

  it("does not flag parts that fit in the pool", () => {
    expect(
      getPlacementBreakdownAtLocation({
        quantity: 10,
        assetLocations: [
          { locationId: "loc-studio", quantity: 6, assetKit: null },
          { locationId: "loc-studio", quantity: 3, assetKit: KIT_B1 },
        ],
        locationId: "loc-studio",
      })
    ).toMatchObject({ total: 9, placedByHand: 6, exceedsPool: false });
  });

  it("has no hand-placed units when the asset is here only through a kit", () => {
    expect(
      getPlacementBreakdownAtLocation({
        quantity: 10,
        assetLocations: [
          { locationId: "loc-studio", quantity: 3, assetKit: KIT_B1 },
          { locationId: "loc-store", quantity: 7, assetKit: null },
        ],
        locationId: "loc-studio",
      })
    ).toEqual({
      total: 3,
      placedByHand: 0,
      kits: [{ kit: KIT_B1.kit, quantity: 3 }],
      exceedsPool: false,
    });
  });

  it("adds up several rows of the same kit", () => {
    expect(
      getPlacementBreakdownAtLocation({
        quantity: 10,
        assetLocations: [
          { locationId: "loc-studio", quantity: 2, assetKit: KIT_B1 },
          { locationId: "loc-studio", quantity: 1, assetKit: KIT_B1 },
        ],
        locationId: "loc-studio",
      }).kits
    ).toEqual([{ kit: KIT_B1.kit, quantity: 3 }]);
  });
});
