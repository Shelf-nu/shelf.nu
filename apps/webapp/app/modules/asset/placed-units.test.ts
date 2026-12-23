/**
 * Unit tests for `unitsPlacedOnce`: units at some locations with the units a
 * manual placement and a kit both claim at one location counted once.
 *
 * @see {@link file://./placed-units.ts}
 */
import { describe, expect, it } from "vitest";
import type { PlacementRow } from "./placed-units";
import { unitsPlacedOnce } from "./placed-units";

/** A manual placement row. */
function manual(locationId: string, quantity: number): PlacementRow {
  return { locationId, assetKitId: null, quantity };
}

/** A kit-driven placement row at the kit's location. */
function kit(locationId: string, quantity: number): PlacementRow {
  return { locationId, assetKitId: `ak-${locationId}`, quantity };
}

describe("unitsPlacedOnce", () => {
  it("counts hand-placed units at a kit's location as the kit's units when the axes overlap", () => {
    // Pool 10: Warehouse 8 and Van 2 by hand, a 2-unit kit at Van.
    expect(
      unitsPlacedOnce({
        placements: [manual("warehouse", 8), manual("van", 2), kit("van", 2)],
        pool: 10,
        locationIds: new Set(["van"]),
      })
    ).toBe(2);
  });

  it("adds a kit's units no hand placement claims", () => {
    // Pool 10: Warehouse 6 by hand, a 2-unit kit at Van.
    expect(
      unitsPlacedOnce({
        placements: [manual("warehouse", 6), kit("van", 2)],
        pool: 10,
        locationIds: new Set(["van"]),
      })
    ).toBe(2);
  });

  it("counts a kit at its location when the hand placements claim its units elsewhere", () => {
    // Pool 10: Warehouse 10 by hand, a 2-unit kit at Van.
    expect(
      unitsPlacedOnce({
        placements: [manual("warehouse", 10), kit("van", 2)],
        pool: 10,
        locationIds: new Set(["van"]),
      })
    ).toBe(2);
  });

  it("takes off only the overlap when the kit is partly covered", () => {
    // Pool 10: Van 5 and Warehouse 4 by hand, a 2-unit kit at Van: 1 unit is
    // claimed twice.
    expect(
      unitsPlacedOnce({
        placements: [manual("van", 5), manual("warehouse", 4), kit("van", 2)],
        pool: 10,
        locationIds: new Set(["van"]),
      })
    ).toBe(6);
  });

  it("takes nothing off for a kit at a counted location with no hand placement there", () => {
    // Pool 10: Warehouse 8 and Van 2 by hand, a 2-unit kit at Depot. Counting
    // Warehouse and Depot: Warehouse's 8 and the kit's 2.
    expect(
      unitsPlacedOnce({
        placements: [manual("warehouse", 8), manual("van", 2), kit("depot", 2)],
        pool: 10,
        locationIds: new Set(["warehouse", "depot"]),
      })
    ).toBe(10);
  });

  it("sums what each counted location claims twice", () => {
    // Pool 10: Warehouse 5 and Van 5 by hand, a 3-unit kit at each.
    expect(
      unitsPlacedOnce({
        placements: [
          manual("warehouse", 5),
          manual("van", 5),
          kit("warehouse", 3),
          kit("van", 3),
        ],
        pool: 10,
        locationIds: new Set(["warehouse", "van"]),
      })
    ).toBe(10);
  });

  it("never exceeds the pool across every location", () => {
    expect(
      unitsPlacedOnce({
        placements: [manual("van", 10), kit("van", 2)],
        pool: 10,
      })
    ).toBe(10);
  });

  it("never exceeds the pool across every location when the kit sits apart", () => {
    // Pool 10: Warehouse 8 and Van 2 by hand, a 2-unit kit at Depot.
    expect(
      unitsPlacedOnce({
        placements: [manual("warehouse", 8), manual("van", 2), kit("depot", 2)],
        pool: 10,
      })
    ).toBe(10);
  });

  it("counts separate locations so they add up to the count of both together", () => {
    // Pool 10: A and B each hold 4 by hand and a 2-unit kit. 12 units are
    // claimed, 2 of them twice: A and B hold 10 between them, whether one
    // audit counts both or one audit counts each.
    const placements = [
      manual("a", 4),
      kit("a", 2),
      manual("b", 4),
      kit("b", 2),
    ];
    const count = (ids: string[]) =>
      unitsPlacedOnce({ placements, pool: 10, locationIds: new Set(ids) });

    expect(count(["a", "b"])).toBe(10);
    expect(count(["a"]) + count(["b"])).toBe(10);
  });

  it("expects at a location no more than the units a kit elsewhere leaves for it", () => {
    // Pool 10: B holds 5 by hand and a 3-unit kit; a 5-unit kit sits at C.
    // The kits hold 8 of the 10 units, 5 of them at C, so B can hold at most
    // 5: its kit's 3 and 2 loose units. A second kit at C lowers B's
    // expectation from 8 to 5 because those units are at C, not at B.
    const placements = [manual("b", 5), kit("b", 3), kit("c", 5)];
    const count = (ids: string[]) =>
      unitsPlacedOnce({ placements, pool: 10, locationIds: new Set(ids) });

    expect(count(["b"])).toBe(5);
    expect(count(["c"])).toBe(5);
    expect(count(["b", "c"])).toBe(10);
    // Before the kit at C was packed, B's 8 claims fitted the pool.
    expect(
      unitsPlacedOnce({
        placements: [manual("b", 5), kit("b", 3)],
        pool: 10,
        locationIds: new Set(["b"]),
      })
    ).toBe(8);
  });

  it("spends the overlap in location id order, whatever order the rows come in", () => {
    // Pool 6: A and B each hold 2 by hand and a 2-unit kit. 8 claims, 2
    // claimed twice, and either location could hold both. A (first by id)
    // takes them, so B counts all 4 of its units; rows arrive with B first.
    const placements = [
      manual("b", 2),
      kit("b", 2),
      manual("a", 2),
      kit("a", 2),
    ];
    const count = (id: string) =>
      unitsPlacedOnce({ placements, pool: 6, locationIds: new Set([id]) });

    expect(count("a")).toBe(2);
    expect(count("b")).toBe(4);
  });

  it("counts a kit with no hand placement at its location apart from hand placements that cover the pool", () => {
    // Pool 10: 10 by hand at A, a 2-unit kit at B. The separate counts do not
    // add up: A 10, B 2, both together capped at the pool.
    const placements = [manual("a", 10), kit("b", 2)];
    const count = (ids: string[]) =>
      unitsPlacedOnce({ placements, pool: 10, locationIds: new Set(ids) });

    expect(count(["a"])).toBe(10);
    expect(count(["b"])).toBe(2);
    expect(count(["a", "b"])).toBe(10);
  });

  it("keeps hand placements over the pool beside a kit at the same location", () => {
    // Pool 10: 12 by hand at Van and a 2-unit kit there. The kit's units are
    // among the 12; the over-placed 12 stays for the warning.
    expect(
      unitsPlacedOnce({
        placements: [manual("van", 12), kit("van", 2)],
        pool: 10,
      })
    ).toBe(12);
  });

  it("keeps hand placements that outrun the pool, for the over-placed warning", () => {
    expect(
      unitsPlacedOnce({
        placements: [manual("warehouse", 12)],
        pool: 10,
      })
    ).toBe(12);
  });
});
