import { describe, expect, it } from "vitest";

import { isFinalScannerCheckin } from "./partial-checkin-final";

const entered = (primary: string, lost = "", damaged = "", returned = "") => ({
  primary,
  returned,
  lost,
  damaged,
});

/** Slice id -> asset id, for the slices these cases use. */
const ASSETS = new Map([
  ["s-bulbs", "bulbs"],
  ["s-x", "x"],
  ["s-x-kit", "x"],
  ["s-batt", "batteries"],
]);

const TWO_WAY = { consumptionType: "TWO_WAY" as const };

/** Consumption type of every slice in {@link ASSETS}. */
const CONSUMPTION = {
  "s-bulbs": TWO_WAY,
  "s-x": TWO_WAY,
  "s-x-kit": TWO_WAY,
  "s-batt": { consumptionType: "ONE_WAY" as const },
};

/** The arguments every case shares; each case names what it changes. */
const base = {
  consumptionTypeBySliceId: CONSUMPTION,
  assetIdBySliceId: ASSETS,
};

describe("isFinalScannerCheckin", () => {
  it("is not final when an asset returns only part of its units out", () => {
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["bulbs"],
        assetIdsStillOut: ["bulbs"],
        dispositions: { "s-bulbs": entered("4") },
        unitsOutByAssetId: { bulbs: 10 },
      })
    ).toBe(false);
  });

  it("is final when returned, lost and damaged cover every unit out", () => {
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["bulbs", "camera"],
        assetIdsStillOut: ["bulbs", "camera"],
        dispositions: { "s-bulbs": entered("4", "1", "1") },
        unitsOutByAssetId: { bulbs: 6 },
      })
    ).toBe(true);
  });

  it("is not final while the asset's kit slice still has units out", () => {
    // 5 standalone and 3 through a kit are out; only the standalone 5 return.
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["x"],
        assetIdsStillOut: ["x"],
        dispositions: { "s-x": entered("5") },
        unitsOutByAssetId: { x: 8 },
      })
    ).toBe(false);
  });

  it("is final when both slices of the asset together cover its units out", () => {
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["x"],
        assetIdsStillOut: ["x"],
        dispositions: { "s-x": entered("5"), "s-x-kit": entered("3") },
        unitsOutByAssetId: { x: 8 },
      })
    ).toBe(true);
  });

  it("is final when a kit slice booked but never sent out is left alone", () => {
    // 22 booked through the kit, none sent; the 2 standalone units return.
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["x"],
        assetIdsStillOut: ["x"],
        dispositions: { "s-x": entered("2") },
        unitsOutByAssetId: { x: 2 },
      })
    ).toBe(true);
  });

  it("counts consumed and returned-unused units of a one-way pool", () => {
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["batteries"],
        assetIdsStillOut: ["batteries"],
        dispositions: { "s-batt": entered("5", "", "", "15") },
        unitsOutByAssetId: { batteries: 20 },
      })
    ).toBe(true);
  });

  it("never counts the returned field of a two-way slice", () => {
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["bulbs"],
        assetIdsStillOut: ["bulbs"],
        dispositions: { "s-bulbs": entered("5", "", "", "5") },
        unitsOutByAssetId: { bulbs: 10 },
      })
    ).toBe(false);
  });

  it("is not final when the booking has nothing still out", () => {
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["x"],
        assetIdsStillOut: [],
        dispositions: { "s-x": entered("2") },
        unitsOutByAssetId: {},
      })
    ).toBe(false);
  });

  it("is not final while other assets are still out", () => {
    expect(
      isFinalScannerCheckin({
        ...base,
        assetIdsForCheckin: ["camera"],
        assetIdsStillOut: ["camera", "bulbs"],
        dispositions: {},
        unitsOutByAssetId: {},
      })
    ).toBe(false);
  });
});
