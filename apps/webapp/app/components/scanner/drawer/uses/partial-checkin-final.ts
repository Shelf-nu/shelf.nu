/**
 * Scanner check-in quantities: how the drawer reads the units an operator
 * typed for a quantity-tracked slice, and whether a check-in finishes the
 * booking.
 *
 * A check-in is final when it covers every asset still out (each asset once,
 * however many slices it has on the booking) AND, for each
 * quantity-tracked one, the units entered across all of its slices account
 * for every unit it still has out (returned, consumed, lost or damaged).
 * Returning 4 of 10 units out, or the standalone units of an asset whose kit
 * slice is also out, checks in partially: the booking stays open, so the
 * drawer must not offer the "completes the booking" early check-in dialog.
 * Units still out are counted per asset as the server's completion rule
 * counts them, so units booked but never sent out never hold it open.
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

/** How a slice's asset is used up, which decides its input fields. */
type SliceConsumption = {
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
  consumptionType: SliceConsumption["consumptionType"]
): number {
  const parsed = parseDispositionState(state);
  const returnedUnused = consumptionType === "ONE_WAY" ? parsed.returned : 0;
  return parsed.primary + returnedUnused + parsed.lost + parsed.damaged;
}

/**
 * Units the operator is putting back on the shelf for one slice: Returned
 * (`primary`) on a two-way slice, the returned-unused field on a one-way one.
 * Only these units can go to a chosen return location; consumed, lost and
 * damaged units never move.
 *
 * @param state - The slice's typed fields
 * @param consumptionType - The slice's consumption type
 * @returns The returned units
 */
export function returnedUnitsEntered(
  state: EnteredDisposition | undefined,
  consumptionType: SliceConsumption["consumptionType"]
): number {
  const parsed = parseDispositionState(state);
  return consumptionType === "ONE_WAY" ? parsed.returned : parsed.primary;
}

/**
 * @param args.assetIdsForCheckin - Assets this check-in covers
 * @param args.assetIdsStillOut - Assets the booking still has out, each once
 * @param args.dispositions - Entered units per slice id
 * @param args.consumptionTypeBySliceId - Each quantity-tracked slice's
 *   consumption type
 * @param args.assetIdBySliceId - The asset of each slice on the booking
 * @param args.unitsOutByAssetId - Units each quantity-tracked asset still has
 *   out on the booking, across all of its slices
 * @returns True when the check-in completes the booking
 */
export function isFinalScannerCheckin({
  assetIdsForCheckin,
  assetIdsStillOut,
  dispositions,
  consumptionTypeBySliceId,
  assetIdBySliceId,
  unitsOutByAssetId,
}: {
  assetIdsForCheckin: readonly string[];
  assetIdsStillOut: readonly string[];
  dispositions: Record<string, EnteredDisposition | undefined>;
  consumptionTypeBySliceId: Record<string, SliceConsumption | undefined>;
  assetIdBySliceId: ReadonlyMap<string, string>;
  unitsOutByAssetId: Record<string, number>;
}): boolean {
  if (assetIdsStillOut.length === 0) return false;
  const covered = new Set(assetIdsForCheckin);
  if (!assetIdsStillOut.every((assetId) => covered.has(assetId))) return false;

  const enteredByAsset = new Map<string, number>();
  for (const [sliceId, assetId] of assetIdBySliceId) {
    const consumption = consumptionTypeBySliceId[sliceId];
    if (!consumption) continue;
    enteredByAsset.set(
      assetId,
      (enteredByAsset.get(assetId) ?? 0) +
        unitsEntered(dispositions[sliceId], consumption.consumptionType)
    );
  }

  for (const assetId of assetIdsStillOut) {
    const out = unitsOutByAssetId[assetId] ?? 0;
    if (out > 0 && (enteredByAsset.get(assetId) ?? 0) < out) return false;
  }
  return true;
}
