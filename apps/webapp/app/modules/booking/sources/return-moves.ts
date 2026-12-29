/**
 * Return-move planner
 *
 * Pure planning of where returned units move when a check-in names a
 * destination location. It turns the RETURN shares of a slice (or the legacy
 * single source of a manual slice) into location moves. It has no database or
 * server imports, so it is safe anywhere; the check-in service applies the
 * moves and words any that came up short with
 * {@link describeReturnMoveShortfall}.
 *
 * Only pieces that physically sit in a place (a LOCATION row, or Unplaced via
 * UNPLACED and UNKNOWN rows) can move. KIT and UNASSIGNED pieces have no
 * location of their own, so they never produce a move.
 *
 * @see {@link file://./settlement.ts} for the shares this consumes
 */
import type { SourceRowState } from "@shelf/quantity-control";
import { sanitizeUnitOfMeasureLabel } from "~/utils/asset-quantity";

/** One returned piece of a slice, taken from a RETURN share. */
export type ReturnPiece = {
  /** The kind of source row the piece came from. */
  kind: SourceRowState["kind"];
  /** Set for a LOCATION piece; null for every other kind. */
  locationId: string | null;
  /** Returned units. */
  units: number;
};

/** Units that move from one location (null is Unplaced) to the destination. */
export type ReturnMove = {
  /** The location the units leave; null means Unplaced. */
  fromLocationId: string | null;
  /** The destination chosen at check-in. */
  toLocationId: string;
  /** Moved units, always greater than zero. */
  units: number;
};

/**
 * Plans the moves for the returned pieces of a converted group.
 *
 * LOCATION pieces move from their own location, UNPLACED and UNKNOWN pieces
 * move from Unplaced, KIT and UNASSIGNED pieces do not move. Pieces already at
 * the destination, or with no units, produce nothing. Moves with the same
 * origin are merged across all pieces, ordered by each origin's first
 * appearance.
 *
 * @param args.destinationLocationId - The location the units return to
 * @param args.pieces - The slice's RETURN shares
 * @returns The merged moves, possibly empty
 */
export function planReturnMoves(args: {
  destinationLocationId: string;
  pieces: ReturnPiece[];
}): ReturnMove[] {
  const { destinationLocationId, pieces } = args;
  // Map preserves insertion order, which gives first-appearance ordering.
  const byOrigin = new Map<string | null, number>();

  for (const piece of pieces) {
    if (piece.units <= 0) continue;
    const from = originOf(piece);
    if (from === undefined || from === destinationLocationId) continue;
    byOrigin.set(from, (byOrigin.get(from) ?? 0) + piece.units);
  }

  return [...byOrigin].map(([fromLocationId, units]) => ({
    fromLocationId,
    toLocationId: destinationLocationId,
    units,
  }));
}

/**
 * Plans the move for a legacy (manual) slice, which records one source
 * location on the booking asset instead of source rows.
 *
 * @param args.destinationLocationId - The location the units return to
 * @param args.sourceLocationId - `BookingAsset.sourceLocationId`; null is Unplaced
 * @param args.units - Returned units
 * @returns One move, or none when the source is the destination or no units
 */
export function planLegacyReturnMoves(args: {
  destinationLocationId: string;
  sourceLocationId: string | null;
  units: number;
}): ReturnMove[] {
  const { destinationLocationId, sourceLocationId, units } = args;
  if (units <= 0 || sourceLocationId === destinationLocationId) return [];
  return [
    {
      fromLocationId: sourceLocationId,
      toLocationId: destinationLocationId,
      units,
    },
  ];
}

/**
 * The location a piece leaves: its own id for LOCATION, null (Unplaced) for
 * UNPLACED and UNKNOWN, undefined when the piece has no physical location.
 */
function originOf(piece: ReturnPiece): string | null | undefined {
  switch (piece.kind) {
    case "LOCATION":
      return piece.locationId ?? undefined;
    case "UNPLACED":
    case "UNKNOWN":
      return null;
    default:
      return undefined;
  }
}

/**
 * A return move that took fewer units than were returned to its destination,
 * because the place they left from holds fewer than that now (its placement
 * shrank while the units were out, or Unplaced has fewer). The check-in is
 * never refused for it; the operator is told instead.
 */
export type ReturnMoveShortfall = {
  assetId: string;
  assetTitle: string;
  /** The destination chosen at check-in. */
  toLocationName: string;
  /** Returned units the check-in asked to move there. */
  requested: number;
  /** Units that moved there; less than `requested`. */
  moved: number;
  /** One sentence for the operator, from {@link describeReturnMoveShortfall}. */
  message: string;
};

/**
 * The sentence that tells the operator a return move came up short, in the
 * asset's unit of measure ("units" when it has none).
 *
 * @param args.assetTitle - The asset's name
 * @param args.unitOfMeasure - The asset's unit label, or null
 * @param args.toLocationName - The destination's name
 * @param args.requested - Returned units asked to move
 * @param args.moved - Units that moved
 * @returns For example `Only 2 of 10 pcs of "ZZ Boards" moved to ZZ
 *   Warehouse. The rest stay where they were.`
 */
export function describeReturnMoveShortfall({
  assetTitle,
  unitOfMeasure,
  toLocationName,
  requested,
  moved,
}: {
  assetTitle: string;
  unitOfMeasure: string | null;
  toLocationName: string;
  requested: number;
  moved: number;
}): string {
  const unit = sanitizeUnitOfMeasureLabel(unitOfMeasure) || "units";
  return moved > 0
    ? `Only ${moved} of ${requested} ${unit} of "${assetTitle}" moved to ${toLocationName}. The rest stay where they were.`
    : `None of the ${requested} ${unit} of "${assetTitle}" moved to ${toLocationName}. They stay where they were.`;
}
