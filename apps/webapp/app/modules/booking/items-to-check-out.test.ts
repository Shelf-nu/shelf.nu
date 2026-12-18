import { describe, expect, it } from "vitest";

import { hasItemsToCheckOut } from "./items-to-check-out";

describe("hasItemsToCheckOut", () => {
  it("is true while an item has not left at all", () => {
    expect(
      hasItemsToCheckOut({ bookedCount: 1, itemsLeftToCheckOut: false })
    ).toBe(true);
  });

  it("is true when the underway rule finds units left after a partial check-out", () => {
    // 2 of 4 out: the pool sits in Partial, not Booked.
    expect(
      hasItemsToCheckOut({ bookedCount: 0, itemsLeftToCheckOut: true })
    ).toBe(true);
  });

  it("is false once nothing is booked and the underway rule finds nothing", () => {
    expect(
      hasItemsToCheckOut({ bookedCount: 0, itemsLeftToCheckOut: false })
    ).toBe(false);
    expect(
      hasItemsToCheckOut({ bookedCount: 0, itemsLeftToCheckOut: undefined })
    ).toBe(false);
  });
});
