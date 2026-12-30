/**
 * Transaction-scoped core of a loose placement move: moves units of a
 * QUANTITY_TRACKED pool from one manual placement (or from its unplaced
 * units) to a manual placement at another location, inside a transaction the
 * caller already holds.
 *
 * The caller owns everything around the move: the asset lock, the org checks
 * on the asset and both location ids, the INDIVIDUAL refusal, the stock
 * ledger (`readStockState` before this call, `recordStockChanges` after it)
 * and the notes after the commit. This core writes the `AssetLocation` rows,
 * records the `ASSET_LOCATION_CHANGED` events and re-homes custody and
 * booking units out that the move leaves without a home.
 *
 * Only manual rows (`assetKitId IS NULL`) are read or written; kit-driven
 * rows follow their kit's location.
 *
 * @see {@link file://./service.server.ts} `moveAssetLocationUnits`, `placeUnplacedUnits`
 * @see {@link file://./custody-source.server.ts} `rehomeCustodyForPlacementChange`
 * @see {@link file://../../../../../.claude/rules/stock-changes-go-through-the-ledger.md}
 */

import type { ITXClientDenyList } from "@prisma/client/runtime/library";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { recordEvents } from "~/modules/activity-event/service.server";
import { formatUnitCount } from "~/utils/asset-quantity";
import type { ErrorLabel } from "~/utils/error";
import { ShelfError } from "~/utils/error";
import {
  loadCustodySources,
  rehomeCustodyForPlacementChange,
} from "./custody-source.server";

const label: ErrorLabel = "Assets";

/**
 * Transaction client the core runs on. The extended client's `$transaction`
 * callback param is not assignable to the generated `Prisma.TransactionClient`,
 * so the tx-denied members are omitted instead.
 */
export type LoosePlacementTxClient = Omit<
  ExtendedPrismaClient,
  ITXClientDenyList
>;

/** One loose placement move. Every id is trusted: the caller org-checked them. */
export type LoosePlacementMove = {
  assetId: string;
  organizationId: string;
  /** The acting user, recorded on the activity events. */
  userId: string;
  /** The manual placement to take units from; `null` takes unplaced units. */
  fromLocationId: string | null;
  toLocationId: string;
  quantity: number;
  /** Pairs the from-side and to-side events of this move. */
  moveCorrelationId: string;
};

/** What a loose placement move did. */
export type LoosePlacementMoveResult = {
  /** Units moved; below `quantity` only when capped to what was available. */
  moved: number;
  /** Units left at the source location, or `null` when moving unplaced units. */
  fromQuantity: number | null;
  /** Units at the destination's manual placement after the move. */
  toQuantity: number;
  /** Whether the source placement was drained and deleted. */
  sourceRowDeleted: boolean;
  rehome: Awaited<ReturnType<typeof rehomeCustodyForPlacementChange>>;
};

/**
 * Moves units between manual placements of one pool inside the caller's
 * transaction. With `capToAvailable: false` an over-move is refused (the
 * asset page); with `true` it moves what the source has, possibly nothing,
 * and reports it in `moved` (booking check-in). A move of nothing writes no
 * row and records no event.
 *
 * Caller holds the asset lock and owns the stock ledger (readStockState
 * before, recordStockChanges after).
 *
 * @param tx - Transaction holding `lockAssetForQuantityUpdate` for the asset
 * @param move - The move; ids already org-checked by the caller
 * @param options.capToAvailable - Move at most what the source holds instead
 *   of refusing
 * @returns The units moved, the resulting placement quantities and the re-home
 * @throws {ShelfError} 400 for a non-positive quantity, the same source and
 *   destination, or (not capped) a source with no manual placement or fewer
 *   units than asked
 * @throws {ShelfError} 404 when the asset is not in the workspace
 */
