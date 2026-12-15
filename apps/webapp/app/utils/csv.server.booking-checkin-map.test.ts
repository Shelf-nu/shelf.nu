/**
 * Tests for the check-in state the bookings CSV export reads: which assets
 * label "Checked in" and when each was first checked in.
 *
 * @see {@link file://./csv.server.ts} buildBookingCheckinMap
 */
import { BookingStatus } from "@prisma/client";
import { db } from "~/database/db.server";
import { buildBookingCheckinMap } from "./csv.server";

// @vitest-environment node

// why: the map is built from three reads (check-in sessions, the pool slices
// they name, and the units logged back); fixed results stand in for the
// database.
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
  // A cancelled booking's rollup reads the list as an active one's does.
  it.each([BookingStatus.ONGOING, BookingStatus.CANCELLED])(
    "lists a pool checked in on a %s booking only once it has no units of it left to check in",
    async (status) => {
      // An earlier session closed the pens, the clips and the drill. The
      // pens went out again and 3 of 5 are reconciled on this trip.
      vitest.mocked(db.partialBookingCheckin.findMany).mockResolvedValue([
        {
          bookingId: "booking-1",
          assetIds: ["asset-pens", "asset-clips", "asset-drill"],
          checkinTimestamp: FIRST_AT,
        },
      ] as never);
      // The pool slices among the named assets.
      vitest.mocked(db.bookingAsset.findMany).mockResolvedValueOnce([
        {
          id: "ba-pens",
          bookingId: "booking-1",
          assetId: "asset-pens",
          quantity: 5,
        },
        {
          id: "ba-clips",
          bookingId: "booking-1",
          assetId: "asset-clips",
          quantity: 4,
        },
      ] as never);
      vitest.mocked(db.consumptionLog.groupBy).mockResolvedValueOnce([
        {
          bookingId: "booking-1",
          assetId: "asset-pens",
          bookingAssetId: "ba-pens",
          _sum: { quantity: 3 },
        },
        {
          bookingId: "booking-1",
          assetId: "asset-clips",
          bookingAssetId: "ba-clips",
          _sum: { quantity: 4 },
        },
      ] as never);

      const info = (
        await buildBookingCheckinMap([{ id: "booking-1", status }])
      ).get("booking-1");

      expect([...(info?.checkedInAssetIds ?? [])]).toEqual([
        "asset-clips",
        "asset-drill",
      ]);
      // The pens' earlier return still dates the row.
      expect(info?.checkinDateByAsset.get("asset-pens")).toEqual(FIRST_AT);
    }
  );

  it("reads nothing more for finished bookings, which label every asset checked in", async () => {
    vitest.mocked(db.partialBookingCheckin.findMany).mockResolvedValue([
      {
        bookingId: "booking-done",
        assetIds: ["asset-pens"],
        checkinTimestamp: FIRST_AT,
      },
    ] as never);

    const map = await buildBookingCheckinMap([
      { id: "booking-done", status: BookingStatus.COMPLETE },
    ]);

    expect(
      map.get("booking-done")?.checkinDateByAsset.get("asset-pens")
    ).toEqual(FIRST_AT);
    expect(db.bookingAsset.findMany).not.toHaveBeenCalled();
  });
});
