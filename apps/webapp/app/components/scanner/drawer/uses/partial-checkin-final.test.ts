import { describe, expect, it } from "vitest";

import { isFinalScannerCheckin } from "./partial-checkin-final";

const entered = (primary: string, lost = "", damaged = "", returned = "") => ({
  primary,
  returned,
  lost,
  damaged,
});

describe("isFinalScannerCheckin", () => {
  it("is not final when a pool slice returns only part of its units", () => {
    // The booking's one asset: 10 bulbs out, 4 coming back.
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["bulbs"],
        remainingAssetCount: 1,
        qtySliceIds: ["s-bulbs"],
        dispositions: { "s-bulbs": entered("4") },
        remainingBySliceId: { "s-bulbs": { remaining: 10 } },
      })
    ).toBe(false);
  });

  it("is final when returned, lost and damaged cover every unit out", () => {
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["bulbs", "camera"],
        remainingAssetCount: 2,
        qtySliceIds: ["s-bulbs"],
        dispositions: { "s-bulbs": entered("4", "1", "1") },
        remainingBySliceId: { "s-bulbs": { remaining: 6 } },
      })
    ).toBe(true);
  });

  it("counts consumed and returned-unused units of a one-way pool", () => {
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["batteries"],
        remainingAssetCount: 1,
        qtySliceIds: ["s-batt"],
        dispositions: { "s-batt": entered("5", "", "", "15") },
        remainingBySliceId: { "s-batt": { remaining: 20 } },
      })
    ).toBe(true);
  });

  it("is not final while other assets are still out", () => {
    expect(
      isFinalScannerCheckin({
        assetIdsForCheckin: ["camera"],
        remainingAssetCount: 2,
        qtySliceIds: [],
        dispositions: {},
        remainingBySliceId: {},
      })
    ).toBe(false);
  });
});