export async function moveLoosePlacementUnitsInTx(
  tx: LoosePlacementTxClient,
  move: LoosePlacementMove,
  options: { capToAvailable: boolean }
): Promise<LoosePlacementMoveResult> {
  const { assetId, organizationId, userId, fromLocationId, toLocationId } =
    move;

  if (move.quantity <= 0) {
    throw new ShelfError({
      cause: null,
      message: "Quantity must be a positive integer.",
      label,
      status: 400,
      additionalData: { assetId, quantity: move.quantity },
    });
  }
  if (fromLocationId === toLocationId) {
    throw new ShelfError({
      cause: null,
      message: "Source and destination must be different.",
      label,
      status: 400,
      additionalData: { assetId, fromLocationId, toLocationId },
    });
  }

  const asset = await tx.asset.findFirst({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: re-read of the row the caller locked; the caller decides whether an archived pool may move
    where: { id: assetId, organizationId },
    select: { type: true, quantity: true, unitOfMeasure: true },
  });
  if (!asset) {
    throw new ShelfError({
      cause: null,
      message: "Asset not found.",
      label,
      status: 404,
      additionalData: { assetId, organizationId },
    });
  }
  /** `Asset.quantity` is nullable in the schema; a missing total holds nothing. */
  const total = asset.quantity ?? 0;

  /** The manual source row, or `null` when moving unplaced units. */
  let source: { id: string; quantity: number } | null = null;
  let available: number;
  if (fromLocationId === null) {
    // Unplaced units: the total less every manual placement. Kit-driven rows
    // sit on the AssetKit axis and do not count.
    const manualPlacements = await tx.assetLocation.aggregate({
      where: { assetId, assetKitId: null },
      _sum: { quantity: true },
    });
    available = total - (manualPlacements._sum.quantity ?? 0);
  } else {
    source = await tx.assetLocation.findFirst({
      where: { assetId, locationId: fromLocationId, assetKitId: null },
      select: { id: true, quantity: true },
    });
    if (!source && !options.capToAvailable) {
      throw new ShelfError({
        cause: null,
        message: "Asset is not placed at the source location.",
        label,
        status: 400,
        additionalData: { assetId, fromLocationId },
      });
    }
    available = source?.quantity ?? 0;
  }

  if (move.quantity > available && !options.capToAvailable) {
    const availableText =
      formatUnitCount(asset, available) ?? `${available} units`;
    let message = `Only ${availableText} unplaced.`;
    if (fromLocationId !== null) {
      const sourceLocation = await tx.location.findFirst({
        where: { id: fromLocationId, organizationId },
        select: { name: true },
      });
      message = `Only ${availableText} available at ${
        sourceLocation?.name ?? "the source"
      }.`;
    }
    throw new ShelfError({
      cause: null,
      message,
      label,
      status: 400,
      additionalData: {
        assetId,
        ...(fromLocationId !== null && { fromLocationId }),
        requested: move.quantity,
        available,
      },
    });
  }

  const moved = Math.max(0, Math.min(move.quantity, available));

  /** The destination's manual row (partial unique: at most one). */
  const findDestination = () =>
    tx.assetLocation.findFirst({
      where: { assetId, locationId: toLocationId, assetKitId: null },
      select: { id: true, quantity: true },
    });

  if (moved === 0) {
    const destination = await findDestination();
    return {
      moved: 0,
      fromQuantity: fromLocationId === null ? null : available,
      toQuantity: destination?.quantity ?? 0,
      sourceRowDeleted: false,
      rehome: { moves: [], multiSource: false },
    };
  }

  /** Custody sources as they stand before the move, for the re-home. */
  const custodyBefore = await loadCustodySources(tx, { assetId, total });

  // Drain the source, deleting it at zero: an empty row would list as
  // "0 units here".
  const sourceRowDeleted = source !== null && moved === source.quantity;
  if (source && sourceRowDeleted) {
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: source.id came from the org+asset-scoped findFirst above, inside this same tx
    await tx.assetLocation.delete({ where: { id: source.id } });
  } else if (source) {
    await tx.assetLocation.update({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: source.id came from the org+asset-scoped findFirst above, inside this same tx
      where: { id: source.id },
      data: { quantity: source.quantity - moved },
    });
  }

  const existingDest = await findDestination();
  let toQuantity: number;
  if (existingDest) {
    toQuantity = existingDest.quantity + moved;
    await tx.assetLocation.update({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: existingDest.id came from the org+asset-scoped findFirst above, inside this same tx
      where: { id: existingDest.id },
      data: { quantity: toQuantity },
    });
  } else {
    toQuantity = moved;
    await tx.assetLocation.create({
      // assetKitId left null: a manual placement.
      data: {
        assetId,
        locationId: toLocationId,
        organizationId,
        quantity: moved,
      },
    });
  }

  // One event per side, paired by `moveCorrelationId`. Unplaced units have no
  // location, so a placement records only the to-side, marked `placeUnplaced`.
  const toEvent = {
    organizationId,
    actorUserId: userId,
    action: "ASSET_LOCATION_CHANGED" as const,
    entityType: "ASSET" as const,
    entityId: assetId,
    assetId,
    locationId: toLocationId,
    field: "locationId",
    fromValue: null,
    toValue: toLocationId,
    meta: {
      quantity: moved,
      moveCorrelationId: move.moveCorrelationId,
      side: "to",
      locationId: toLocationId,
      ...(fromLocationId === null && { placeUnplaced: true }),
    },
  };
  await recordEvents(
    fromLocationId === null
      ? [toEvent]
      : [
          {
            ...toEvent,
            locationId: fromLocationId,
            fromValue: fromLocationId,
            toValue: null,
            meta: {
              quantity: moved,
              moveCorrelationId: move.moveCorrelationId,
              side: "from",
              locationId: fromLocationId,
            },
          },
          toEvent,
        ],
    tx
  );

  // Units neither out nor in custody leave the source first; only an excess
  // of units out from the source over what it now holds moves with them
  // (booking units out on converted slices first, then custody). Pending
  // booking holds stay at their sources and may become short. Never refused.
  const rehome = await rehomeCustodyForPlacementChange(tx, {
    assetId,
    organizationId,
    total,
    before: custodyBefore,
    destinationLocationId: toLocationId,
  });

  return {
    moved,
    fromQuantity:
      source === null ? null : sourceRowDeleted ? 0 : source.quantity - moved,
    toQuantity,
    sourceRowDeleted,
    rehome,
  };
}
