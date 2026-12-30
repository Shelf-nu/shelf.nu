import { describe, expect, it } from "vitest";
import {
  editableQuantityByAsset,
  getPlacementBreakdownAtLocation,
  getUnitsAtLocation,
} from "./utils";

/** A row placed by hand. */
const manual = (locationId: string, quantity: number) => ({
  locationId,
  quantity,
  assetKitId: null,
});

/** A kit's row at the kit's location. */
const kit = (locationId: string, quantity: number, assetKitId = "ak-1") => ({
  locationId,
  quantity,
  assetKitId,
});

describe("getUnitsAtLocation", () => {
  it("returns the units of a single placement", () => {
    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: 143,
        placements: [manual("van", 99)],
        locationId: "van",
      })
    ).toBe(99);
  });

  it("adds a hand placement and a kit slice that fit within the stock", () => {
    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: 100,
        placements: [manual("van", 60), kit("van", 30)],
        locationId: "van",
      })
    ).toBe(90);
  });

  it("counts a kit's units once when hand placements elsewhere leave no room for them", () => {
    // Pool 10: Warehouse 8 and Van 2 by hand, a 2-unit kit at Van. All 10
    // units are placed by hand, so the kit's 2 are the 2 placed at Van.
    const placements = [
      manual("warehouse", 8),
      manual("van", 2),
      kit("van", 2),
    ];

    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: 10,
        placements,
        locationId: "van",
      })
    ).toBe(2);
    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: 10,
        placements,
        locationId: "warehouse",
      })
    ).toBe(8);
  });

  it("takes off only the units the hand placements and the kit share", () => {
    // Pool 10: Van 5 and Warehouse 4 by hand, a 2-unit kit at Van. 11 claims
    // on 10 units: one unit is shared, so Van holds 6.
    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: 10,
        placements: [manual("van", 5), manual("warehouse", 4), kit("van", 2)],
        locationId: "van",
      })
    ).toBe(6);
  });

  it("never holds more units than the stock", () => {
    // 100 placed by hand plus a 50-unit kit slice at the same location are
    // the same physical units.
    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: 100,
        placements: [manual("van", 100), kit("van", 50)],
        locationId: "van",
      })
    ).toBe(100);
  });

  it("stops at the stock when the hand placements alone pass it", () => {
    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: 10,
        placements: [manual("van", 12)],
        locationId: "van",
      })
    ).toBe(10);
  });

  it("counts an INDIVIDUAL asset (no stock) as one unit", () => {
    expect(
      getUnitsAtLocation({
        tracksQuantity: false,
        stock: null,
        placements: [manual("van", 1)],
        locationId: "van",
      })
    ).toBe(1);
  });

  it("counts an INDIVIDUAL asset as one unit whatever quantity its row carries", () => {
    expect(
      getUnitsAtLocation({
        tracksQuantity: false,
        stock: null,
        placements: [manual("van", 50)],
        locationId: "van",
      })
    ).toBe(1);
  });

  it("adds up the rows of a pool with no quantity recorded as they are", () => {
    // Nothing to measure shared units against, and not one unit either.
    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: null,
        placements: [manual("van", 20), kit("van", 5), manual("warehouse", 3)],
        locationId: "van",
      })
    ).toBe(25);
  });

  it("returns 0 when nothing is placed at the location", () => {
    expect(
      getUnitsAtLocation({
        tracksQuantity: true,
        stock: 10,
        placements: [manual("warehouse", 4)],
        locationId: "van",
      })
    ).toBe(0);
  });
});

describe("getPlacementBreakdownAtLocation", () => {
  const KIT_B1 = { kit: { id: "kit-b1", name: "b1" } };
  const KIT_B2 = { kit: { id: "kit-b2", name: "b2" } };

  it("lists the hand-placed units next to each kit's units", () => {
    // A pool of 10, all placed by hand, with 3 in each of two kits there.
    expect(
      getPlacementBreakdownAtLocation({
        unitsAtLocation: 10,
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
      countsSharedUnitsOnce: true,
    });
  });

  it("does not flag parts that add up to the total", () => {
    expect(
      getPlacementBreakdownAtLocation({
        unitsAtLocation: 9,
        assetLocations: [
          { locationId: "loc-studio", quantity: 6, assetKit: null },
          { locationId: "loc-studio", quantity: 3, assetKit: KIT_B1 },
        ],
        locationId: "loc-studio",
      })
    ).toMatchObject({
      total: 9,
      placedByHand: 6,
      countsSharedUnitsOnce: false,
    });
  });

  it("has no hand-placed units when the asset is here only through a kit", () => {
    expect(
      getPlacementBreakdownAtLocation({
        unitsAtLocation: 3,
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
      countsSharedUnitsOnce: false,
    });
  });

  it("adds up several rows of the same kit", () => {
    expect(
      getPlacementBreakdownAtLocation({
        unitsAtLocation: 3,
        assetLocations: [
          { locationId: "loc-studio", quantity: 2, assetKit: KIT_B1 },
          { locationId: "loc-studio", quantity: 1, assetKit: KIT_B1 },
        ],
        locationId: "loc-studio",
      }).kits
    ).toEqual([{ kit: KIT_B1.kit, quantity: 3 }]);
  });
});

describe("editableQuantityByAsset", () => {
  const byHand = (assetId: string, quantity: number) => ({
    assetId,
    quantity,
    assetKitId: null,
  });
  const byKit = (assetId: string, quantity: number) => ({
    assetId,
    quantity,
    assetKitId: "ak-1",
  });

  it("returns the quantity of the row placed by hand, whatever the row order", () => {
    expect(
      editableQuantityByAsset([byHand("cables", 5), byKit("cables", 3)])
    ).toEqual(new Map([["cables", 5]]));
    expect(
      editableQuantityByAsset([byKit("cables", 3), byHand("cables", 5)])
    ).toEqual(new Map([["cables", 5]]));
  });

  it("falls back to the kit-driven row of an asset no one placed by hand", () => {
    expect(editableQuantityByAsset([byKit("cables", 3)])).toEqual(
      new Map([["cables", 3]])
    );
  });
});
