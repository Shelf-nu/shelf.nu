/**
 * Placement reconciliation on stock decrease.
 *
 * The quantitative-assets PRD makes `Asset.quantity` canonical and models
 * Location / Kit / Custody / Booking as **orthogonal claims** over those units,
 * each carrying its own `sum <= Asset.quantity` invariant. Claims may overlap:
 * Johnny holding 30 of Office 1's pens means `AssetLocation = 100` AND
 * `Custody = 30`, not 100 and 70, because custody describes responsibility
 * rather than physical relocation.
 *
 * Consumption is not another claim. It **destroys units**, lowering the very
 * total every claim is measured against. So a consume can push a previously
 * valid placement sum above `Asset.quantity`, breaking the PRD's own invariant.
 *
 * Nothing catches this today. `asset_location_sum_within_total` is
 * `AFTER INSERT OR UPDATE OR DELETE ON "AssetLocation"`, so it never fires on an
 * `Asset` write, and `assertAssetQuantityNotBelowReservations` queries custody /
 * assetKit / bookingAsset / consumptionLog — not assetLocation. The drift is
 * therefore silent until a later, legitimate placement edit trips the
 * constraint and is refused.
 *
 * ## Why unplaced absorbs first, and why that needs no code
 *
 * "Unplaced" is not a stored row — it is the residual
 * `Asset.quantity - SUM(AssetLocation.quantity WHERE assetKitId IS NULL)`.
 * While a residual remains, lowering the total simply shrinks it, no placement
 * write required, and nothing is asserted about any location. That is also the
 * honest default: reducing a placement claims "this room now holds N fewer",
 * which may be false, whereas shrinking the residual claims nothing new.
 *
 * This module therefore only engages once the residual is exhausted.
 *
 * @see {@link file://./service.server.ts} `releaseQuantity` (custody consume)
 * @see {@link file://../booking/service.server.ts} check-in consume / loss / damage
 * @see {@link file://../../../../packages/database/prisma/migrations/20260519143054_add_asset_location_pivot/migration.sql}
 */

import type { Prisma } from "@prisma/client";

import type { ErrorLabel } from "~/utils/error";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { overlapByLocation } from "./placed-units";

const label: ErrorLabel = "Assets";

/**
 * Minimal client surface this module reads through — the `assetLocation`
 * delegate only. A `Pick` so both the root `db` client and an interactive
 * transaction client satisfy it without a cast, letting callers thread their
 * active `tx` straight in (the reconcile MUST commit with the stock decrease).
 */
export type PlacementReconcileTxClient = {
  assetLocation: {
    findMany: (
      args: Prisma.AssetLocationFindManyArgs
    ) => Promise<Array<{ id: string; locationId: string; quantity: number }>>;
    update: (args: Prisma.AssetLocationUpdateArgs) => Promise<unknown>;
    delete: (args: Prisma.AssetLocationDeleteArgs) => Promise<unknown>;
  };
};

/** Units taken off one manual placement. */
export type PlacementReduction = {
  locationId: string;
  reducedBy: number;
  /**
   * The kit membership (`AssetKit.id`) whose destroyed units this reduction
   * took off, when the kit step made it.
   */
  assetKitId?: string;
};

/** What {@link reconcileManualPlacementsForStockDecrease} did, for the caller's audit trail. */
export type PlacementReconcileResult =
  | {
      /** Placement sum already fitted under the new total. Nothing written. */
      outcome: "within_total";
    }
  | ({
      /**
       * One placement was lowered: a recorded source, the placement at a
       * kit's location, or the only manual placement.
       */
      outcome: "reduced";
      /**
       * Reductions made by the recorded-source and kit steps before the only
       * placement was lowered. Present only when there were any.
       */
      alsoReduced?: PlacementReduction[];
    } & PlacementReduction)
  | {
      /**
       * Several manual placements and no residual left, so which location lost
       * the units is genuinely unknown. Deliberately not guessed, see
       * {@link reconcileManualPlacementsForStockDecrease}.
       */
      outcome: "ambiguous";
      /** How far the placement sum still exceeds the total. */
      deficit: number;
      /** The placements in contention, for the caller's message / telemetry. */
      locationIds: string[];
      /**
       * Reductions the recorded-source and kit steps made before the excess
       * was found ambiguous. Present only when there were any.
       */
      alsoReduced?: PlacementReduction[];
    };

