/**
 * Tests for the check-in state the bookings CSV export reads: which assets
 * label "Checked in" and when each was first checked in.
 *
 * @see {@link file://./csv.server.ts} buildBookingCheckinMap
 */
import { db } from "~/database/db.server";
import { buildBookingCheckinMap } from "./csv.server";

// @vitest-environment node

// why: the map is built from three reads (check-in sessions, the pools they
// name, and the units logged back); fixed results stand in for the database.
vitest.mock("~/database/db.server", () => ({
  db: {
    partialBookingCheckin: { findMany: vitest.fn() },
    bookingAsset: { findMany: vitest.fn() },
    consumptionLog: { groupBy: vitest.fn() },
  },
}));

const FIRST_AT = new Date("2026-11-05T09:00:00Z");

beforeEach(() => {
  vitest.clearAllMocks();
});

describe("buildBookingCheckinMap", () => {
  it("labels a pool checked in only once the booking has no units of it left to check in", async () => {
    // One session returned 3 of 5 pens, 4 of 4 clips and the drill.
    vitest.mocked(db.partialBookingCheckin.findMany).mockResolvedValue([
      {
        bookingId: "booking-1",
        assetIds: ["asset-pens", "asset-clips", "asset-drill"],
        checkinTimestamp: FIRST_AT,
      },
    ] as never);
    vitest
      .mocked(db.bookingAsset.findMany)
      // The pools among the named assets.
      .mockResolvedValueOnce([
        { assetId: "asset-pens" },
        { assetId: "asset-clips" },
      ] as never)
      // Their slices, read for the units still to check in.
      .mockResolvedValueOnce([
        { id: "ba-pens", assetId: "asset-pens", quantity: 5 },
        { id: "ba-clips", assetId: "asset-clips", quantity: 4 },
      ] as never);
    vitest.mocked(db.consumptionLog.groupBy).mockResolvedValueOnce([
      {
        assetId: "asset-pens",
        bookingAssetId: "ba-pens",
        _sum: { quantity: 3 },
      },
      {
        assetId: "asset-clips",
        bookingAssetId: "ba-clips",
        _sum: { quantity: 4 },
      },
    ] as never);

    const info = (await buildBookingCheckinMap(["booking-1"])).get("booking-1");

    expect([...(info?.checkedInAssetIds ?? [])]).toEqual([
      "asset-clips",
      "asset-drill",
    ]);
    // The pens' first return still dates the row.
    expect(info?.checkinDateByAsset.get("asset-pens")).toEqual(FIRST_AT);
  });
});
