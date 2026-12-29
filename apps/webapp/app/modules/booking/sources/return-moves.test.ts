/**
 * Tests for the pure return-move planner: which units move from where to the
 * destination location chosen at check-in.
 */
import { describe, expect, it } from "vitest";
import { planLegacyReturnMoves, planReturnMoves } from "./return-moves";

describe("planReturnMoves", () => {
  it("moves a LOCATION piece to the destination", () => {
    expect(
      planReturnMoves({
        destinationLocationId: "warehouse",
        pieces: [{ kind: "LOCATION", locationId: "studio", units: 5 }],
      })
    ).toEqual([
      { fromLocationId: "studio", toLocationId: "warehouse", units: 5 },
    ]);
  });

  it("plans nothing when the piece already sits at the destination", () => {
    expect(
      planReturnMoves({
        destinationLocationId: "warehouse",
        pieces: [{ kind: "LOCATION", locationId: "warehouse", units: 5 }],
      })
    ).toEqual([]);
  });

  it("keeps one move per distinct origin location", () => {
    expect(
      planReturnMoves({
        destinationLocationId: "warehouse",
        pieces: [
          { kind: "LOCATION", locationId: "studio", units: 5 },
          { kind: "LOCATION", locationId: "annex", units: 3 },
        ],
      })
    ).toEqual([
      { fromLocationId: "studio", toLocationId: "warehouse", units: 5 },
      { fromLocationId: "annex", toLocationId: "warehouse", units: 3 },
    ]);
  });

  it("merges pieces with the same origin, in first-appearance order", () => {
    expect(
      planReturnMoves({
        destinationLocationId: "warehouse",
        pieces: [
          { kind: "LOCATION", locationId: "studio", units: 2 },
          { kind: "LOCATION", locationId: "annex", units: 1 },
          { kind: "LOCATION", locationId: "studio", units: 4 },
        ],
      })
    ).toEqual([
      { fromLocationId: "studio", toLocationId: "warehouse", units: 6 },
      { fromLocationId: "annex", toLocationId: "warehouse", units: 1 },
    ]);
  });

  it("merges UNPLACED and UNKNOWN pieces into one move from Unplaced", () => {
    expect(
      planReturnMoves({
        destinationLocationId: "warehouse",
        pieces: [
          { kind: "UNPLACED", locationId: null, units: 2 },
          { kind: "UNKNOWN", locationId: null, units: 1 },
        ],
      })
    ).toEqual([{ fromLocationId: null, toLocationId: "warehouse", units: 3 }]);
  });

  it("plans nothing for KIT and UNASSIGNED pieces", () => {
    expect(
      planReturnMoves({
        destinationLocationId: "warehouse",
        pieces: [
          { kind: "KIT", locationId: null, units: 4 },
          { kind: "UNASSIGNED", locationId: null, units: 4 },
        ],
      })
    ).toEqual([]);
  });

  it("drops pieces with no units", () => {
    expect(
      planReturnMoves({
        destinationLocationId: "warehouse",
        pieces: [
          { kind: "LOCATION", locationId: "studio", units: 0 },
          { kind: "UNPLACED", locationId: null, units: -1 },
        ],
      })
    ).toEqual([]);
  });
});

describe("planLegacyReturnMoves", () => {
  it("moves from the recorded source location", () => {
    expect(
      planLegacyReturnMoves({
        destinationLocationId: "warehouse",
        sourceLocationId: "studio",
        units: 2,
      })
    ).toEqual([
      { fromLocationId: "studio", toLocationId: "warehouse", units: 2 },
    ]);
  });

  it("moves from Unplaced when there is no source location", () => {
    expect(
      planLegacyReturnMoves({
        destinationLocationId: "warehouse",
        sourceLocationId: null,
        units: 2,
      })
    ).toEqual([{ fromLocationId: null, toLocationId: "warehouse", units: 2 }]);
  });

  it("plans nothing when the source is the destination", () => {
    expect(
      planLegacyReturnMoves({
        destinationLocationId: "warehouse",
        sourceLocationId: "warehouse",
        units: 2,
      })
    ).toEqual([]);
  });

  it("plans nothing for zero units", () => {
    expect(
      planLegacyReturnMoves({
        destinationLocationId: "warehouse",
        sourceLocationId: null,
        units: 0,
      })
    ).toEqual([]);
  });
});
