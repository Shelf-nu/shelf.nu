import { AssetType } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { hasItemsToCheckOut } from "./items-to-check-out";

const pool = { asset: { id: "pool-1", type: AssetType.QUANTITY_TRACKED } };
const camera = { asset: { id: "cam-1", type: AssetType.INDIVIDUAL } };

describe("hasItemsToCheckOut", () => {
  it("is true while an item has not left at all", () => {
    expect(
      hasItemsToCheckOut({
        bookedCount: 1,
        bookingAssets: [camera],
        remainingToCheckOutByAsset: {},
      })
    ).toBe(true);
  });

  it("is true for a pool with units left after a partial check-out", () => {
    // 2 of 4 out: the pool sits in Partial, not Booked.
    expect(
      hasItemsToCheckOut({
        bookedCount: 0,
        bookingAssets: [pool],
        remainingToCheckOutByAsset: { "pool-1": 2 },
      })
    ).toBe(true);
  });

  it("is false once every pool unit has gone out", () => {
    expect(
      hasItemsToCheckOut({
        bookedCount: 0,
        bookingAssets: [pool],
        remainingToCheckOutByAsset: { "pool-1": 0 },
      })
    ).toBe(false);
  });

  it("ignores an individual asset's remaining figure", () => {
    // A returned camera reads "1 remaining" in the per-asset map.
    expect(
      hasItemsToCheckOut({
        bookedCount: 0,
        bookingAssets: [camera],
        remainingToCheckOutByAsset: { "cam-1": 1 },
      })
    ).toBe(false);
  });
});
