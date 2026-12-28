import { describe, expect, it } from "vitest";

import {
  findAssetScansCoveredByKits,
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
