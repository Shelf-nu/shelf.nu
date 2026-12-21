import { describe, expect, it } from "vitest";

import { hasItemsToCheckOut } from "./items-to-check-out";

describe("hasItemsToCheckOut", () => {
  it("is true while an item has not left at all", () => {
    expect(
      hasItemsToCheckOut({ anyAssetNotLeft: true, itemsLeftToCheckOut: false })
    ).toBe(true);
  });

  it("is true when the underway rule finds units left after a partial check-out", () => {
    // 2 of 4 out: the pool has left in part, so no asset reads as not left.
    expect(
      hasItemsToCheckOut({ anyAssetNotLeft: false, itemsLeftToCheckOut: true })
    ).toBe(true);
  });

  it("is false once every asset has left and the underway rule finds nothing", () => {
    expect(
      hasItemsToCheckOut({ anyAssetNotLeft: false, itemsLeftToCheckOut: false })
    ).toBe(false);
    expect(
      hasItemsToCheckOut({
        anyAssetNotLeft: false,
        itemsLeftToCheckOut: undefined,
      })
    ).toBe(false);
  });
});
