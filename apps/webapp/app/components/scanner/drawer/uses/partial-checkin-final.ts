/**
 * Whether a scanner check-in finishes the booking.
 *
 * A check-in is final when it covers every asset still out AND every
 * quantity-tracked slice it touches gets all of its remaining units
 * accounted for (returned, consumed, lost or damaged). Returning 4 of 10
 * units checks the asset in partially: the booking stays open, so the drawer
 * must not offer the "completes the booking" early check-in dialog.
 *
 * @see {@link file://./partial-checkin-drawer.tsx} the caller
 */

/** The units an operator entered for one slice, as typed. */
export type EnteredDisposition = {
  primary: string;
  returned: string;
  lost: string;
  damaged: string;
};

/** Units the operator accounted for on one slice; blank and junk count 0. */
function unitsEntered(state: EnteredDisposition | undefined): number {
  if (!state) return 0;
  return [state.primary, state.returned, state.lost, state.damaged].reduce(
    (sum, value) => {
      const n = Number(value);
      return sum + (Number.isFinite(n) ? n : 0);
    },
    0
  );
}

/**
 * @param args.assetIdsForCheckin - Assets this check-in covers
 * @param args.remainingAssetCount - Assets the booking still has out
 * @param args.qtySliceIds - Quantity-tracked slices this check-in touches
 * @param args.dispositions - Entered units per slice id
 * @param args.remainingBySliceId - Units still out per slice id
 * @returns True when the check-in completes the booking
 */
export function isFinalScannerCheckin({
  assetIdsForCheckin,
  remainingAssetCount,
  qtySliceIds,
  dispositions,
  remainingBySliceId,
}: {
  assetIdsForCheckin: readonly string[];
  remainingAssetCount: number;
  qtySliceIds: Iterable<string>;
  dispositions: Record<string, EnteredDisposition | undefined>;
  remainingBySliceId: Record<string, { remaining: number } | undefined>;
}): boolean {
  if (remainingAssetCount <= 0) return false;
  if (assetIdsForCheckin.length !== remainingAssetCount) return false;
  for (const sliceId of qtySliceIds) {
    const remaining = remainingBySliceId[sliceId]?.remaining ?? 0;
    if (unitsEntered(dispositions[sliceId]) < remaining) return false;
  }
  return true;
}
