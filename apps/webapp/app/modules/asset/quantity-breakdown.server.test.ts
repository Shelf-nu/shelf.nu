import { describe, expect, it, vi } from "vitest";

import type { ExtendedPrismaClient } from "~/database/db.server";
import { Logger } from "~/utils/logger";
import {
  attachUnitsOutOnHolderBookings,
  getUnitsOutOnHolderBookingsByAsset,
  toStillOutBookingRows,
  unitsOutOnBookings,
} from "./quantity-breakdown.server";

// why: the logger ships errors to Sentry; the fallback test asserts it is called
vi.mock("~/utils/logger", () => ({ Logger: { error: vi.fn() } }));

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

/** An active booking in the fake database. */
type FakeBooking = {
  id: string;
  organizationId: string;
  custodianUserId: string;
};

/** One booking slice in the fake database: `out` units went out on it. */
type FakeSlice = { bookingId: string; assetId: string; out: number };

/**
 * An in-memory database for the reads behind the Assets tab's booking units.
 * Each read honours the filters it is given, so a booking in another
 * workspace or held by someone else really is left out, and the real
 * still-out arithmetic in `computeCheckedOutByBookingBatch` runs on top.
 *
 * @param fixture.bookings - The ONGOING bookings
 * @param fixture.slices - Their checked-out slices
 * @param fixture.returned - Units already back, per booking and asset
 */
function fakeDb({
  bookings,
  slices,
  returned = [],
}: {
  bookings: FakeBooking[];
  slices: FakeSlice[];
  returned?: Array<{ bookingId: string; assetId: string; quantity: number }>;
}) {
  const bookingById = new Map(bookings.map((b) => [b.id, b]));
  return {
    bookingAsset: {
      findMany: vi.fn(
        ({
          where,
        }: {
          where: {
            assetId: { in: string[] };
            booking: { organizationId: string };
          };
        }) =>
          slices
            .filter(
              (s) =>
                where.assetId.in.includes(s.assetId) &&
                bookingById.get(s.bookingId)?.organizationId ===
                  where.booking.organizationId
            )
            .map((s, i) => ({
              id: `slice-${i}`,
              assetId: s.assetId,
              bookingId: s.bookingId,
              quantity: s.out,
              assetKitId: null,
              checkedOutAt: new Date("2026-12-01T09:00:00Z"),
              checkedOutQuantity: s.out,
              sourceAllocation: "LEGACY",
              booking: { from: null, to: null, status: "ONGOING" },
            }))
      ),
    },
    partialBookingCheckout: { findMany: vi.fn(() => []) },
    consumptionLog: {
      findMany: vi.fn(() =>
        returned.map((r) => ({
          ...r,
          bookingAssetId: null,
          category: "RETURN",
        }))
      ),
    },
    bookingDispositionShare: { findMany: vi.fn(() => []) },
    booking: {
      findMany: vi.fn(
        ({
          where,
        }: {
          where: {
            id: { in: string[] };
            organizationId: string;
            custodianUserId: string;
          };
        }) =>
          bookings
            .filter(
              (b) =>
                where.id.in.includes(b.id) &&
                b.organizationId === where.organizationId &&
                b.custodianUserId === where.custodianUserId
            )
            .map((b) => ({ id: b.id }))
      ),
    },
  } as unknown as ExtendedPrismaClient;
}

const SAMS_BOOKING = {
  id: "sams-booking",
  organizationId: "org-1",
  custodianUserId: "user-sam",
};
const ALEXS_BOOKING = {
  id: "alexs-booking",
  organizationId: "org-1",
  custodianUserId: "user-alex",
};

describe("getUnitsOutOnHolderBookingsByAsset", () => {
  it("counts the units still out on the person's own bookings only", async () => {
    // 6 pens went out on Sam's booking and 2 came back; Alex has 5 out.
    const db = fakeDb({
      bookings: [SAMS_BOOKING, ALEXS_BOOKING],
      slices: [
        { bookingId: "sams-booking", assetId: "pens", out: 6 },
        { bookingId: "alexs-booking", assetId: "pens", out: 5 },
      ],
      returned: [{ bookingId: "sams-booking", assetId: "pens", quantity: 2 }],
    });

    const units = await getUnitsOutOnHolderBookingsByAsset(db, {
      assets: [
        { id: "pens", type: "QUANTITY_TRACKED" },
        { id: "camera", type: "INDIVIDUAL" },
      ],
      organizationId: "org-1",
      holderUserId: "user-sam",
    });

    expect(units).toEqual(new Map([["pens", 4]]));
  });

  it("ignores the person's bookings in another workspace", async () => {
    const db = fakeDb({
      bookings: [{ ...SAMS_BOOKING, organizationId: "org-2" }],
      slices: [{ bookingId: "sams-booking", assetId: "pens", out: 6 }],
    });

    const units = await getUnitsOutOnHolderBookingsByAsset(db, {
      assets: [{ id: "pens", type: "QUANTITY_TRACKED" }],
      organizationId: "org-1",
      holderUserId: "user-sam",
    });

    expect(units.size).toBe(0);
  });

  it("reads nothing for a page with no quantity-tracked asset", async () => {
    const db = fakeDb({ bookings: [], slices: [] });

    const units = await getUnitsOutOnHolderBookingsByAsset(db, {
      assets: [{ id: "camera", type: "INDIVIDUAL" }],
      organizationId: "org-1",
      holderUserId: "user-sam",
    });

    expect(units.size).toBe(0);
    expect(db.bookingAsset.findMany).not.toHaveBeenCalled();
  });
});

describe("attachUnitsOutOnHolderBookings", () => {
  it("puts the person's booked units on each row that has some", async () => {
    const db = fakeDb({
      bookings: [SAMS_BOOKING],
      slices: [{ bookingId: "sams-booking", assetId: "pens", out: 5 }],
    });
    const rows = [
      { id: "pens", type: "QUANTITY_TRACKED" },
      { id: "tape", type: "QUANTITY_TRACKED" },
    ];

    await attachUnitsOutOnHolderBookings(db, {
      assets: rows,
      organizationId: "org-1",
      holderUserId: "user-sam",
    });

    expect(rows).toEqual([
      { id: "pens", type: "QUANTITY_TRACKED", unitsOutOnHolderBookings: 5 },
      { id: "tape", type: "QUANTITY_TRACKED" },
    ]);
  });

  it("logs a failed read and leaves the rows as they were", async () => {
    const db = fakeDb({ bookings: [], slices: [] });
    vi.mocked(db.bookingAsset.findMany).mockRejectedValueOnce(
      new Error("connection lost")
    );
    const rows = [{ id: "pens", type: "QUANTITY_TRACKED" }];

    await expect(
      attachUnitsOutOnHolderBookings(db, {
        assets: rows,
        organizationId: "org-1",
        holderUserId: "user-sam",
      })
    ).resolves.toBeUndefined();

    expect(rows).toEqual([{ id: "pens", type: "QUANTITY_TRACKED" }]);
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });
});
