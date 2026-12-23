/**
 * Tests for the placement guard that keeps a location write without a
 * quantity from merging a quantity-tracked pool placed at several locations.
 *
 * @see {@link file://./placement-guard.server.ts}
 */
import { AssetType } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { assertLocationChangeKeepsPlacements } from "./placement-guard.server";

describe("assertLocationChangeKeepsPlacements", () => {
  it("refuses a quantity-tracked pool placed at more than one location", () => {
    expect(() =>
      assertLocationChangeKeepsPlacements({
        assetId: "asset-1",
        type: AssetType.QUANTITY_TRACKED,
        manualPlacementCount: 3,
        clearsLocation: false,
      })
    ).toThrow(
      expect.objectContaining({
        status: 400,
        title: "Asset is placed at multiple locations",
        message: expect.stringContaining(
          "would move every placed unit to the new location"
        ),
      })
    );
  });

  it("says a clear would remove every placement", () => {
    expect(() =>
      assertLocationChangeKeepsPlacements({
        assetId: "asset-1",
        type: AssetType.QUANTITY_TRACKED,
        manualPlacementCount: 2,
        clearsLocation: true,
      })
    ).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("would remove every placement"),
      })
    );
  });

  it("allows a pool placed at one location or none", () => {
    for (const manualPlacementCount of [0, 1]) {
      expect(() =>
        assertLocationChangeKeepsPlacements({
          assetId: "asset-1",
          type: AssetType.QUANTITY_TRACKED,
          manualPlacementCount,
          clearsLocation: false,
        })
      ).not.toThrow();
    }
  });

  it("allows an individual asset", () => {
    expect(() =>
      assertLocationChangeKeepsPlacements({
        assetId: "asset-1",
        type: AssetType.INDIVIDUAL,
        manualPlacementCount: 2,
        clearsLocation: false,
      })
    ).not.toThrow();
  });
});
