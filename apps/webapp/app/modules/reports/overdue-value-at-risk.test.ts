/**
 * Tests for the value at risk on an overdue booking: units still out, not the
 * booked units, for a quantity-tracked asset.
 *
 * @see {@link file://./overdue-value-at-risk.ts}
 */
import { describe, expect, it } from "vitest";
import {
  computeOverdueValueAtRisk,
  type OverdueBookingSlice,
} from "./overdue-value-at-risk";

/** 10 pencils at 2 each, booked loose. */
const PENCILS_LOOSE: OverdueBookingSlice = {
  id: "ba-loose",
  quantity: 10,
  assetKitId: null,
  asset: { id: "asset-pencils", type: "QUANTITY_TRACKED", valuation: 2 },
};

/** 4 more pencils booked through a kit. */
const PENCILS_IN_KIT: OverdueBookingSlice = {
  id: "ba-kit",
  quantity: 4,
  assetKitId: "ak-1",
  asset: { id: "asset-pencils", type: "QUANTITY_TRACKED", valuation: 2 },
};

/** One drill worth 150. */
const DRILL: OverdueBookingSlice = {
  id: "ba-drill",
  quantity: 1,
  assetKitId: null,
  asset: { id: "asset-drill", type: "INDIVIDUAL", valuation: 150 },
};

describe("computeOverdueValueAtRisk", () => {
  it("values a pool with nothing back at all its booked units", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [PENCILS_LOOSE],
        checkedInAssetIds: new Set(),
        dispositionLogs: [],
      })
    ).toBe(20);
  });

  it("leaves out the units already back", () => {
    // 6 of the 10 returned: 4 still out, at 2 each.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [PENCILS_LOOSE],
        checkedInAssetIds: new Set(),
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: "ba-loose", quantity: 6 },
        ],
      })
    ).toBe(8);
  });

  it("keeps a partly returned pool at risk even when a partial check-in lists it", () => {
    // The partial check-in names the pool because some units came back; the
    // rest are still out.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [PENCILS_LOOSE],
        checkedInAssetIds: new Set(["asset-pencils"]),
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: "ba-loose", quantity: 6 },
        ],
      })
    ).toBe(8);
  });

  it("values a fully returned pool at nothing", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [PENCILS_LOOSE],
        checkedInAssetIds: new Set(),
        dispositionLogs: [
          {
            assetId: "asset-pencils",
            bookingAssetId: "ba-loose",
            quantity: 10,
          },
        ],
      })
    ).toBe(0);
  });

  it("gives each slice its own returns and never goes below nothing", () => {
    // The kit's 4 are back (5 logged); the loose 10 are all still out.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [PENCILS_LOOSE, PENCILS_IN_KIT],
        checkedInAssetIds: new Set(),
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: "ba-kit", quantity: 5 },
        ],
      })
    ).toBe(20);
  });

  it("spreads returns that name no slice, loose slice first", () => {
    // 12 untagged: the loose 10 are back, then 2 of the kit's 4.
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [PENCILS_IN_KIT, PENCILS_LOOSE],
        checkedInAssetIds: new Set(),
        dispositionLogs: [
          { assetId: "asset-pencils", bookingAssetId: null, quantity: 12 },
        ],
      })
    ).toBe(4);
  });

  it("values an individual asset in full until it is checked in", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [DRILL],
        checkedInAssetIds: new Set(),
        dispositionLogs: [],
      })
    ).toBe(150);
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [DRILL],
        checkedInAssetIds: new Set(["asset-drill"]),
        dispositionLogs: [],
      })
    ).toBe(0);
  });

  it("counts an asset with no valuation as worth nothing", () => {
    expect(
      computeOverdueValueAtRisk({
        bookingAssets: [
          {
            ...PENCILS_LOOSE,
            asset: { ...PENCILS_LOOSE.asset, valuation: null },
          },
        ],
        checkedInAssetIds: new Set(),
        dispositionLogs: [],
      })
    ).toBe(0);
  });
});
