/**
 * Tests for the value at risk on an overdue booking: the value of the units
 * still out, never of units booked but not sent, nor of units back.
 *
 * @see {@link file://./overdue-value-at-risk.ts}
 */
import { describe, expect, it } from "vitest";
import {
  computeOverdueValueAtRisk,
  summariseOverdueBooking,
  type OverdueBookingSlice,
} from "./overdue-value-at-risk";

const OUT_AT = new Date("2026-11-01T09:00:00Z");
const IN_AT = new Date("2026-11-05T09:00:00Z");

/** A pool slice of pencils at 2 each, booked loose. */
function pencilsLoose(
  overrides: Partial<OverdueBookingSlice> = {}
): OverdueBookingSlice {
  return {
    id: "ba-loose",
    quantity: 10,
    assetKitId: null,
    checkedOutAt: OUT_AT,
    checkedInAt: null,
    checkedOutQuantity: 10,
    asset: { id: "asset-pencils", type: "QUANTITY_TRACKED", valuation: 2 },
    ...overrides,
  };
}

/** 4 more pencils booked through a kit. */
function pencilsInKit(
  overrides: Partial<OverdueBookingSlice> = {}
): OverdueBookingSlice {
  return {
    id: "ba-kit",
    quantity: 4,
    assetKitId: "ak-1",
    checkedOutAt: OUT_AT,
    checkedInAt: null,
    checkedOutQuantity: 4,
    asset: { id: "asset-pencils", type: "QUANTITY_TRACKED", valuation: 2 },
    ...overrides,
  };
}

/** One drill worth 150. */
function drill(
  overrides: Partial<OverdueBookingSlice> = {}
): OverdueBookingSlice {
  return {
    id: "ba-drill",
    quantity: 1,
    assetKitId: null,
    checkedOutAt: OUT_AT,
    checkedInAt: null,
    checkedOutQuantity: 1,
    asset: { id: "asset-drill", type: "INDIVIDUAL", valuation: 150 },
    ...overrides,
  };
}

describe("computeOverdueValueAtRisk", () => {
  it("values a pool with nothing back at every unit sent out", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [pencilsLoose()],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toBe(20);
  });

  it("leaves out the units already back", () => {
    // 6 of the 10 returned: 4 still out, at 2 each.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [pencilsLoose()],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: "ba-loose", quantity: 6 },
        ],
      })
    ).toBe(8);
  });

  it("leaves out units booked but never sent out", () => {
    // 10 booked, a scan sent 4, all 4 came back: nothing is out.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [pencilsLoose({ checkedOutQuantity: 4 })],
        checkinSessions: [],
        checkoutSessions: [
          {
            assetIds: ["asset-pencils"],
            quantities: [4],
            bookingAssetIds: ["ba-loose"],
          },
        ],
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: "ba-loose", quantity: 4 },
        ],
      })
    ).toBe(0);
  });

  it("values a slice sent out with the Check out button at its booked units", () => {
    // The button stamps the marker and writes no session; an old row may
    // carry no counter.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [pencilsLoose({ checkedOutQuantity: 0 })],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toBe(20);
  });

  it("values a pool slice that never left at nothing", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [
          pencilsLoose({ checkedOutAt: null, checkedOutQuantity: 0 }),
        ],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toBe(0);
  });

  it("gives each slice its own returns", () => {
    // The kit's 4 are back; the loose 10 are all still out.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [pencilsLoose(), pencilsInKit()],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: "ba-kit", quantity: 4 },
        ],
      })
    ).toBe(20);
  });

  it("spreads returns that name no slice over the slices that went out", () => {
    // The loose slice sent 4 of its 10, the kit sent its 4. Eight untagged
    // returns bring both back; none of them can land on loose units that
    // never left.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [
          pencilsInKit(),
          pencilsLoose({ checkedOutQuantity: 4 }),
        ],
        checkinSessions: [],
        checkoutSessions: [
          {
            assetIds: ["asset-pencils"],
            quantities: [4],
            bookingAssetIds: ["ba-loose"],
          },
        ],
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: null, quantity: 8 },
        ],
      })
    ).toBe(0);
  });

  it("values an individual asset while it is out on the booking", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [drill()],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toBe(150);
  });

  it("values an individual asset that is back, or never left, at nothing", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [drill({ checkedInAt: IN_AT })],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toBe(0);
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [drill({ checkedOutAt: null, checkedOutQuantity: 0 })],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toBe(0);
  });

  it("counts an asset with no valuation as worth nothing", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [
          pencilsLoose({
            asset: {
              id: "asset-pencils",
              type: "QUANTITY_TRACKED",
              valuation: null,
            },
          }),
        ],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toBe(0);
  });
});

