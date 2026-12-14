/**
 * Scanner check-in quantities: how the drawer reads the units an operator
 * typed for a quantity-tracked slice, and whether a check-in finishes the
 * booking.
 *
 * A check-in is final when it covers every asset still out AND every
 * quantity-tracked slice of those assets gets all of its units still out
 * accounted for (returned, consumed, lost or damaged), scanned or not.
 * Returning 4 of 10 units, or the standalone units of an asset whose kit
 * slice is still out, checks in partially: the booking stays open, so the
 * drawer must not offer the "completes the booking" early check-in dialog.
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

/**
 * Reads a slice's typed units as numbers; blank and unreadable fields are 0.
 * The drawer's blockers, its submit payload and {@link isFinalScannerCheckin}
 * all read input through this, so they never disagree about a value.
 *
 * @param state - The slice's typed fields
 * @returns The four fields as numbers
 */
export function parseDispositionState(state: EnteredDisposition | undefined) {
  const primary = Number(state?.primary ?? "");
  const returned = Number(state?.returned ?? "");
  const lost = Number(state?.lost ?? "");
  const damaged = Number(state?.damaged ?? "");
  return {
    primary: Number.isFinite(primary) ? primary : 0,
    returned: Number.isFinite(returned) ? returned : 0,
    lost: Number.isFinite(lost) ? lost : 0,
    damaged: Number.isFinite(damaged) ? damaged : 0,
  };
}

/** A slice's units still out, as the loader reports them. */
type SliceRemaining = {
  remaining: number;
  consumptionType: "ONE_WAY" | "TWO_WAY" | null;
};

/**
 * Units the operator accounted for on one slice. `primary` is Returned on a
 * two-way slice and Consumed on a one-way one; only a one-way slice also has
 * a returned-unused field, so a two-way slice's `returned` never counts (the
 * submit payload ignores it too).
 */
function unitsEntered(
  state: EnteredDisposition | undefined,
  consumptionType: SliceRemaining["consumptionType"]
): number {
  const parsed = parseDispositionState(state);
  const returnedUnused = consumptionType === "ONE_WAY" ? parsed.returned : 0;
  return parsed.primary + returnedUnused + parsed.lost + parsed.damaged;
}

/**
 * @param args.assetIdsForCheckin - Assets this check-in covers
 * @param args.remainingAssetCount - Assets the booking still has out
 * @param args.dispositions - Entered units per slice id
 * @param args.remainingBySliceId - The booking's quantity-tracked slices with
 *   their units still out; a slice the scan did not touch has no entered
 *   units, so it keeps the check-in partial while it has any
 * @param args.assetIdBySliceId - The asset of each slice; only slices of
 *   assets in `assetIdsForCheckin` are judged
 * @returns True when the check-in completes the booking
 */
export function isFinalScannerCheckin({
  assetIdsForCheckin,
  remainingAssetCount,
  dispositions,
  remainingBySliceId,
  assetIdBySliceId,
}: {
  assetIdsForCheckin: readonly string[];
  remainingAssetCount: number;
  dispositions: Record<string, EnteredDisposition | undefined>;
  remainingBySliceId: Record<string, SliceRemaining | undefined>;
  assetIdBySliceId: ReadonlyMap<string, string>;
}): boolean {
  if (remainingAssetCount <= 0) return false;
  if (assetIdsForCheckin.length !== remainingAssetCount) return false;
  const covered = new Set(assetIdsForCheckin);
  for (const [sliceId, info] of Object.entries(remainingBySliceId)) {
    if (!info || info.remaining <= 0) continue;
    const assetId = assetIdBySliceId.get(sliceId);
    if (!assetId || !covered.has(assetId)) continue;
    if (
      unitsEntered(dispositions[sliceId], info.consumptionType) < info.remaining
    ) {
      return false;
    }
  }
  return true;
}
