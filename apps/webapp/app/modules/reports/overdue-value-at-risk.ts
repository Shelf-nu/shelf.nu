/**
 * Value at risk on an overdue booking: the value of what is still out.
 *
 * The Overdue Items report (R6) shows it per booking and sums it in its hero
 * KPI, so both read it from here. Its asset counts (the row's Assets column
 * and the Assets Outstanding KPI) read the same units still out: a slice is
 * settled only once every unit it sent is accounted for.
 *
 * - A quantity-tracked slice is at risk for the units it still has out, from
 *   `computeUnitsStillOutBySlice`: what left (its checkout sessions, its
 *   `checkedOutAt` marker for the Check out button, and the stored
 *   `checkedOutQuantity`) minus what came back or was used up (the booking's
 *   RETURN / CONSUME / LOSS / DAMAGE logs). Units booked but never sent out
 *   are not at risk.
 * - An individual slice is at risk while it is out on this booking, by the
 *   test the booking's completion gate uses (`makeIsIndividualSliceOutstanding`):
 *   it left, and no return answers its latest departure. The slice markers and
 *   the booking's sessions are the record of that (see
 *   `.claude/rules/booking-checkout-is-recorded-per-slice.md`), never
 *   `Asset.status`, which is global.
 *
 * Pure: the caller reads the slices, the checkout sessions and the logs.
 *
 * @see {@link file://./helpers.server.ts} overdueItemsReport
 * @see {@link file://../booking/checkout-attribution.ts} computeUnitsStillOutBySlice
 */
import {
  checkoutSessionsToLogsByAsset,
  computeDepartedUnitsBySlice,
  computeUnitsStillOutBySlice,
  type CheckoutSession,
} from "../booking/checkout-attribution";
import { makeIsIndividualSliceOutstanding } from "../booking/slice-return";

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

/** A progressive checkout session, with when it ran. */
export type OverdueCheckoutSession = CheckoutSession & {
  checkoutTimestamp?: Date | null;
};

/** A progressive check-in session: which assets it reconciled, and when. */
export type OverdueCheckinSession = {
  assetIds: string[];
  checkinTimestamp: Date | null;
};

/** A disposition log on the booking: units of an asset that came back or were used up. */
export type OverdueDispositionLog = {
  assetId: string;
  /** The slice the log names, or `null` when it names only the asset. */
  bookingAssetId: string | null;
  quantity: number;
};

/** What one overdue booking still has out, read from its slices. */
export type OverdueBookingSummary = {
  /** The value of the units still out. */
  valueAtRisk: number;
  /**
   * Slices not settled: those with a unit still out, and those that never
   * left. The booking is overdue, so a slice it never sent out is still owed.
   */
  slicesOutstanding: number;
  /**
   * Slices fully settled: every unit sent out was returned, consumed, lost or
   * damaged, or the slice carries its checked-in marker.
   */
  slicesBack: number;
};

/**
 * What one overdue booking still has out: the value at risk, and how many of
 * its slices are outstanding or settled. The two counts add up to its slices.
 *
 * Both counts read the same units still out as the value, so a pool slice
 * with some units back stays outstanding until its last unit is accounted
 * for. A slice that never left is outstanding but worth nothing at risk: no
 * unit of it is off the shelf. A slice stamped checked in is settled even
 * when its checkout marker is empty: older bookings can carry the return
 * marker alone.
 *
 * @param args.bookingAssets - The booking's slices
 * @param args.checkoutSessions - The booking's `PartialBookingCheckout` rows
 * @param args.checkinSessions - The booking's `PartialBookingCheckin` rows
 * @param args.dispositionLogs - The booking's RETURN / CONSUME / LOSS / DAMAGE
 *   logs, summed per asset and slice tag
 * @returns The value still out and the slice counts
 */
export function summariseOverdueBooking({
  bookingAssets,
  checkoutSessions,
  checkinSessions,
  dispositionLogs,
}: {
  bookingAssets: readonly OverdueBookingSlice[];
  checkoutSessions: readonly OverdueCheckoutSession[];
  checkinSessions: readonly OverdueCheckinSession[];
  dispositionLogs: readonly OverdueDispositionLog[];
}): OverdueBookingSummary {
  const summary: OverdueBookingSummary = {
    valueAtRisk: 0,
    slicesOutstanding: 0,
    slicesBack: 0,
  };

  const isIndividualSliceOut = makeIsIndividualSliceOutstanding({
    checkinSessions: [...checkinSessions],
    checkoutSessions: checkoutSessions.map((session) => ({
      assetIds: session.assetIds,
      checkoutTimestamp: session.checkoutTimestamp ?? null,
    })),
  });

  const poolSlicesByAsset = new Map<string, OverdueBookingSlice[]>();
  for (const slice of bookingAssets) {
    if (slice.asset.type !== "QUANTITY_TRACKED") {
      // The slice markers are this booking's record; Asset.status is global.
      const isOut = isIndividualSliceOut({
        assetId: slice.asset.id,
        checkedOutAt: slice.checkedOutAt,
        checkedInAt: slice.checkedInAt,
      });
      // Not out, and it left or carries a return marker: settled. Neither
      // marker means it never left, and the overdue booking still owes it.
      const isBack =
        !isOut && (slice.checkedOutAt !== null || slice.checkedInAt !== null);
      if (isOut) {
        summary.valueAtRisk += (slice.asset.valuation ?? 0) * slice.quantity;
      }
      if (isBack) summary.slicesBack += 1;
      else summary.slicesOutstanding += 1;
      continue;
    }
    const slices = poolSlicesByAsset.get(slice.asset.id) ?? [];
    slices.push(slice);
    poolSlicesByAsset.set(slice.asset.id, slices);
  }
  if (poolSlicesByAsset.size === 0) return summary;

  const claimsByAsset = checkoutSessionsToLogsByAsset(
    [...checkoutSessions],
    (assetId) => poolSlicesByAsset.has(assetId)
  );

  // One asset's slices per call: an untagged claim or log is a pool shared by
  // the slices it is handed, so two assets' slices together would share one.
  for (const [assetId, slices] of poolSlicesByAsset) {
    const checkoutClaims = claimsByAsset.get(assetId) ?? [];
    const departedBySlice = computeDepartedUnitsBySlice({
      slices,
      checkoutClaims,
    });
    const stillOutBySlice = computeUnitsStillOutBySlice({
      slices,
      checkoutClaims,
      dispositions: dispositionLogs.filter((log) => log.assetId === assetId),
      departedBySlice,
    });
    for (const slice of slices) {
      const stillOut = stillOutBySlice.get(slice.id) ?? 0;
      summary.valueAtRisk += (slice.asset.valuation ?? 0) * stillOut;
      const departed = departedBySlice.get(slice.id) ?? 0;
      const isBack =
        stillOut === 0 && (departed > 0 || slice.checkedInAt !== null);
      if (isBack) summary.slicesBack += 1;
      else summary.slicesOutstanding += 1;
    }
  }

  return summary;
}

/**
 * The value at risk on one overdue booking, for a caller that needs only the
 * value. The Overdue Items report reads `summariseOverdueBooking`.
 *
 * @param args - See `summariseOverdueBooking`
 * @returns The value of the units still out
 */
export function computeOverdueValueAtRisk(
  args: Parameters<typeof summariseOverdueBooking>[0]
): number {
  return summariseOverdueBooking(args).valueAtRisk;
}