/** Destroyed units per kit membership (`AssetKit.id`) they left through. */
export type DestroyedKitUnits = { assetKitId: string; quantity: number };

/**
 * The kit slices a stock decrease destroyed units out of, with the total
 * before the decrease. Both or neither: the kit step only runs when the
 * manual placements fitted `previousTotal`.
 */
type KitSlicesArgs =
  | { kitSlices?: undefined; previousTotal?: undefined }
  | { kitSlices: DestroyedKitUnits[]; previousTotal: number };

/**
 * Bring the manual placement sum back within `newTotal` after stock has been
 * destroyed.
 *
 * Only **manual** rows participate (`assetKitId IS NULL`). Kit-driven rows are
 * bounded separately by `enforce_asset_kit_sum_within_total` and were excluded
 * from the location-axis sum by `20260602100000_assetlocation_sum_exclude_kit_driven`
 * precisely so the two axes stop conflating; reducing them here would reach
 * across that boundary.
 *
 * ## The multi-placement case is left alone on purpose
 *
 * With one placement there is no judgement call: the units can only have come
 * from there, so decrementing it records a fact. With several, nothing in the
 * schema records which location the consumed units left — `Custody` carries no
 * `locationId` — so any rule we applied (largest-first, proportional, oldest)
 * would write a number into the database that was never true, and would do so
 * invisibly. Proportional splitting is the worst of these: it also produces
 * fractional units the column cannot hold.
 *
 * Returning `ambiguous` keeps that decision with the caller, which can surface
 * it honestly rather than fabricate provenance.
 *
 * ## A recorded source goes first
 *
 * When the caller knows where the destroyed units came from (custody records
 * its source location in `Custody.locationId`), `sources` names those
 * locations and they lose the units before anything else is considered, even
 * when unplaced units could have absorbed the drop: the units physically left
 * that location. Units with no recorded source are not listed and fall to
 * the rules above, so the unplaced remainder absorbs them first.
 *
 * ## Units destroyed out of a kit
 *
 * A kit's units are not a manual placement's, so destroying them takes
 * nothing off one while the manual placements still fit the new total. They
 * stop fitting only when the manual placements also claim the kit's units
 * (the two axes are bounded separately, so both can claim the same units).
 * A manual placement at the kit's location then describes the destroyed
 * units, and `kitSlices` lets it lose them, never more than the excess nor
 * more than the kit's placement holds, before the rules above are
 * considered. This holds only when the manual placements fitted
 * `previousTotal`: manual placements already over the total are drift no
 * data ties to the kit, and stay with the ambiguous rule.
 *
 * @param assetId - Asset whose placements to reconcile
 * @param newTotal - `Asset.quantity` as it will be AFTER the decrease
 * @param tx - Active transaction client; the reconcile must commit atomically
 *   with the stock decrease that motivated it
 * @param sources - Destroyed units per recorded source location
 * @param kitSlices - Destroyed units per kit membership (`AssetKit.id`) they
 *   left through
 * @param previousTotal - `Asset.quantity` before the decrease; required with
 *   `kitSlices`
 * @returns What was done, for the caller to record
 */
