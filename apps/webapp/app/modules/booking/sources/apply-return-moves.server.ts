/**
 * Return moves at check-in
 *
 * At check-in the operator can choose, per standalone quantity-tracked slice,
 * the location its returned units go to. A location other than the one they
 * left from becomes their new home: the manual placement moves there, inside
 * the check-in transaction. Both check-in services (`checkinBooking` and
 * `partialCheckinBooking`) run the same four steps through this module:
 *
 * 1. {@link assertMayChooseReturnLocations} before anything is written;
 * 2. per settled disposition, {@link planDispositionReturnMoves} and
 *    {@link ReturnMoveCollector.add}, which checks each destination is in the
 *    workspace;
 * 3. {@link applyReturnMoves} after the settlement is committed, so the
 *    placement re-home reads this booking's returned units as back; it
 *    reports any move that took fewer units than were returned;
 * 4. {@link writeReturnMoveNotes} after the transaction commits.
 *
 * Kit slices never move: their units follow the kit's location. Only
 * RETURN units move; used-up, lost and damaged units never do.
 *
 * @see {@link file://./return-moves.ts} the pure planner
 * @see {@link file://../../asset/move-units-core.server.ts} the move itself
 * @see {@link file://../return-location.ts} the wire format of the choices
 */

import type { AssetType, Prisma } from "@prisma/client";
import { db } from "~/database/db.server";
import { createCustodyRehomeNote } from "~/modules/asset/custody-source.server";
import type {
  LoosePlacementMoveResult,
  LoosePlacementTxClient,
} from "~/modules/asset/move-units-core.server";
import { moveLoosePlacementUnitsInTx } from "~/modules/asset/move-units-core.server";
import {
  readStockStates,
  recordStockChanges,
} from "~/modules/consumption-log/stock-ledger.server";
import { createLocationChangeNote } from "~/modules/location/service.server";
import { createAssetLocationMoveNotes } from "~/modules/location-note/service.server";
import { getUserByID } from "~/modules/user/service.server";
import type { ErrorLabel } from "~/utils/error";
import { isLikeShelfError, ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { assertLocationBelongsToOrg } from "~/utils/org-validation.server";
import { isManualSourceSlice } from "../checkout-source-location";
import type { ReturnLocationChoices } from "../return-location";
import { returnLocationFor } from "../return-location";
import type { ReturnMove, ReturnMoveShortfall } from "./return-moves";
import {
  describeReturnMoveShortfall,
  planLegacyReturnMoves,
  planReturnMoves,
} from "./return-moves";
import type { PlannedSettleShare } from "./settlement";

const label: ErrorLabel = "Booking";

/**
 * Refuses a check-in that names return locations for a caller who may not
 * move placements (`booking: checkin` plus `asset: update`, resolved by the
 * caller), or that names no acting user: a move records who made it, so
 * choices are refused rather than dropped. Runs before anything is written.
 *
 * @param args.returnLocations - The parsed choices; absent or empty passes
 * @param args.canMovePlacements - Whether the caller may move placements
 * @param args.userId - The acting user, required when there are choices
 * @throws {ShelfError} 403 when choices are present without the permission
 * @throws {ShelfError} 400 when choices are present without an acting user
 */
export function assertMayChooseReturnLocations({
  returnLocations,
  canMovePlacements,
  userId,
}: {
  returnLocations: ReturnLocationChoices | undefined;
  canMovePlacements: boolean;
  userId: string | null | undefined;
}): void {
  if (!returnLocations || returnLocations.size === 0) return;
  if (!canMovePlacements) {
    throw new ShelfError({
      cause: null,
      label,
      status: 403,
      shouldBeCaptured: false,
      message: "You don't have permission to choose where returned units go.",
    });
  }
  if (!userId) {
    throw new ShelfError({
      cause: null,
      label,
      status: 400,
      shouldBeCaptured: false,
      message:
        "Choosing where returned units go needs a signed-in user. Sign in and try again.",
    });
  }
}

/** The slice fields that decide whether and from where its units move. */
export type ReturnMoveSlice = {
  /** `BookingAsset.id` */
  id: string;
  assetId: string;
  assetKitId: string | null;
  sourceKitId: string | null;
  sourceLocationId: string | null;
};

/**
 * Plans the moves for one settled disposition.
 *
 * A converted group moves the RETURN pieces this disposition settled, each
 * from the row it was out from. A LEGACY group moves each share's returned
 * units from its slice's recorded manual source, or from Unplaced when the
 * slice records none. Kit slices, slices without a chosen destination and
 * pieces already at the destination plan nothing.
 *
 * @param args.choices - The operator's return locations
 * @param args.legacy - Whether the asset's group is LEGACY on this booking
 * @param args.planned - The settlement shares this disposition added (only
 *   RETURN entries are read); ignored for LEGACY
 * @param args.legacyReturns - Returned units per slice; read only for LEGACY
 * @param args.sliceById - The booking's slices, as read under the locks
 * @returns The moves, possibly empty
 */
export function planDispositionReturnMoves({
  choices,
  legacy,
  planned,
  legacyReturns,
  sliceById,
}: {
  choices: ReturnLocationChoices | undefined;
  legacy: boolean;
  planned: readonly PlannedSettleShare[];
  legacyReturns: ReadonlyArray<{
    slice: ReturnMoveSlice | null;
    returned: number;
  }>;
  sliceById: ReadonlyMap<string, ReturnMoveSlice>;
}): ReturnMove[] {
  if (!choices || choices.size === 0) return [];

  /** The chosen destination of a standalone slice; null for a kit slice. */
  const destinationOf = (slice: ReturnMoveSlice | null | undefined) =>
    !slice || slice.assetKitId || slice.sourceKitId
      ? null
      : returnLocationFor(choices, slice);

  if (legacy) {
    return legacyReturns.flatMap(({ slice, returned }) => {
      const destinationLocationId = destinationOf(slice);
      if (!slice || !destinationLocationId) return [];
      return planLegacyReturnMoves({
        destinationLocationId,
        sourceLocationId: isManualSourceSlice(slice)
          ? slice.sourceLocationId
          : null,
        units: returned,
      });
    });
  }

  // The pieces per slice, in the order they were planned.
  const returnsBySlice = new Map<string, PlannedSettleShare[]>();
  for (const share of planned) {
    if (share.category !== "RETURN") continue;
    const pieces = returnsBySlice.get(share.sliceId) ?? [];
    pieces.push(share);
    returnsBySlice.set(share.sliceId, pieces);
  }
  return [...returnsBySlice].flatMap(([sliceId, pieces]) => {
    const destinationLocationId = destinationOf(sliceById.get(sliceId));
    if (!destinationLocationId) return [];
    return planReturnMoves({
      destinationLocationId,
      pieces: pieces.map(({ kind, locationId, units }) => ({
        kind,
        locationId,
        units,
      })),
    });
  });
}

/** The asset fields a return move's notes render. */
export type ReturnMoveAsset = {
  id: string;
  title: string;
  type: AssetType;
  unitOfMeasure: string | null;
};

/** A planned move whose destination was checked to be in the workspace. */
export type PendingReturnMove = ReturnMove & { asset: ReturnMoveAsset };

/** Collects the moves of one check-in, checking each destination once. */
export type ReturnMoveCollector = {
  /**
   * Adds one asset's planned moves. Each destination not seen before is
   * checked against the workspace inside the transaction.
   *
   * @param asset - The asset the moves belong to, named in the error
   * @param moves - Its planned moves
   * @throws {ShelfError} 400 `Pick another location for "<asset title>".`
   *   when a destination is not a location of the workspace
   */
  add(asset: ReturnMoveAsset, moves: readonly ReturnMove[]): Promise<void>;
  /** Every move added so far, in order. */
  readonly pending: readonly PendingReturnMove[];
};

/**
 * Starts the collector for one check-in transaction.
 *
 * @param tx - The check-in transaction
 * @param organizationId - The trusted workspace id
 * @returns An empty collector
 */
export function createReturnMoveCollector(
  tx: LoosePlacementTxClient,
  organizationId: string
): ReturnMoveCollector {
  const checked = new Set<string>();
  const pending: PendingReturnMove[] = [];
  return {
    pending,
    async add(asset, moves) {
      for (const move of moves) {
        if (!checked.has(move.toLocationId)) {
          try {
            await assertLocationBelongsToOrg(
              { locationId: move.toLocationId, organizationId },
              tx
            );
          } catch (cause) {
            // Only "not a location of this workspace" (the guard's 400)
            // asks the operator to pick again; any other failure is a real
            // error and keeps its own status.
            if (!isLikeShelfError(cause) || cause.status !== 400) throw cause;
            throw new ShelfError({
              cause,
              label,
              status: 400,
              shouldBeCaptured: false,
              message: `Pick another location for "${asset.title}".`,
              additionalData: {
                assetId: asset.id,
                locationId: move.toLocationId,
                organizationId,
              },
            });
          }
          checked.add(move.toLocationId);
        }
        pending.push({ ...move, asset });
      }
    },
  };
}

/** A return move that moved units, for the notes after the commit. */
export type AppliedReturnMove = {
  asset: ReturnMoveAsset;
  /** The location the units left; null is Unplaced. */
  fromLocationId: string | null;
  toLocationId: string;
  /** Units moved, capped to what the source held. */
  moved: number;
  rehome: LoosePlacementMoveResult["rehome"];
};

/** What {@link applyReturnMoves} did. */
export type AppliedReturnMoves = {
  /** The moves that moved units, for {@link writeReturnMoveNotes}. */
  applied: AppliedReturnMove[];
  /** Destinations that received fewer units than were returned to them. */
  shortfalls: ReturnMoveShortfall[];
};

/**
 * Applies the collected moves inside the check-in transaction, after the
 * settlement is committed: the placement re-home reads the booking's units
 * out, and this booking's returned units must no longer count as out.
 *
 * Each move takes at most what its source holds (a return is never refused)
 * and gets its own `moveCorrelationId`. The stock is read before the first
 * move and recorded after the last, so the ledger has one MOVE pair per
 * place. The caller holds every asset's lock.
 *
 * A destination that received fewer of an asset's units than were returned
 * to it is reported as a shortfall, one per asset and destination, so the
 * caller can tell the operator.
 *
 * @param tx - The check-in transaction, holding the asset locks
 * @param args.organizationId - The trusted workspace id
 * @param args.userId - The acting user
 * @param args.pending - The collector's moves
 * @returns `applied`: the moves that moved units; `shortfalls`: the
 *   destinations that received fewer units than were returned to them
 */
export async function applyReturnMoves(
  tx: LoosePlacementTxClient,
  {
    organizationId,
    userId,
    pending,
  }: {
    organizationId: string;
    userId: string;
    pending: readonly PendingReturnMove[];
  }
): Promise<AppliedReturnMoves> {
  if (pending.length === 0) return { applied: [], shortfalls: [] };

  const assetIds = [...new Set(pending.map((move) => move.asset.id))];
  const before = await readStockStates(tx, { assetIds, organizationId });

  const applied: AppliedReturnMove[] = [];
  /** Units asked and moved per asset and destination. */
  const totals = new Map<
    string,
    {
      asset: ReturnMoveAsset;
      toLocationId: string;
      requested: number;
      moved: number;
    }
  >();
  for (const move of pending) {
    const result = await moveLoosePlacementUnitsInTx(
      tx,
      {
        assetId: move.asset.id,
        organizationId,
        userId,
        fromLocationId: move.fromLocationId,
        toLocationId: move.toLocationId,
        quantity: move.units,
        moveCorrelationId: crypto.randomUUID(),
      },
      { capToAvailable: true }
    );
    const key = `${move.asset.id}:${move.toLocationId}`;
    const total = totals.get(key) ?? {
      asset: move.asset,
      toLocationId: move.toLocationId,
      requested: 0,
      moved: 0,
    };
    total.requested += move.units;
    total.moved += result.moved;
    totals.set(key, total);
    if (result.moved === 0) continue;
    applied.push({
      asset: move.asset,
      fromLocationId: move.fromLocationId,
      toLocationId: move.toLocationId,
      moved: result.moved,
      rehome: result.rehome,
    });
  }

  await recordStockChanges(tx, {
    organizationId,
    userId,
    changes: assetIds.map((assetId) => ({
      assetId,
      before: before.get(assetId),
    })),
  });

  const short = [...totals.values()].filter((t) => t.moved < t.requested);
  if (short.length === 0) return { applied, shortfalls: [] };

  const locations = await tx.location.findMany({
    where: {
      id: { in: [...new Set(short.map((t) => t.toLocationId))] },
      organizationId,
    },
    select: { id: true, name: true },
  });
  const nameById = new Map(locations.map((l) => [l.id, l.name]));
  const shortfalls = short.map((t): ReturnMoveShortfall => {
    // The collector checked every destination is in the workspace.
    const toLocationName = nameById.get(t.toLocationId) ?? "the location";
    return {
      assetId: t.asset.id,
      assetTitle: t.asset.title,
      toLocationName,
      requested: t.requested,
      moved: t.moved,
      message: describeReturnMoveShortfall({
        assetTitle: t.asset.title,
        unitOfMeasure: t.asset.unitOfMeasure,
        toLocationName,
        requested: t.requested,
        moved: t.moved,
      }),
    };
  });

  return { applied, shortfalls };
}

/**
 * Writes the notes of the applied moves after the check-in commits, with the
 * helpers the asset page's moves use: the asset note ("moved N units from L1
 * to L2", or "placed N units at L2" from Unplaced), the location activity
 * lines on both locations, and the custody re-home note.
 *
 * Best-effort: the moves are committed, so a failed note is logged and never
 * fails the check-in.
 *
 * @param args.organizationId - The trusted workspace id
 * @param args.userId - The acting user
 * @param args.applied - The `applied` moves {@link applyReturnMoves} returned
 */
export async function writeReturnMoveNotes({
  organizationId,
  userId,
  applied,
}: {
  organizationId: string;
  userId: string;
  applied: readonly AppliedReturnMove[];
}): Promise<void> {
  if (applied.length === 0) return;

  try {
    const locationIds = [
      ...new Set(
        applied.flatMap((move) =>
          move.fromLocationId
            ? [move.fromLocationId, move.toLocationId]
            : [move.toLocationId]
        )
      ),
    ];
    const [user, locations] = await Promise.all([
      getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
      db.location.findMany({
        where: { id: { in: locationIds }, organizationId },
        select: { id: true, name: true },
      }),
    ]);
    const locationById = new Map(locations.map((l) => [l.id, l]));

    const described = applied.flatMap((move) => {
      const to = locationById.get(move.toLocationId);
      const from = move.fromLocationId
        ? locationById.get(move.fromLocationId)
        : null;
      // A location missing here was deleted since the commit: no line for it.
      if (!to || from === undefined) return [];
      return [{ move, from, to }];
    });

    for (const { move, from, to } of described) {
      await createLocationChangeNote({
        currentLocation: from,
        newLocation: to,
        firstName: user.firstName ?? "",
        lastName: user.lastName ?? "",
        displayName: user.displayName,
        assetId: move.asset.id,
        userId,
        isRemoving: false,
        organizationId,
        type: move.asset.type,
        unitOfMeasure: move.asset.unitOfMeasure,
        quantity: move.moved,
      });
    }

    await createAssetLocationMoveNotes({
      moves: described.map(({ move, from, to }) => ({
        asset: move.asset,
        from,
        to,
        quantity: move.moved,
      })),
      actor: { ...user, id: userId },
    });

    for (const move of applied) {
      await createCustodyRehomeNote({
        result: move.rehome,
        asset: {
          id: move.asset.id,
          type: move.asset.type,
          unitOfMeasure: move.asset.unitOfMeasure,
        },
        userId,
        organizationId,
      });
    }
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        label,
        message:
          "The returned units moved, but their activity notes could not be written.",
        additionalData: { organizationId, userId },
      })
    );
  }
}
