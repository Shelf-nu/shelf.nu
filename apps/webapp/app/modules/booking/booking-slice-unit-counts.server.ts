/**
 * Booking Slice Unit Counts
 *
 * Counts, for every quantity-tracked `BookingAsset` slice on a booking, how
 * many of its booked units have been checked out and how many have been
 * returned, consumed, lost or damaged. The booking overview renders these on
 * its rows and sorts on them, and the mobile booking detail orders its assets
 * by them, so both read them from here and never count a slice differently.
 *
 * Pure: the caller reads the slices, the disposition logs and the check-out
 * sessions, and keeps control of its own queries.
 *
 * @see {@link file://./checkout-attribution.ts} the session parser and the greedy attributor
 * @see {@link file://./service.server.ts} attributeCategorizedDispositionsByBookingAsset
 * @see {@link file://../../routes/_layout+/bookings.$bookingId.overview.tsx}
 * @see {@link file://../../routes/api+/mobile+/bookings.$bookingId.ts}
 */
import { resolveSentUnits } from "./checkin-receipt";
import {
  attributeDispositionsByBookingAsset,
  BOOKING_DISPOSITION_CATEGORIES,
  checkoutSessionsToLogsByAsset,
  type CheckoutSession,
} from "./checkout-attribution";
import {
  attributeCategorizedDispositionsByBookingAsset,
  type DispositionCategoryBreakdown,
} from "./service.server";

// Defined in the pure attribution module so readers that must not load the
// booking service (it would close an import cycle) can share it.
export { BOOKING_DISPOSITION_CATEGORIES } from "./checkout-attribution";

/** One of {@link BOOKING_DISPOSITION_CATEGORIES}. */
type BookingDispositionCategory =
  (typeof BOOKING_DISPOSITION_CATEGORIES)[number];

/** Narrows a `ConsumptionLog` category to the ones a disposition counts. */
function isBookingDispositionCategory(
  category: string
): category is BookingDispositionCategory {
  return (BOOKING_DISPOSITION_CATEGORIES as readonly string[]).includes(
    category
  );
}

/** One slice of a quantity-tracked asset on the booking. */
export type QtyBookingAssetRow = {
  /** The `BookingAsset.id`. */
  id: string;
  /** Units booked on this slice. */
  quantity: number;
  /** `null` for the standalone slice, the `AssetKit.id` for a kit-driven one. */
  assetKitId: string | null;
  /** When the slice last went out; `null` when it never did. */
  checkedOutAt: Date | string | null;
  /** Cumulative units the slice has sent out. */
  checkedOutQuantity: number | null;
};

/** A `ConsumptionLog` row recorded against the booking. */
export type BookingDispositionLog = {
  assetId: string;
  /** The slice the log names, or `null` when it names only the asset. */
  bookingAssetId: string | null;
  category: string;
  quantity: number;
};

/** Per-slice unit counts, keyed by `BookingAsset.id`. */
export type BookingSliceUnitCounts = {
  /** Units each slice has checked out. */
  checkedOutByBookingAsset: Map<string, number>;
  /** Units each slice has had returned, consumed, lost or damaged. */
  dispositionedByBookingAsset: Map<string, number>;
  /** The same dispositioned units, split by category. */
  breakdownByBookingAsset: Map<string, DispositionCategoryBreakdown>;
};

/**
 * Drops the units of a slice's earlier trips from its disposition breakdown.
 *
 * A slice sends out more units than it booked only by going out again after
 * units came back, so every unit sent past the booked quantity was settled on
 * an earlier trip. Leaving those settlements in would count the slice back
 * while its units are out again, and count more units back than it booked.
 *
 * The logs carry no trip, so the earlier trips' units come off the returns
 * first: a slice goes out again with units that came back. A unit consumed,
 * lost or damaged on an earlier trip only comes off once the returns are used
 * up.
 *
 * Exact when the current trip sent the whole slice. When it sent only part of
 * it, the units sent past the booked quantity undercount the earlier trips, so
 * some of their returns stay in and read as back on this trip. The units still
 * out (sent minus dispositioned) stay exact either way; the logs carry no trip
 * to tell the two apart.
 *
 * @param breakdown - The slice's dispositions over every trip
 * @param earlierTripUnits - Units the slice sent past its booked quantity
 * @returns The dispositions of the slice's current trip
 */
function withoutEarlierTrips(
  breakdown: DispositionCategoryBreakdown,
  earlierTripUnits: number
): DispositionCategoryBreakdown {
  const current = { ...breakdown };
  let remaining = earlierTripUnits;
  for (const field of ["returned", "consumed", "lost", "damaged"] as const) {
    const drop = Math.min(current[field], remaining);
    current[field] -= drop;
    remaining -= drop;
  }
  return current;
}

