import { describe, expect, it } from "vitest";
import { getPoolUnitsAtLocation, getUnitsAtLocation } from "./utils";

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
