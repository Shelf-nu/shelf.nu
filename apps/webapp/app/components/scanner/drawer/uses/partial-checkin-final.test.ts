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
  ["s-other", "other"],
]);

const twoWay = (remaining: number) => ({
  remaining,
  consumptionType: "TWO_WAY" as const,
});

describe("isFinalScannerCheckin", () => {
  it("is not final when a pool slice returns only part of its units", () => {
    // The booking's one asset: 10 bulbs out, 4 coming back.
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["bulbs"],
        remainingAssetCount: 1,
        dispositions: { "s-bulbs": entered("4") },
        assetIdBySliceId: ASSETS,
        remainingBySliceId: { "s-bulbs": twoWay(10) },
      })
    ).toBe(false);
  });

  it("is final when returned, lost and damaged cover every unit out", () => {
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["bulbs", "camera"],
        remainingAssetCount: 2,
        dispositions: { "s-bulbs": entered("4", "1", "1") },
        assetIdBySliceId: ASSETS,
        remainingBySliceId: { "s-bulbs": twoWay(6) },
      })
    ).toBe(true);
  });

  it("is not final while another slice of a scanned asset still has units out", () => {
    // 5 standalone and 3 through a kit are out; only the standalone 5 return.
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["x"],
        remainingAssetCount: 1,
        dispositions: { "s-x": entered("5") },
        assetIdBySliceId: ASSETS,
        remainingBySliceId: { "s-x": twoWay(5), "s-x-kit": twoWay(3) },
      })
    ).toBe(false);
  });

  it("counts consumed and returned-unused units of a one-way pool", () => {
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["batteries"],
        remainingAssetCount: 1,
        dispositions: { "s-batt": entered("5", "", "", "15") },
        assetIdBySliceId: ASSETS,
        remainingBySliceId: {
          "s-batt": { remaining: 20, consumptionType: "ONE_WAY" },
        },
      })
    ).toBe(true);
  });

  it("never counts the returned field of a two-way slice", () => {
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["bulbs"],
        remainingAssetCount: 1,
        dispositions: { "s-bulbs": entered("5", "", "", "5") },
        assetIdBySliceId: ASSETS,
        remainingBySliceId: { "s-bulbs": twoWay(10) },
      })
    ).toBe(false);
  });

  it("ignores slices of assets this check-in does not cover", () => {
    // `other` never went out, so it is not among the assets still out.
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["bulbs"],
        remainingAssetCount: 1,
        dispositions: { "s-bulbs": entered("10") },
        assetIdBySliceId: ASSETS,
        remainingBySliceId: { "s-bulbs": twoWay(10), "s-other": twoWay(4) },
      })
    ).toBe(true);
  });

  it("is not final while other assets are still out", () => {
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["camera"],
        remainingAssetCount: 2,
        dispositions: {},
        assetIdBySliceId: ASSETS,
        remainingBySliceId: {},
      })
    ).toBe(false);
  });
});
