import { describe, expect, it, vi } from "vitest";

import type { ExtendedPrismaClient } from "~/database/db.server";
import { computeCheckedOutByBookingBatch } from "./availability.server";
import type * as AvailabilityModule from "./availability.server";
import {
  getUnitsOutOnHolderBookingsByAsset,
  toStillOutBookingRows,
  unitsOutOnBookings,
} from "./quantity-breakdown.server";

// why: the still-out arithmetic per booking is pinned by the availability
// suites and `checked-out-batch-parity.test.ts`; here only which bookings
// count toward the person matters.
vi.mock("./availability.server", async (importOriginal) => ({
  ...(await importOriginal<typeof AvailabilityModule>()),
  computeCheckedOutByBookingBatch: vi.fn(),
}));

/** One booking slice as the loaders select it. */
function slice(
  bookingId: string,
  status: string,
  quantity: number,
  assetKitId: string | null = null
) {
  return {
    quantity,
    assetKitId,
    booking: { id: bookingId, status, name: `Booking ${bookingId}` },
  };
}

describe("toStillOutBookingRows", () => {
  it("passes RESERVED rows through as booked", () => {
    const rows = toStillOutBookingRows(
      [slice("r1", "RESERVED", 12)],
      new Map()
    );

    expect(rows).toEqual([slice("r1", "RESERVED", 12)]);
  });

  it("gives an active booking the units still out, not the units booked", () => {
    // 10 booked and sent out, 4 checked back in: 6 are still out.
    const rows = toStillOutBookingRows(
      [slice("b1", "ONGOING", 10)],
      new Map([["b1", { total: 6 }]])
    );

    expect(rows).toEqual([{ ...slice("b1", "ONGOING", 6), assetKitId: null }]);
  });

  it("collapses a booking's loose and kit slices into one line", () => {
    const rows = toStillOutBookingRows(
      [slice("b1", "OVERDUE", 5), slice("b1", "OVERDUE", 5, "ak1")],
      new Map([["b1", { total: 3 }]])
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: 3, assetKitId: null });
  });

  it("drops an active booking whose units have all come back", () => {
    const rows = toStillOutBookingRows(
      [slice("r1", "RESERVED", 2), slice("b1", "ONGOING", 10)],
      new Map([["b1", { total: 0 }]])
    );

    expect(rows.map((row) => row.booking.id)).toEqual(["r1"]);
  });

  it("builds an active booking's line from the booking alone, not from one of its slices", () => {
    // The kit slice is listed first, so a row copied from it would carry that
    // slice's id and departure stamp onto a line that stands for the booking.
    const kitSlice = {
      ...slice("b1", "ONGOING", 5, "ak1"),
      id: "slice-kit",
      checkedOutAt: new Date("2026-10-01T09:00:00Z"),
    };
    const looseSlice = { ...slice("b1", "ONGOING", 5), id: "slice-loose" };

    const rows = toStillOutBookingRows(
      [kitSlice, looseSlice],
      new Map([["b1", { total: 7 }]])
    );

    expect(rows).toEqual([
      { quantity: 7, assetKitId: null, booking: kitSlice.booking },
    ]);
  });
});

describe("unitsOutOnBookings", () => {
  const stillOut = new Map([
    ["mine-1", { total: 3 }],
    ["mine-2", { total: 2 }],
    ["someone-else", { total: 9 }],
  ]);

  it("adds up the units still out on the named bookings only", () => {
    expect(unitsOutOnBookings(stillOut, new Set(["mine-1", "mine-2"]))).toBe(5);
  });

  it("is zero for an asset on no active booking", () => {
    expect(unitsOutOnBookings(undefined, new Set(["mine-1"]))).toBe(0);
  });

  it("is zero when none of the asset's bookings are the person's", () => {
    expect(unitsOutOnBookings(stillOut, new Set(["other"]))).toBe(0);
  });
});

describe("getUnitsOutOnHolderBookingsByAsset", () => {
  it("counts only the units out on the person's own bookings, in their workspace", async () => {
    vi.mocked(computeCheckedOutByBookingBatch).mockResolvedValue(
      new Map([
        [
          "pens",
          new Map([
            ["sams-booking", { total: 4, standalone: 4 }],
            ["alexs-booking", { total: 6, standalone: 6 }],
          ]),
        ],
      ])
    );
    const findMany = vi.fn().mockResolvedValue([{ id: "sams-booking" }]);
    const db = { booking: { findMany } } as unknown as ExtendedPrismaClient;

    const units = await getUnitsOutOnHolderBookingsByAsset(db, {
      assets: [
        { id: "pens", type: "QUANTITY_TRACKED" },
        { id: "camera", type: "INDIVIDUAL" },
      ],
      organizationId: "org-1",
      holderUserId: "user-sam",
    });

    expect(units).toEqual(new Map([["pens", 4]]));
    expect(computeCheckedOutByBookingBatch).toHaveBeenCalledWith(
      db,
      ["pens"],
      "org-1"
    );
    expect(findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["sams-booking", "alexs-booking"] },
        organizationId: "org-1",
        custodianUserId: "user-sam",
      },
      select: { id: true },
    });
  });

  it("reads nothing for a page with no quantity-tracked asset", async () => {
    vi.mocked(computeCheckedOutByBookingBatch).mockClear();
    const db = {
      booking: { findMany: vi.fn() },
    } as unknown as ExtendedPrismaClient;

    const units = await getUnitsOutOnHolderBookingsByAsset(db, {
      assets: [{ id: "camera", type: "INDIVIDUAL" }],
      organizationId: "org-1",
      holderUserId: "user-sam",
    });

    expect(units.size).toBe(0);
    expect(computeCheckedOutByBookingBatch).not.toHaveBeenCalled();
  });
});
