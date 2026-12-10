/**
 * The check-in receipt's "Removed from booking" section: what came back on a
 * slice that was later taken off the booking, and who received it.
 *
 * @see {@link file://./checkin-receipt.ts}
 */

import { BookingStatus } from "@prisma/client";
import { summariseRemovedSliceDispositions } from "./checkin-receipt";
import { isCheckinReceiptAvailable } from "./checkin-receipt-availability";

/** One disposition log of a removed slice. */
function log(
  overrides: Partial<
    Parameters<typeof summariseRemovedSliceDispositions>[0][number]
  >
) {
  return {
    assetId: "asset-boards",
    title: "Boards",
    category: "RETURN" as const,
    quantity: 1,
    createdAt: new Date("2026-12-01T10:00:00Z"),
    userId: "user-a",
    ...overrides,
  };
}

describe("summariseRemovedSliceDispositions", () => {
  it("prints nothing when no removed slice logged anything", () => {
    expect(summariseRemovedSliceDispositions([])).toEqual([]);
  });

  it("adds up each asset's units per category, one line per asset, by title", () => {
    const lines = summariseRemovedSliceDispositions([
      log({ quantity: 3 }),
      log({ quantity: 2, category: "LOSS" }),
      log({ quantity: 1, category: "DAMAGE" }),
      log({ quantity: 4, category: "CONSUME" }),
      log({ assetId: "asset-cables", title: "Cables", quantity: 5 }),
    ]);

    expect(lines).toEqual([
      expect.objectContaining({
        assetId: "asset-boards",
        title: "Boards",
        returned: 3,
        consumed: 4,
        lost: 2,
        damaged: 1,
      }),
      expect.objectContaining({
        assetId: "asset-cables",
        title: "Cables",
        returned: 5,
        consumed: 0,
        lost: 0,
        damaged: 0,
      }),
    ]);
  });

  it("names the receivers of returns in the order they first received, and the last return", () => {
    const [line] = summariseRemovedSliceDispositions([
      log({ userId: "user-b", createdAt: new Date("2026-12-03T10:00:00Z") }),
      log({ userId: "user-a", createdAt: new Date("2026-12-01T10:00:00Z") }),
      log({ userId: "user-b", createdAt: new Date("2026-12-02T10:00:00Z") }),
      // A write-off is not a hand-over: its author received nothing.
      log({
        userId: "user-c",
        category: "LOSS",
        createdAt: new Date("2026-12-04T10:00:00Z"),
      }),
    ]);

    expect(line.returnedByIds).toEqual(["user-a", "user-b"]);
    expect(line.lastReturnedAt).toEqual(new Date("2026-12-03T10:00:00Z"));
  });

  it("has no return moment or receiver when nothing came back", () => {
    const [line] = summariseRemovedSliceDispositions([
      log({ category: "CONSUME", quantity: 2 }),
    ]);

    expect(line.returnedByIds).toEqual([]);
    expect(line.lastReturnedAt).toBeNull();
  });
});

describe("isCheckinReceiptAvailable with removed slices", () => {
  it("offers the receipt when the only slice that went out was returned and removed", () => {
    expect(
      isCheckinReceiptAvailable({
        status: BookingStatus.ONGOING,
        // The slice left on the booking never went out.
        bookingAssets: [{ checkedOutAt: null, checkedInAt: null }],
        hasDispositionedUnits: false,
        hasRemovedSliceDispositions: true,
      })
    ).toBe(true);
  });

  it("still refuses a booking where nothing ever went out", () => {
    expect(
      isCheckinReceiptAvailable({
        status: BookingStatus.ONGOING,
        bookingAssets: [{ checkedOutAt: null, checkedInAt: null }],
        hasDispositionedUnits: false,
        hasRemovedSliceDispositions: false,
      })
    ).toBe(false);
  });
});
