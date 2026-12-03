/**
 * Value at risk on an overdue booking: the value of what has not come back.
 *
 * The Overdue Items report (R6) shows it per booking and sums it in its hero
 * KPI, so both read it from here.
 *
 * - A quantity-tracked slice is at risk for its booked units minus the units
 *   already returned, consumed, lost or damaged against it. Those units are
 *   attributed to the booking's slices of the asset with
 *   `attributeDispositionsByBookingAsset`, the rule every booking surface
 *   uses: a log that names its slice counts there, one that names only the
 *   asset fills the loose slice first, then the kit slices.
 * - An individual asset is at risk in full until it is checked in, which a
 *   partial check-in records by listing its id.
 *
 * Pure: the caller reads the slices, the checked-in ids and the logs.
 *
 * @see {@link file://./helpers.server.ts} overdueItemsReport
 * @see {@link file://../booking/checkout-attribution.ts} attributeDispositionsByBookingAsset
 */
import { attributeDispositionsByBookingAsset } from "../booking/checkout-attribution";

/** One `BookingAsset` slice of the booking, with the asset it books. */
export type OverdueBookingSlice = {
  /** The `BookingAsset.id`. */
  id: string;
  /** Booked units on this slice. */
  quantity: number;
  /** `null` for a loose slice, the `AssetKit.id` for a kit-driven one. */
  assetKitId: string | null;
  asset: {
    id: string;
    type: string;
    /** Value of one unit; `null` counts as 0. */
    valuation: number | null;
  };
};

/** A disposition log on the booking: units of an asset that came back or were used up. */
export type OverdueDispositionLog = {
  assetId: string;
  /** The slice the log names, or `null` when it names only the asset. */
  bookingAssetId: string | null;
  quantity: number;
};

/**
 * The value at risk on one overdue booking.
 *
 * @param args.bookingAssets - The booking's slices
 * @param args.checkedInAssetIds - Ids of individual assets already checked in
 * @param args.dispositionLogs - The booking's RETURN / CONSUME / LOSS / DAMAGE
 *   logs, summed per asset and slice tag
 * @returns The value of the units still out
 */
export function computeOverdueValueAtRisk({
  bookingAssets,
  checkedInAssetIds,
  dispositionLogs,
}: {
  bookingAssets: readonly OverdueBookingSlice[];
  checkedInAssetIds: ReadonlySet<string>;
  dispositionLogs: readonly OverdueDispositionLog[];
}): number {
  let valueAtRisk = 0;

  const poolSlicesByAsset = new Map<string, OverdueBookingSlice[]>();
  for (const slice of bookingAssets) {
    if (slice.asset.type !== "QUANTITY_TRACKED") {
      if (!checkedInAssetIds.has(slice.asset.id)) {
        valueAtRisk += (slice.asset.valuation ?? 0) * slice.quantity;
      }
      continue;
    }
    const slices = poolSlicesByAsset.get(slice.asset.id) ?? [];
    slices.push(slice);
    poolSlicesByAsset.set(slice.asset.id, slices);
  }

  // One asset's slices per call: an untagged log is a pool shared by the
  // slices it is handed, so two assets' slices together would share one.
  for (const [assetId, slices] of poolSlicesByAsset) {
    const backBySlice = attributeDispositionsByBookingAsset({
      bookingAssetRows: slices,
      consumptionLogs: dispositionLogs.filter((log) => log.assetId === assetId),
    });
    for (const slice of slices) {
      const unitsOut = Math.max(
        0,
        slice.quantity - (backBySlice.get(slice.id) ?? 0)
      );
      valueAtRisk += (slice.asset.valuation ?? 0) * unitsOut;
    }
  }

  return valueAtRisk;
}