export async function reconcileManualPlacementsForStockDecrease({
  assetId,
  newTotal,
  tx,
  sources = [],
  kitSlices = [],
  previousTotal,
}: {
  assetId: string;
  newTotal: number;
  tx: PlacementReconcileTxClient;
  sources?: Array<{ locationId: string; quantity: number }>;
} & KitSlicesArgs): Promise<PlacementReconcileResult> {
  const sourceReductions = await reduceSourcePlacements({
    assetId,
    sources,
    tx,
  });
  const kitReductions =
    previousTotal === undefined
      ? []
      : await reducePlacementsCoveringKits({
          assetId,
          previousTotal,
          newTotal,
          kitSlices,
          removedBySource: sourceReductions,
          tx,
        });
  const earlier = [...sourceReductions, ...kitReductions];
  const alsoReduced = earlier.length > 0 ? { alsoReduced: earlier } : {};

  const placements = await tx.assetLocation.findMany({
    where: { assetId, assetKitId: null },
    select: { id: true, locationId: true, quantity: true },
    orderBy: { createdAt: "asc" },
  });

  const placedSum = placements.reduce(
    (sum, placement) => sum + placement.quantity,
    0
  );

  /**
   * The residual absorbed it, or there are no placements at all.
   *
   * The `length === 0` term is what makes the empty case total: `placedSum`
   * is 0 there, so a nonsense NEGATIVE `newTotal` would otherwise fall past
   * this check, past the multi-placement branch, and destructure `undefined`
   * out of an empty array. No caller passes a negative total today, but the
   * function advertises defensive handling of one, so it has to survive the
   * combination too.
   */
  if (placements.length === 0 || placedSum <= newTotal) {
    const last = earlier.at(-1);
    if (!last) return { outcome: "within_total" };
    const before = earlier.slice(0, -1);
    return {
      outcome: "reduced",
      ...last,
      ...(before.length > 0 ? { alsoReduced: before } : {}),
    };
  }

  const deficit = placedSum - newTotal;

  if (placements.length > 1) {
    return {
      outcome: "ambiguous",
      deficit,
      locationIds: placements.map((placement) => placement.locationId),
      ...alsoReduced,
    };
  }

  const [only] = placements;

  /**
   * Clamp at zero as defence-in-depth. `deficit <= only.quantity` holds
   * whenever the caller's `newTotal` is non-negative, but a negative row would
   * breach the pivot's own semantics, so never write one.
   */
  const reducedBy = Math.min(deficit, only.quantity);
  const remaining = only.quantity - reducedBy;

  if (remaining === 0) {
    /**
     * Drop the row rather than leaving a zero. `moveAssetLocationUnits` does
     * the same when a move drains its source (step 8 there): placement lists
     * and the manage-placements editor treat row EXISTENCE as "the asset is
     * here", so a 0-unit row renders as a location holding nothing, and
     * `replaceAssetPlacements` rejects any submitted quantity below 1 — so the
     * user could not clear it from the dialog either. It would also make a
     * later reconcile look ambiguous the moment a second placement appears.
     */
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `only.id` is not user input; it comes from the `findMany` above, which is scoped to `assetId` — and every caller reaches this with that asset already org-verified and row-locked via `lockAssetForQuantityUpdate`
    await tx.assetLocation.delete({ where: { id: only.id } });
  } else {
    await tx.assetLocation.update({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same provenance as the delete above
      where: { id: only.id },
      data: { quantity: remaining },
    });
  }

  return {
    outcome: "reduced",
    locationId: only.locationId,
    reducedBy,
    ...alsoReduced,
  };
}

/**
 * Lowers each named source placement by the units that left it, deleting a
 * row that reaches zero. Clamped to what the row holds: a source that was
 * already emptied (moved away after the custody was recorded) takes no more
 * than it has, and the rest falls to the generic reconcile.
 *
 * @returns The reductions made, in order
 */
async function reduceSourcePlacements({
  assetId,
  sources,
  tx,
}: {
  assetId: string;
  sources: Array<{ locationId: string; quantity: number }>;
  tx: PlacementReconcileTxClient;
}): Promise<PlacementReduction[]> {
  const reductions: PlacementReduction[] = [];

  for (const source of sources) {
    if (source.quantity <= 0) continue;

    const [row] = await tx.assetLocation.findMany({
      where: { assetId, locationId: source.locationId, assetKitId: null },
      select: { id: true, locationId: true, quantity: true },
    });
    if (!row) continue;

    const reducedBy = Math.min(source.quantity, row.quantity);
    await lowerPlacement({ row, by: reducedBy, tx });

    reductions.push({ locationId: row.locationId, reducedBy });
  }

  return reductions;
}

