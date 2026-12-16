import { describe, expect, it } from "vitest";

import {
  findAssetScansCoveredByKits,
  resolvePendingQtySliceForAssetScan,
  returnableUnitsOfSlice,
  sliceKitIdsByAssetId,
} from "./scan-blocker-helpers";

describe("sliceKitIdsByAssetId", () => {
  it("lists the kit of every slice an asset has, null for a standalone one", () => {
    const map = sliceKitIdsByAssetId([
      { id: "pencils", kitId: null },
      { id: "pencils", kitId: "kit-a" },
      { id: "camera", kitId: "kit-b" },
    ]);

    expect(map.get("pencils")).toEqual([null, "kit-a"]);
    expect(map.get("camera")).toEqual(["kit-b"]);
  });
});

describe("findAssetScansCoveredByKits", () => {
  const covered = (
    slices: Record<string, Array<string | null>>,
    scannedKitIds: string[]
  ) =>
    findAssetScansCoveredByKits({
      assetIds: Object.keys(slices),
      scannedKitIds: new Set(scannedKitIds),
      sliceKitIdsByAssetId: new Map(Object.entries(slices)),
    });

  it("reports an asset whose only slice comes through a scanned kit", () => {
    expect(covered({ camera: ["kit-a"] }, ["kit-a"])).toEqual(["camera"]);
  });

  it("keeps a pool asset that also has a standalone slice", () => {
    expect(covered({ pencils: [null, "kit-a"] }, ["kit-a"])).toEqual([]);
  });

  it("keeps an asset with a slice through a kit that was not scanned", () => {
    expect(covered({ pencils: ["kit-a", "kit-b"] }, ["kit-a"])).toEqual([]);
  });

  it("reports an asset once every kit it comes through is scanned", () => {
    expect(
      covered({ pencils: ["kit-a", "kit-b"] }, ["kit-a", "kit-b"])
    ).toEqual(["pencils"]);
  });

  it("keeps an asset that is not on the booking", () => {
    expect(
      findAssetScansCoveredByKits({
        assetIds: ["stray"],
        scannedKitIds: new Set(["kit-a"]),
        sliceKitIdsByAssetId: new Map(),
      })
    ).toEqual([]);
  });
});

describe("resolvePendingQtySliceForAssetScan", () => {
  const slice = (
    bookingAssetId: string,
    kitId: string | null,
    remaining: number,
    id = "pencils",
    unitsOut = remaining
  ) => ({
    kind: "QUANTITY_TRACKED" as const,
    id,
    bookingAssetId,
    kitId,
    remaining,
    unitsOut,
  });

  it("picks the standalone slice even when the kit slice is listed first", () => {
    const expected = [slice("ba-kit", "kit-a", 3), slice("ba-own", null, 2)];

    expect(
      resolvePendingQtySliceForAssetScan("pencils", expected)?.bookingAssetId
    ).toBe("ba-own");
  });

  it("leaves the slice of a scanned kit to that kit's scan", () => {
    const expected = [
      slice("ba-kit-a", "kit-a", 3),
      slice("ba-kit-b", "kit-b", 1),
    ];

    expect(
      resolvePendingQtySliceForAssetScan(
        "pencils",
        expected,
        new Set(["kit-a"])
      )?.bookingAssetId
    ).toBe("ba-kit-b");
  });

  it("falls back to the first pending slice when every one is a scanned kit's", () => {
    const expected = [slice("ba-kit-a", "kit-a", 3)];

    expect(
      resolvePendingQtySliceForAssetScan(
        "pencils",
        expected,
        new Set(["kit-a"])
      )?.bookingAssetId
    ).toBe("ba-kit-a");
  });

  it("skips slices with nothing left and slices of other assets", () => {
    const expected = [
      slice("ba-own-done", null, 0),
      slice("ba-other", null, 4, "camera"),
      slice("ba-kit", "kit-a", 2),
    ];

    expect(
      resolvePendingQtySliceForAssetScan("pencils", expected)?.bookingAssetId
    ).toBe("ba-kit");
  });

  it("a kit slice with units out plus a standalone slice that never left resolves to the kit slice", () => {
    // The standalone slice still has its 4 booked units to reconcile, but
    // none of them went out, so the server refuses a return against it.
    const expected = [
      slice("ba-own", null, 4, "pencils", 0),
      slice("ba-kit", "kit-a", 3, "pencils", 3),
    ];

    expect(
      resolvePendingQtySliceForAssetScan("pencils", expected)?.bookingAssetId
    ).toBe("ba-kit");
  });

  it("returns undefined when no slice of the asset has units out", () => {
    const expected = [
      slice("ba-own", null, 4, "pencils", 0),
      slice("ba-kit", "kit-a", 3, "pencils", 0),
    ];

    expect(
      resolvePendingQtySliceForAssetScan("pencils", expected)
    ).toBeUndefined();
  });

  it("returns undefined for an individual asset", () => {
    expect(
      resolvePendingQtySliceForAssetScan("camera", [
        { kind: "INDIVIDUAL", id: "camera", bookingAssetId: "ba-1" },
      ])
    ).toBeUndefined();
  });
});

describe("returnableUnitsOfSlice", () => {
  it("is the units out when fewer are out than remain to reconcile", () => {
    expect(returnableUnitsOfSlice({ remaining: 4, unitsOut: 1 })).toBe(1);
  });

  it("is zero for a slice whose units never left", () => {
    expect(returnableUnitsOfSlice({ remaining: 4, unitsOut: 0 })).toBe(0);
  });

  it("is the remaining units when more are out than remain", () => {
    expect(returnableUnitsOfSlice({ remaining: 2, unitsOut: 3 })).toBe(2);
  });

  it("is the remaining units for a list that carries no units out", () => {
    expect(returnableUnitsOfSlice({ remaining: 2 })).toBe(2);
  });
});