describe("summariseOverdueBooking", () => {
  it("counts a pool slice with some units back as still out, not back", () => {
    // 6 of the loose 10 came back: 4 are still out, so the slice is
    // outstanding and valued at those 4.
    expect(
      summariseOverdueBooking({
        bookingAssets: [pencilsLoose()],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: "ba-loose", quantity: 6 },
        ],
      })
    ).toEqual({ valueAtRisk: 8, slicesOutstanding: 1, slicesBack: 0 });
  });

  it("counts a pool slice back once every unit it sent came back", () => {
    // The kit's 4 are back; the loose 10 are still out.
    expect(
      summariseOverdueBooking({
        bookingAssets: [pencilsLoose(), pencilsInKit()],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: "ba-kit", quantity: 4 },
        ],
      })
    ).toEqual({ valueAtRisk: 20, slicesOutstanding: 1, slicesBack: 1 });
  });

  it("counts a slice that never left as outstanding, at no value", () => {
    expect(
      summariseOverdueBooking({
        bookingAssets: [
          pencilsLoose({ checkedOutAt: null, checkedOutQuantity: 0 }),
          drill({ checkedOutAt: null, checkedOutQuantity: 0 }),
        ],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toEqual({ valueAtRisk: 0, slicesOutstanding: 2, slicesBack: 0 });
  });

  it("counts a slice stamped checked in with no checkout marker as back", () => {
    // Older bookings can hold a slice whose return was stamped while its
    // checkout marker was never filled in. It came back; it is not owed.
    expect(
      summariseOverdueBooking({
        bookingAssets: [
          drill({ checkedOutAt: null, checkedInAt: IN_AT }),
          pencilsLoose({
            checkedOutAt: null,
            checkedOutQuantity: 0,
            checkedInAt: IN_AT,
          }),
        ],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toEqual({ valueAtRisk: 0, slicesOutstanding: 0, slicesBack: 2 });
  });

  it("keeps an individual asset out when an earlier trip's return is older than its departure", () => {
    // Returned on the 5th, sent out again on the 6th by a scan session: the
    // old return answers the first trip, not this one.
    const sentAgainAt = new Date("2026-11-06T09:00:00Z");
    expect(
      summariseOverdueBooking({
        bookingAssets: [drill({ checkedInAt: IN_AT })],
        checkinSessions: [
          { assetIds: ["asset-drill"], checkinTimestamp: IN_AT },
        ],
        checkoutSessions: [
          {
            assetIds: ["asset-drill"],
            quantities: [1],
            bookingAssetIds: ["ba-drill"],
            checkoutTimestamp: sentAgainAt,
          },
        ],
        dispositionLogs: [],
      })
    ).toEqual({ valueAtRisk: 150, slicesOutstanding: 1, slicesBack: 0 });
  });

  it("counts an individual asset by its slice markers", () => {
    expect(
      summariseOverdueBooking({
        bookingAssets: [
          drill(),
          drill({ id: "ba-drill-2", checkedInAt: IN_AT }),
        ],
        checkinSessions: [],
        checkoutSessions: [],
        dispositionLogs: [],
      })
    ).toEqual({ valueAtRisk: 150, slicesOutstanding: 1, slicesBack: 1 });
  });
});