/**
 * Lowers the manual placement at each kit's location by the units destroyed
 * out of that kit, as far as the manual placements claimed the kit's units
 * before the decrease. That claim is the overlap `unitsPlacedOnce` counts
 * once: `manual + kit units - previousTotal`. The step never takes more than
 * the overlap, the part of it {@link overlapByLocation} gives the kit's
 * location, the excess over `newTotal`, the units destroyed out of the
 * kit, or the kit's placement there; excess the overlap does not cover (loose
 * units destroyed with no recorded source) stays with the ambiguous rule.
 * Lowers nothing when the manual placements exceeded `previousTotal` before
 * the decrease, or for a kit with no location or no manual placement at it.
 * A membership named more than once is merged first, so each is capped once
 * by its kit's placement.
 *
 * @param removedBySource - What the recorded-source step took off the manual
 *   placements in this decrease, to recover them as they were before it
 * @returns The reductions made, in order
 */
async function reducePlacementsCoveringKits({
  assetId,
  previousTotal,
  newTotal,
  kitSlices,
  removedBySource,
  tx,
}: {
  assetId: string;
  previousTotal: number;
  newTotal: number;
  kitSlices: DestroyedKitUnits[];
  removedBySource: PlacementReduction[];
  tx: PlacementReconcileTxClient;
}): Promise<PlacementReduction[]> {
  if (!kitSlices.some((slice) => slice.quantity > 0)) return [];
  const unitsAlreadyRemoved = removedBySource.reduce(
    (sum, reduction) => sum + reduction.reducedBy,
    0
  );

  const manual = await tx.assetLocation.findMany({
    where: { assetId, assetKitId: null },
    select: { id: true, locationId: true, quantity: true },
  });
  const manualSum = manual.reduce(
    (sum, placement) => sum + placement.quantity,
    0
  );
  if (manualSum + unitsAlreadyRemoved > previousTotal) return [];
  // Hand placements that fit the new total claim nothing to take off.
  if (manualSum <= newTotal) return [];

  const kitRows = await tx.assetLocation.findMany({
    where: { assetId, assetKitId: { not: null } },
    select: { id: true, locationId: true, quantity: true },
  });
  const kitUnits = kitRows.reduce((sum, row) => sum + row.quantity, 0);
  const overlap = Math.max(
    0,
    manualSum + unitsAlreadyRemoved + kitUnits - previousTotal
  );
  /**
   * The units each location's hand placements shared with its kits before
   * the decrease, as the audit snapshot and overview count them: the hand
   * placements as they were (the recorded-source step's units added back)
   * against `previousTotal`. A kit's units come off the hand placement at its
   * location only as far as that location held overlap.
   */
  const sharedAt = overlapByLocation(
    [
      ...manual.map((row) => ({ ...row, assetKitId: null })),
      ...removedBySource.map((reduction) => ({
        locationId: reduction.locationId,
        quantity: reduction.reducedBy,
        assetKitId: null,
      })),
      ...kitRows.map((row) => ({ ...row, assetKitId: "kit" })),
    ],
    previousTotal
  );
  const sharedLeft = new Map(
    [...sharedAt].map(([locationId, units]) => [locationId, units.claimedTwice])
  );

  /** Destroyed units per membership, each named once. */
  const byMembership = new Map<string, number>();
  for (const slice of kitSlices) {
    byMembership.set(
      slice.assetKitId,
      (byMembership.get(slice.assetKitId) ?? 0) + slice.quantity
    );
  }

  let excess = Math.min(manualSum - newTotal, overlap);
  // No excess the kits can explain: no membership lookups inside the lock.
  if (excess <= 0) return [];

  /**
   * Each membership with its kit's placement, in the allocation's own order
   * (location id, then membership id), so the excess is shared out the same
   * way whatever order the check-in named the kits in.
   */
  const memberships: Array<{
    slice: DestroyedKitUnits;
    kitRow: { id: string; locationId: string; quantity: number };
  }> = [];
  for (const [assetKitId, quantity] of byMembership) {
    if (quantity <= 0) continue;
    const [kitRow] = await tx.assetLocation.findMany({
      where: { assetId, assetKitId },
      select: { id: true, locationId: true, quantity: true },
    });
    if (kitRow) memberships.push({ slice: { assetKitId, quantity }, kitRow });
  }
  memberships.sort((a, b) =>
    a.kitRow.locationId !== b.kitRow.locationId
      ? a.kitRow.locationId < b.kitRow.locationId
        ? -1
        : 1
      : a.slice.assetKitId < b.slice.assetKitId
      ? -1
      : 1
  );

  const reductions: PlacementReduction[] = [];

  for (const { slice, kitRow } of memberships) {
    if (excess <= 0) break;
    const row = manual.find(
      (placement) => placement.locationId === kitRow.locationId
    );
    if (!row || row.quantity <= 0) continue;

    const reducedBy = Math.min(
      slice.quantity,
      excess,
      row.quantity,
      kitRow.quantity,
      sharedLeft.get(kitRow.locationId) ?? 0
    );
    if (reducedBy <= 0) continue;
    await lowerPlacement({ row, by: reducedBy, tx });
    row.quantity -= reducedBy;
    excess -= reducedBy;
    sharedLeft.set(
      kitRow.locationId,
      (sharedLeft.get(kitRow.locationId) ?? 0) - reducedBy
    );
    reductions.push({
      locationId: row.locationId,
      reducedBy,
      assetKitId: slice.assetKitId,
    });
  }

  return reductions;
}

