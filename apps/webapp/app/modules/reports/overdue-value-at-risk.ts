/**
 * Value at risk on an overdue booking: the value of what is still out.
 *
 * The Overdue Items report (R6) shows it per booking and sums it in its hero
 * KPI, so both read it from here.
 *
 * - A quantity-tracked slice is at risk for the units it still has out, from
 *   `computeUnitsStillOutBySlice`: what left (its checkout sessions, its
 *   `checkedOutAt` marker for the Check out button, and the stored
 *   `checkedOutQuantity`) minus what came back or was used up (the booking's
 *   RETURN / CONSUME / LOSS / DAMAGE logs). Units booked but never sent out
 *   are not at risk.
 * - An individual slice is at risk while it is out on this booking: its
 *   `checkedOutAt` is set and its `checkedInAt` is not. The slice markers are
 *   the record of that (see `.claude/rules/booking-checkout-is-recorded-per-slice.md`),
 *   never `Asset.status`, which is global.
 *
 * Pure: the caller reads the slices, the checkout sessions and the logs.
 *
 * @see {@link file://./helpers.server.ts} overdueItemsReport
 * @see {@link file://../booking/checkout-attribution.ts} computeUnitsStillOutBySlice
 */
import {
  checkoutSessionsToLogsByAsset,
  computeUnitsStillOutBySlice,
  type CheckoutSession,
} from "../booking/checkout-attribution";

/** One `BookingAsset` slice of the booking, with the asset it books. */
export type OverdueBookingSlice = {
  /** The `BookingAsset.id`. */
  id: string;
  /** Booked units on this slice. */
  quantity: number;
  /** `null` for a loose slice, the `AssetKit.id` for a kit-driven one. */
  assetKitId: string | null;
  /** When the slice was last sent out; `null` when it never went out. */
  checkedOutAt: Date | null;
  /** When the slice was fully checked back in; `null` while it is out. */
  checkedInAt: Date | null;
  /** Cumulative units sent out on the slice. */
  checkedOutQuantity: number | null;
  /**
   * `BookingAsset.sourceAllocation`. A converted slice counts only the units
   * its counter says left; absent reads as LEGACY.
   */
  sourceAllocation?: string | null;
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
 * @param args.checkoutSessions - The booking's `PartialBookingCheckout` rows
 * @param args.dispositionLogs - The booking's RETURN / CONSUME / LOSS / DAMAGE
 *   logs, summed per asset and slice tag
 * @returns The value of the units still out
 */
export function computeOverdueValueAtRisk({
  bookingAssets,
  checkoutSessions,
  dispositionLogs,
}: {
  bookingAssets: readonly OverdueBookingSlice[];
  checkoutSessions: readonly CheckoutSession[];
  dispositionLogs: readonly OverdueDispositionLog[];
}): number {
  let valueAtRisk = 0;

  const poolSlicesByAsset = new Map<string, OverdueBookingSlice[]>();
  for (const slice of bookingAssets) {
    if (slice.asset.type !== "QUANTITY_TRACKED") {
      const isOut = slice.checkedOutAt !== null && slice.checkedInAt === null;
      if (isOut) valueAtRisk += (slice.asset.valuation ?? 0) * slice.quantity;
      continue;
    }
    const slices = poolSlicesByAsset.get(slice.asset.id) ?? [];
    slices.push(slice);
    poolSlicesByAsset.set(slice.asset.id, slices);
  }
  if (poolSlicesByAsset.size === 0) return valueAtRisk;

  const claimsByAsset = checkoutSessionsToLogsByAsset(
    [...checkoutSessions],
    (assetId) => poolSlicesByAsset.has(assetId)
  );

  // One asset's slices per call: an untagged claim or log is a pool shared by
  // the slices it is handed, so two assets' slices together would share one.
  for (const [assetId, slices] of poolSlicesByAsset) {
    const stillOutBySlice = computeUnitsStillOutBySlice({
      slices,
      checkoutClaims: claimsByAsset.get(assetId) ?? [],
      dispositions: dispositionLogs.filter((log) => log.assetId === assetId),
    });
    for (const slice of slices) {
      valueAtRisk +=
        (slice.asset.valuation ?? 0) * (stillOutBySlice.get(slice.id) ?? 0);
    }
  }

  return valueAtRisk;
}
