/**
 * Unit tests for `unitsPlacedOnce`: units at some locations with the units a
 * manual placement and a kit both claim counted once.
 *
 * @see {@link file://./placed-units.ts}
 */
import { describe, expect, it } from "vitest";
import { unitsPlacedOnce } from "./placed-units";

describe("unitsPlacedOnce", () => {
  it("counts hand-placed units at a kit's location as the kit's units when the axes overlap", () => {
    // Pool 10: Warehouse 8 and Van 2 by hand, a 2-unit kit at Van.
    expect(
      unitsPlacedOnce({
        manualHere: 2,
        kitHere: 2,
        manualTotal: 10,
        kitTotal: 2,
        pool: 10,
      })
    ).toBe(2);
  });

  it("adds a kit's units no hand placement claims", () => {
    // Pool 10: Warehouse 6 by hand, a 2-unit kit at Van.
    expect(
      unitsPlacedOnce({
        manualHere: 0,
        kitHere: 2,
        manualTotal: 6,
        kitTotal: 2,
        pool: 10,
      })
    ).toBe(2);
  });

  it("counts a kit at its location when the hand placements claim its units elsewhere", () => {
    // Pool 10: Warehouse 10 by hand, a 2-unit kit at Van.
    expect(
      unitsPlacedOnce({
        manualHere: 0,
        kitHere: 2,
        manualTotal: 10,
        kitTotal: 2,
        pool: 10,
      })
    ).toBe(2);
  });

  it("takes off only the overlap when the kit is partly covered", () => {
    // Pool 10: Van 5 and Warehouse 4 by hand, a 2-unit kit at Van: 1 unit is
    // claimed twice.
    expect(
      unitsPlacedOnce({
        manualHere: 5,
        kitHere: 2,
        manualTotal: 9,
        kitTotal: 2,
        pool: 10,
      })
    ).toBe(6);
  });

  it("never exceeds the pool across every location", () => {
    expect(
      unitsPlacedOnce({
        manualHere: 10,
        kitHere: 2,
        manualTotal: 10,
        kitTotal: 2,
        pool: 10,
      })
    ).toBe(10);
  });

  it("keeps hand placements that outrun the pool, for the over-placed warning", () => {
    expect(
      unitsPlacedOnce({
        manualHere: 12,
        kitHere: 0,
        manualTotal: 12,
        kitTotal: 0,
        pool: 10,
      })
    ).toBe(12);
  });
});