/** The manual placement the kit step lowered for one kit membership. */
export type KitPlacementReduction = { locationId: string; units: number };

/**
 * Where, and by how much, the kit step lowered a manual placement for each kit
 * membership, so a check-in can record that many of the units destroyed out
 * of that kit at that location.
 *
 * @param result - What {@link reconcileManualPlacementsForStockDecrease} returned
 * @returns The reduction per `AssetKit.id`, for memberships the kit step reduced
 */
export function kitPlacementReductions(
  result: PlacementReconcileResult
): Map<string, KitPlacementReduction> {
  const reductions: PlacementReduction[] =
    result.outcome === "within_total" ? [] : [...(result.alsoReduced ?? [])];
  if (result.outcome === "reduced") reductions.push(result);
  const byMembership = new Map<string, KitPlacementReduction>();
  for (const reduction of reductions) {
    if (!reduction.assetKitId) continue;
    // The kit step lowers one placement per membership: the one at the kit's
    // location.
    byMembership.set(reduction.assetKitId, {
      locationId: reduction.locationId,
      units:
        (byMembership.get(reduction.assetKitId)?.units ?? 0) +
        reduction.reducedBy,
    });
  }
  return byMembership;
}

/**
 * Lowers one manual placement by `by` units, deleting the row when it reaches
 * zero: placement lists treat a row's existence as "the asset is here".
 */
async function lowerPlacement({
  row,
  by,
  tx,
}: {
  row: { id: string; quantity: number };
  by: number;
  tx: PlacementReconcileTxClient;
}): Promise<void> {
  const remaining = row.quantity - by;
  if (remaining === 0) {
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `row.id` comes from an asset-scoped findMany, and every caller holds the org-verified `lockAssetForQuantityUpdate` lock on that asset
    await tx.assetLocation.delete({ where: { id: row.id } });
  } else {
    await tx.assetLocation.update({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same provenance as the delete above
      where: { id: row.id },
      data: { quantity: remaining },
    });
  }
}

/**
 * Report an `ambiguous` reconcile outcome, and do nothing for any other one.
 *
 * Every stock-decrease caller needs the identical response to `ambiguous`:
 * the units are already gone and the placement sum cannot be corrected
 * without inventing a source location, so the drift is recorded for a human
 * instead of being papered over with a guess. Centralised so the capture
 * policy and `additionalData` shape stay identical across the three paths —
 * these logs are the only trace this state leaves, and a per-site copy is
 * exactly the kind of thing that drifts.
 *
 * Not thrown: consumption cannot be refused after the fact, so aborting the
 * caller's transaction would discard a check-in that physically happened.
 *
 * @param result - Whatever {@link reconcileManualPlacementsForStockDecrease}
 *   returned; non-ambiguous outcomes are ignored
 * @param context - Sentence-leading description of the path that consumed
 *   stock, e.g. "Check-in"
 * @param additionalData - Identifiers for the caller's context, merged into
 *   the error payload alongside the deficit and contending locations
 */