/**
 * Counts the checked-out and dispositioned units of every quantity-tracked
 * slice on a booking.
 *
 * A slice's checked-out units are the larger of what its check-out sessions
 * put on it and what its own markers say left (`resolveSentUnits`): the Check
 * out button stamps the markers and writes no session. Both add up every trip
 * the slice makes, so the count is capped at the slice's booked units, and the
 * units sent past it come off its dispositions: they were settled on an earlier
 * trip, and only the current trip's units count as back.
 *
 * A log or session entry that names its slice lands on that slice. One that
 * names only the asset is spread across the asset's slices, standalone first.
 * A check-out entry fills each slice up to its booked quantity; a disposition
 * fills it up to the larger of that and the units it sent over every trip,
 * since the earlier trips only come off afterwards. Dispositions are spread
 * across all four
 * categories at once, because the slices' capacity is shared between them: a
 * pass per category would refill every slice for each category.
 *
 * Only assets in `bookingAssetRowsByAsset` are counted; sessions and logs for
 * any other asset are ignored. Every slice in the map gets an entry in each
 * result, zero when nothing names it.
 *
 * @param args.bookingAssetRowsByAsset - Each quantity-tracked asset's slices on
 *   the booking, keyed by asset id.
 * @param args.dispositionLogs - The booking's disposition logs for those
 *   assets.
 * @param args.checkoutSessions - The booking's `PartialBookingCheckout` rows.
 * @returns The per-slice counts, keyed by `BookingAsset.id`.
 */
export function computeBookingSliceUnitCounts({
  bookingAssetRowsByAsset,
  dispositionLogs,
  checkoutSessions,
}: {
  bookingAssetRowsByAsset: ReadonlyMap<string, QtyBookingAssetRow[]>;
  dispositionLogs: BookingDispositionLog[];
  checkoutSessions: CheckoutSession[];
}): BookingSliceUnitCounts {
  const logsByAsset = new Map<
    string,
    Array<{
      bookingAssetId: string | null;
      category: BookingDispositionCategory;
      quantity: number;
    }>
  >();
  for (const log of dispositionLogs) {
    if (!isBookingDispositionCategory(log.category)) continue;
    const logs = logsByAsset.get(log.assetId) ?? [];
    logs.push({
      bookingAssetId: log.bookingAssetId ?? null,
      category: log.category,
      quantity: log.quantity,
    });
    logsByAsset.set(log.assetId, logs);
  }

  // Parsed through the shared positional reader, so a session entry tagged with
  // its slice lands on it and an untagged one is spread.
  const checkoutLogsByAsset = checkoutSessionsToLogsByAsset(
    checkoutSessions,
    (assetId) => bookingAssetRowsByAsset.has(assetId)
  );

  const checkedOutByBookingAsset = new Map<string, number>();
  const dispositionedByBookingAsset = new Map<string, number>();
  const breakdownByBookingAsset = new Map<
    string,
    DispositionCategoryBreakdown
  >();

  // One asset's slices per call: an untagged entry is a single pool across the
  // rows it is handed, so two assets' rows together would share one pool.
  for (const [assetId, rows] of bookingAssetRowsByAsset) {
    const checkedOut = attributeDispositionsByBookingAsset({
      bookingAssetRows: rows,
      consumptionLogs: checkoutLogsByAsset.get(assetId) ?? [],
    });
    // The Check out button writes no session, so a slice it sent out is
    // counted from its own markers. Sessions still place untagged scans on
    // the slices; whichever record says more units left wins. Both add up
    // every trip the slice makes.
    const sentByRow = new Map(
      rows.map((row) => [
        row.id,
        Math.max(
          checkedOut.get(row.id) ?? 0,
          resolveSentUnits({
            quantity: row.quantity,
            checkedOutAt: row.checkedOutAt ? new Date(row.checkedOutAt) : null,
            checkedOutQuantity: row.checkedOutQuantity,
          })
        ),
      ])
    );
    // Dispositions are placed over every trip before the earlier trips come
    // off, so a slice has room for every unit it sent, not only its booked
    // units. Otherwise an untagged log finds the room taken by tagged logs of
    // a later trip and is dropped.
    const breakdowns = attributeCategorizedDispositionsByBookingAsset({
      bookingAssetRows: rows.map((row) => ({
        ...row,
        quantity: Math.max(row.quantity, sentByRow.get(row.id) ?? 0),
      })),
      consumptionLogs: logsByAsset.get(assetId) ?? [],
    });

    for (const row of rows) {
      const sent = sentByRow.get(row.id) ?? 0;
      // How far through the booking the slice is, so never past its booked
      // units.
      checkedOutByBookingAsset.set(row.id, Math.min(row.quantity, sent));

      const breakdown = withoutEarlierTrips(
        breakdowns.get(row.id) ?? {
          returned: 0,
          consumed: 0,
          lost: 0,
          damaged: 0,
        },
        Math.max(0, sent - row.quantity)
      );
      breakdownByBookingAsset.set(row.id, breakdown);
      dispositionedByBookingAsset.set(
        row.id,
        breakdown.returned +
          breakdown.consumed +
          breakdown.lost +
          breakdown.damaged
      );
    }
  }

  return {
    checkedOutByBookingAsset,
    dispositionedByBookingAsset,
    breakdownByBookingAsset,
  };
}