export function reportAmbiguousPlacementReconcile({
  result,
  context,
  additionalData,
}: {
  result: PlacementReconcileResult;
  context: string;
  additionalData: Record<string, unknown>;
}): void {
  if (result.outcome !== "ambiguous") {
    return;
  }

  Logger.error(
    new ShelfError({
      cause: null,
      message: `${context} left the location axis over-allocated and the source location is ambiguous.`,
      additionalData: {
        ...additionalData,
        deficit: result.deficit,
        locationIds: result.locationIds,
        alsoReduced: result.alsoReduced,
      },
      label,
      shouldBeCaptured: false,
    })
  );
}

/**
 * Minimal client surface {@link assertStockNotBelowManualPlacements} reads
 * through — the read half of {@link PlacementReconcileTxClient}, since the
 * guard never writes.
 *
 * why(findMany-not-aggregate): the sum is all this needs, but Prisma types
 * `aggregate`'s return generically off its argument, so a hand-written
 * signature for it is not assignable from the real client without a cast.
 * `findMany` types cleanly and the row set is bounded by the number of
 * locations an asset is placed at — a handful, not a scan.
 */
export type PlacementGuardTxClient = {
  assetLocation: Pick<PlacementReconcileTxClient["assetLocation"], "findMany">;
};

/**
 * MANUAL stock-lowering guard for the location axis.
 *
 * The counterpart to {@link reconcileManualPlacementsForStockDecrease}, and
 * deliberately the opposite answer. Consumption cannot be refused — the units
 * are already gone by the time the code runs, so the placement sum has to be
 * reconciled after the fact. A person typing a smaller total has changed
 * nothing physical yet, so the honest response is to refuse and let them say
 * where the units went, rather than silently trimming a location on their
 * behalf.
 *
 * Only MANUAL rows count (`assetKitId IS NULL`): kit-driven placements are
 * bounded by `enforce_asset_kit_sum_within_total` on their own axis, and
 * `20260602100000_assetlocation_sum_exclude_kit_driven` took them out of the
 * location-axis sum precisely so the two stop conflating.
 *
 * This is a SEPARATE check from `assertAssetQuantityNotBelowReservations`, not
 * an extra term inside its `committed` total. Custody, kits and bookings are
 * claims on the same units and overlap by design; placement is an orthogonal
 * axis with its own `sum <= Asset.quantity` invariant. Adding it into
 * `committed` would reject reductions that are perfectly legal — 100 pens
 * placed at Office 1 with 30 in Johnny's custody is 100 committed on the
 * location axis and 30 on the custody axis, not 130.
 *
 * @param assetId - Asset whose total is being lowered
 * @param organizationId - Caller's organization, for the error payload
 * @param newTotal - `Asset.quantity` as it would be AFTER this write
 * @param tx - Active transaction client, with the asset row already locked so
 *   the read-then-decide is race-safe (same contract as the reservations guard)
 * @param assetTitle - Used in the rejection message
 * @param unitOfMeasure - Used in the rejection message
 * @throws {ShelfError} 400 (`shouldBeCaptured: false`) when the manual
 *   placement sum would exceed `newTotal`
 */
export async function assertStockNotBelowManualPlacements({
  assetId,
  organizationId,
  newTotal,
  tx,
  assetTitle,
  unitOfMeasure,
}: {
  assetId: string;
  organizationId: string;
  newTotal: number;
  tx: PlacementGuardTxClient;
  assetTitle?: string;
  unitOfMeasure?: string | null;
}): Promise<void> {
  const placements = await tx.assetLocation.findMany({
    where: { assetId, assetKitId: null },
    select: { id: true, locationId: true, quantity: true },
  });
  const placedSum = placements.reduce(
    (sum, placement) => sum + placement.quantity,
    0
  );

  if (placedSum <= newTotal) {
    return;
  }

  const title = assetTitle ?? "This asset";
  const unit = unitOfMeasure || "units";

  throw new ShelfError({
    cause: null,
    title: "Cannot reduce quantity below what is placed",
    message: `Cannot reduce "${title}" to ${newTotal} ${unit} — ${placedSum} ${unit} are assigned to locations. Lower the placements first, then reduce the total.`,
    additionalData: { assetId, organizationId, newTotal, placedSum },
    label,
    status: 400,
    shouldBeCaptured: false,
  });
}
