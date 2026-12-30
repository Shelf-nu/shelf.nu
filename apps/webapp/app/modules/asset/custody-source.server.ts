/**
 * Database side of custody source locations.
 *
 * Reads a pool's manual placements and operator custody under the caller's
 * asset lock, answers "how many units does this location have left", and
 * applies the re-home plan when a placement change leaves a location holding
 * fewer units than are in custody or out on bookings from it. Booking units
 * out on converted slices move first, then custody takes what is left of the
 * excess (`planSourceRehome`); with no booking units out, custody moves
 * exactly as `planCustodyRehome` decides. The rules themselves are pure and
 * live in `custody-source.ts` and `booking/sources/rehome.ts`.
 *
 * @see {@link file://./custody-source.ts}
 * @see {@link file://../booking/sources/rehome.ts}
 * @see {@link file://../booking/sources/rehome.server.ts}
 */

import type { AssetType, Prisma } from "@prisma/client";
import type { ITXClientDenyList } from "@prisma/client/runtime/library";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { db } from "~/database/db.server";
import { computeCustodyAvailability } from "~/modules/asset/availability-primitives.server";
import { loadUnitsOutBySource } from "~/modules/booking/sources/capacity.server";
import type {
  BookingOutRow,
  SourceMove,
} from "~/modules/booking/sources/rehome";
import { planSourceRehome } from "~/modules/booking/sources/rehome";
import {
  applySourceMoves,
  loadBookingOutRows,
  plannerFailure,
} from "~/modules/booking/sources/rehome.server";
import { createSystemLocationNote } from "~/modules/location-note/service.server";
import { createNote } from "~/modules/note/service.server";
import { formatUnitCount } from "~/utils/asset-quantity";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import {
  wrapAssetWithCountForNote,
  wrapLinkForNote,
  wrapUserLinkForNote,
} from "~/utils/markdoc-wrappers";
import type {
  CustodyRowForPlan,
  CustodySourceState,
  CustodySourceSummary,
  RehomeMove,
} from "./custody-source";
import {
  buildCustodySourceOptions,
  hasMultipleSources,
  unitsLeftAtSource,
} from "./custody-source";

/**
 * Transaction client these helpers read and write through. The extended
 * client's `$transaction` callback param is not assignable to the generated
 * `Prisma.TransactionClient`, so the tx-denied members are omitted instead,
 * the same approach as the kit placement helpers.
 */
export type CustodySourceTxClient = Omit<
  ExtendedPrismaClient,
  ITXClientDenyList
>;

/** A pool's source state plus its operator custody rows with ids. */
export type LoadedCustodySources = {
  state: CustodySourceState;
  rows: CustodyRowForPlan[];
  /**
   * Units out on the pool's converted booking slices, per source row, when
   * the loader read them ({@link loadCustodySourcesForAssets} before a
   * placement change). Absent when nothing is out or it was not read.
   */
  bookingOut?: BookingOutRow[];
};

/**
 * Reads a pool's manual placements, operator custody, and the units out on
 * bookings per source they left from (a location, or the unplaced units for
 * a converted booking slice).
 *
 * Call it inside the transaction that holds `lockAssetForQuantityUpdate` for
 * the asset, so the numbers cannot move before the caller writes.
 *
 * @param tx - Transaction client holding the asset lock
 * @param assetId - The pool
 * @param total - `Asset.quantity` from the locked row
 */
export async function loadCustodySources(
  tx: CustodySourceTxClient,
  { assetId, total }: { assetId: string; total: number }
): Promise<LoadedCustodySources> {
  const [placements, rows, bookedOut] = await Promise.all([
    tx.assetLocation.findMany({
      where: { assetId, assetKitId: null },
      select: { locationId: true, quantity: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    tx.custody.findMany({
      where: { assetId, kitCustodyId: null },
      select: {
        id: true,
        teamMemberId: true,
        locationId: true,
        sourceUnknown: true,
        quantity: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    // Units out on bookings from each source (LEGACY and converted groups
    // alike) are not there to hand out.
    loadUnitsOutBySource(tx, { assetIds: [assetId] }),
  ]);

  return {
    state: {
      total,
      placements,
      operatorCustody: rows,
      bookedOut: bookedOut.get(assetId) ?? [],
    },
    rows,
  };
}

/**
 * {@link loadCustodySources} for many pools, for paths that change
 * placements of many assets at once. Only pools a placement change can
 * re-home are returned: pools with operator custody, and (when
 * `withBookingOut`) pools with units out on converted booking slices.
 *
 * Queries: custody (one) and, with `withBookingOut`, the booking probe of
 * {@link loadBookingOutRows} (one, plus one row read when a converted slice
 * is out) in parallel; then placements (one) when any pool is returned.
 *
 * @param assets - Pools (already locked by the caller) with their totals
 * @param options.organizationId - The trusted workspace id; booking slices
 *   are read only in it
 * @param options.withBookingOut - Also read booking units out per source row
 *   (the state before a placement change); default true
 * @param options.everyAsset - Return every given pool, held or not (the state
 *   after a placement change, for pools already known to need a re-home)
 */
export async function loadCustodySourcesForAssets(
  tx: CustodySourceTxClient,
  assets: Array<{ id: string; total: number }>,
  options: {
    organizationId: string;
    withBookingOut?: boolean;
    everyAsset?: boolean;
  }
): Promise<Map<string, LoadedCustodySources>> {
  const { organizationId, withBookingOut = true, everyAsset = false } = options;
  const result = new Map<string, LoadedCustodySources>();
  if (assets.length === 0) return result;
  const assetIds = assets.map((a) => a.id);

  const [rows, bookingOut] = await Promise.all([
    tx.custody.findMany({
      where: { assetId: { in: assetIds }, kitCustodyId: null },
      select: {
        id: true,
        assetId: true,
        teamMemberId: true,
        locationId: true,
        sourceUnknown: true,
        quantity: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    withBookingOut
      ? loadBookingOutRows(tx, { organizationId, assetIds })
      : Promise.resolve(new Map<string, BookingOutRow[]>()),
  ]);

  const heldIds = everyAsset
    ? assetIds
    : Array.from(
        new Set([...rows.map((row) => row.assetId), ...bookingOut.keys()])
      );
  if (heldIds.length === 0) return result;

  const placements = await tx.assetLocation.findMany({
    where: { assetId: { in: heldIds }, assetKitId: null },
    select: { assetId: true, locationId: true, quantity: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  for (const asset of assets) {
    if (!heldIds.includes(asset.id)) continue;
    const assetRows = rows.filter((row) => row.assetId === asset.id);
    result.set(asset.id, {
      state: {
        total: asset.total,
        placements: placements.filter((p) => p.assetId === asset.id),
        operatorCustody: assetRows,
      },
      rows: assetRows,
      bookingOut: bookingOut.get(asset.id),
    });
  }
  return result;
}

/**
 * Plans one pool's combined re-home and writes it: booking partial moves
 * through the sources repository, then custody moves.
 *
 * @param organizationId - The trusted workspace id the moves are written in
 * @param before - The pool before the placement write
 * @param bookingOut - The pool's booking rows with units out
 * @param after - The pool after the placement write
 * @param destinationLocationId - The single location the change sent units to
 * @returns The custody and booking moves applied
 * @throws {ShelfError} 500 when the planner or the repository refuses
 */
async function planAndApplyRehome(
  tx: CustodySourceTxClient,
  {
    assetId,
    organizationId,
    before,
    after,
    bookingOut,
    destinationLocationId,
  }: {
    assetId: string;
    organizationId: string;
    before: LoadedCustodySources;
    after: LoadedCustodySources;
    bookingOut: BookingOutRow[] | undefined;
    destinationLocationId: string | null | undefined;
  }
): Promise<{ moves: RehomeMove[]; bookingMoves: SourceMove[] }> {
  let planned: ReturnType<typeof planSourceRehome>;
  try {
    planned = planSourceRehome({
      before: before.state,
      after: after.state,
      bookingOutRows: bookingOut ?? [],
      custodyRows: after.rows,
      destinationLocationId,
    });
  } catch (cause) {
    throw plannerFailure(cause, { assetId });
  }

  if (planned.bookingMoves.length > 0) {
    await applySourceMoves(tx, {
      organizationId,
      moves: planned.bookingMoves,
    });
  }
  await applyCustodyRehome(tx, { assetId, moves: planned.custodyMoves });
  return { moves: planned.custodyMoves, bookingMoves: planned.bookingMoves };
}

/**
 * {@link rehomeCustodyForPlacementChange} for many pools at once: reads the
 * after-state in two queries, then plans and applies each pool's moves
 * (booking units out first, then custody).
 *
 * @param organizationId - The trusted workspace id of every pool
 * @param before - {@link loadCustodySourcesForAssets} taken before the writes
 * @param totals - `Asset.quantity` per pool after the change
 * @param destinationFor - The single location a pool's change sent units to
 * @returns The pools whose custody or booking units moved, with what moved
 */
export async function rehomeCustodyForPlacementChanges(
  tx: CustodySourceTxClient,
  {
    organizationId,
    before,
    totals,
    destinationFor,
  }: {
    organizationId: string;
    before: Map<string, LoadedCustodySources>;
    totals: Map<string, number>;
    destinationFor: (assetId: string) => string | null | undefined;
  }
): Promise<Array<{ assetId: string; result: CustodyRehomeResult }>> {
  const assetIds = Array.from(before.keys());
  if (assetIds.length === 0) return [];

  // Booking rows do not change with a placement write, so only the custody
  // and placements are read again.
  const after = await loadCustodySourcesForAssets(
    tx,
    assetIds.map((id) => ({ id, total: totals.get(id) ?? 0 })),
    { organizationId, withBookingOut: false, everyAsset: true }
  );

  const results: Array<{ assetId: string; result: CustodyRehomeResult }> = [];
  for (const assetId of assetIds) {
    const beforeState = before.get(assetId);
    const afterState = after.get(assetId);
    if (!beforeState || !afterState) continue;

    const { moves, bookingMoves } = await planAndApplyRehome(tx, {
      assetId,
      organizationId,
      before: beforeState,
      after: afterState,
      bookingOut: beforeState.bookingOut,
      destinationLocationId: destinationFor(assetId),
    });
    if (moves.length === 0 && bookingMoves.length === 0) continue;

    results.push({
      assetId,
      result: {
        moves,
        bookingMoves,
        multiSource:
          hasMultipleSources(beforeState.state) ||
          hasMultipleSources(afterState.state),
      },
    });
  }
  return results;
}

/**
 * Units a source has left to hand out: placed there, minus already in custody
 * from there, minus out on a booking from there (NULL: the unplaced units
 * minus custody recorded against them). The DB-backed form of
 * `unitsLeftAtSource`, and the only way server code should ask the question.
 */
export async function unitsLeftAtLocation(
  tx: CustodySourceTxClient,
  {
    assetId,
    locationId,
    total,
  }: { assetId: string; locationId: string | null; total: number }
): Promise<number> {
  const { state } = await loadCustodySources(tx, { assetId, total });
  return unitsLeftAtSource(state, locationId);
}

/**
 * Applies re-home moves to the custody rows, merging into an existing row
 * for the same (holder, target) when there is one: the operator unique index
 * allows one row per holder per source.
 *
 * A whole row moving to a target with no existing row is re-pointed in place
 * so it keeps its id and `createdAt`.
 */
export async function applyCustodyRehome(
  tx: CustodySourceTxClient,
  { assetId, moves }: { assetId: string; moves: RehomeMove[] }
): Promise<void> {
  if (moves.length === 0) return;

  const rowIds = Array.from(new Set(moves.map((m) => m.rowId)));
  const current = await tx.custody.findMany({
    where: { id: { in: rowIds }, assetId, kitCustodyId: null },
    select: { id: true, quantity: true },
  });
  const quantityById = new Map(current.map((r) => [r.id, r.quantity]));

  for (const move of moves) {
    const rowQuantity = quantityById.get(move.rowId);
    if (rowQuantity == null || rowQuantity < move.quantity) {
      throw new ShelfError({
        cause: null,
        message: "Could not update the custody locations. Please try again.",
        additionalData: { assetId, move, rowQuantity },
        label: "Assets",
      });
    }

    const target = await tx.custody.findFirst({
      where: {
        assetId,
        teamMemberId: move.teamMemberId,
        locationId: move.toLocationId,
        // A re-homed unit lands at a location or in the unplaced units, never
        // in a row whose source was never recorded.
        sourceUnknown: false,
        kitCustodyId: null,
      },
      select: { id: true },
    });

    const wholeRow = rowQuantity === move.quantity;

    if (wholeRow && !target) {
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `move.rowId` comes from the operator custody rows this module read for `assetId`, inside the caller's locked transaction
      await tx.custody.update({
        where: { id: move.rowId },
        data: { locationId: move.toLocationId, sourceUnknown: false },
      });
      quantityById.delete(move.rowId);
      continue;
    }

    if (wholeRow) {
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same provenance as the update above
      await tx.custody.delete({ where: { id: move.rowId } });
      quantityById.delete(move.rowId);
    } else {
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same provenance as the update above
      await tx.custody.update({
        where: { id: move.rowId },
        data: { quantity: { decrement: move.quantity } },
      });
      quantityById.set(move.rowId, rowQuantity - move.quantity);
    }

    if (target) {
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `target.id` came from the asset-scoped findFirst above
      await tx.custody.update({
        where: { id: target.id },
        data: { quantity: { increment: move.quantity } },
      });
      quantityById.set(
        target.id,
        (quantityById.get(target.id) ?? 0) + move.quantity
      );
    } else {
      const created = await tx.custody.create({
        data: {
          assetId,
          teamMemberId: move.teamMemberId,
          locationId: move.toLocationId,
          quantity: move.quantity,
        },
        select: { id: true },
      });
      quantityById.set(created.id, move.quantity);
    }
  }
}

/** What a placement change did to the custody sources and booking units. */
export type CustodyRehomeResult = {
  /** Custody moves (what the asset note reports). */
  moves: RehomeMove[];
  /** Partial moves of booking units out on converted slices. */
  bookingMoves?: SourceMove[];
  /** Whether the pool was placed at two or more locations before or after the change. */
  multiSource: boolean;
};

/**
 * Makes custody and booking units out follow a placement change that
 * lowered, removed or collapsed a manual placement, without refusing it. See
 * `planSourceRehome` for the rules: booking units out on converted slices
 * move first, then custody under `planCustodyRehome`'s rules. Pending booking
 * holds never move; a hold left above its source becomes short. Call it
 * after the placement write, inside the same locked transaction, with the
 * state read before the write.
 *
 * Queries beyond today's custody re-home: one indexed probe for converted
 * booking slices out on the pool, plus their rows and one repository write
 * only when there are some.
 *
 * @param organizationId - The trusted workspace id of the pool
 * @param before - {@link loadCustodySources} output taken before the write
 * @param destinationLocationId - The single location the change sent units
 *   to (a move, or a whole-pool relocation). Omit when there is none.
 * @throws {ShelfError} 500 when the planned booking moves cannot be written
 */
export async function rehomeCustodyForPlacementChange(
  tx: CustodySourceTxClient,
  {
    assetId,
    organizationId,
    total,
    before,
    destinationLocationId,
  }: {
    assetId: string;
    organizationId: string;
    /** `Asset.quantity` after the change. */
    total: number;
    before: LoadedCustodySources;
    destinationLocationId?: string | null;
  }
): Promise<CustodyRehomeResult> {
  // Booking rows do not change with a placement write: one read serves both
  // sides of the plan.
  const [after, bookingOut] = await Promise.all([
    loadCustodySources(tx, { assetId, total }),
    loadBookingOutRows(tx, { organizationId, assetIds: [assetId] }),
  ]);
  const poolBookingOut = bookingOut.get(assetId);

  // Nothing out on the operator or booking axis: nothing can need a new home.
  if (after.rows.length === 0 && !poolBookingOut) {
    return { moves: [], multiSource: false };
  }

  const { moves, bookingMoves } = await planAndApplyRehome(tx, {
    assetId,
    organizationId,
    before,
    after,
    bookingOut: poolBookingOut,
    destinationLocationId,
  });

  return {
    moves,
    bookingMoves,
    multiSource:
      hasMultipleSources(before.state) || hasMultipleSources(after.state),
  };
}

/**
 * Writes the asset note that says where custody now belongs after a
 * placement change, e.g. "2 pcs in custody now belong at Studio." or
 * "1 pcs in custody are now unplaced.". Names of holders are kept out: the
 * phone shows recent notes to every role.
 *
 * Only written for pools placed at two or more locations, so a pool at one location
 * that moves wholesale changes nothing on screen. Best-effort: the placement
 * change has committed, so a failure is logged and swallowed.
 */
export async function createCustodyRehomeNote({
  result,
  asset,
  userId,
  organizationId,
}: {
  result: CustodyRehomeResult;
  asset: {
    id: string;
    type: AssetType;
    unitOfMeasure: string | null;
  };
  userId: string;
  organizationId: string;
}): Promise<void> {
  if (!result.multiSource || result.moves.length === 0) return;

  try {
    const byTarget = new Map<string | null, number>();
    for (const move of result.moves) {
      byTarget.set(
        move.toLocationId,
        (byTarget.get(move.toLocationId) ?? 0) + move.quantity
      );
    }

    const locationIds = Array.from(byTarget.keys()).filter(
      (id): id is string => id !== null
    );
    const [locations, user] = await Promise.all([
      locationIds.length
        ? db.location.findMany({
            where: { id: { in: locationIds }, organizationId },
            select: { id: true, name: true },
          })
        : Promise.resolve([] as Array<{ id: string; name: string }>),
      db.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
    ]);
    const nameById = new Map(locations.map((l) => [l.id, l.name]));

    const sentences = Array.from(byTarget.entries()).map(([toId, quantity]) => {
      const count = formatUnitCount(asset, quantity) ?? `${quantity} units`;
      if (toId === null) {
        return `**${count}** in custody are now unplaced.`;
      }
      const name = nameById.get(toId) ?? "another location";
      return `**${count}** in custody now belong at ${wrapLinkForNote(
        `/locations/${toId}`,
        name
      )}.`;
    });

    const lead = user
      ? `${wrapUserLinkForNote(user)} changed where this asset is placed.`
      : "The placements of this asset changed.";

    await createNote({
      content: [lead, ...sentences].join(" "),
      type: "UPDATE",
      userId,
      assetId: asset.id,
      organizationId,
    });
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to write the custody re-home note",
        additionalData: { assetId: asset.id, organizationId },
        label: "Assets",
      })
    );
  }
}

/**
 * A pool's sources as the pickers list them: one option per placement, then
 * "Unplaced" when there are unplaced units, each with what it has left. Reads
 * the names of the placements' locations, with the parent for disambiguation.
 *
 * @param args.state - The pool's sources, from {@link loadCustodySources}
 * @param args.organizationId - The pool's organization
 */
export async function loadCustodySourceOptions({
  state,
  organizationId,
}: {
  state: CustodySourceState;
  organizationId: string;
}): Promise<CustodySourceSummary["options"]> {
  const locations = await db.location.findMany({
    where: {
      id: { in: state.placements.map((p) => p.locationId) },
      organizationId,
    },
    select: { id: true, name: true, parent: { select: { name: true } } },
  });

  return buildCustodySourceOptions(
    state,
    locations.map((l) => ({
      id: l.id,
      name: l.name,
      parentName: l.parent?.name ?? null,
    }))
  );
}

/**
 * Builds a pool's "From location" options: whether it is placed at two or
 * more locations, and if so one option per location (and "Unplaced") with
 * what each has left. Reads placements, custody and booked-out units, plus
 * the location names only for a multi-source pool.
 *
 * Callers that also need the pool-wide availability use
 * {@link getCustodySourceSummary}; a caller that already derives it (the
 * mobile asset detail) reads this alone so availability is computed once.
 *
 * @param assetId - A pool already org-verified by the caller's loader
 * @param total - `Asset.quantity`
 */
export async function getCustodySourceOptions({
  assetId,
  organizationId,
  total,
}: {
  assetId: string;
  organizationId: string;
  total: number;
}): Promise<Pick<CustodySourceSummary, "multiSource" | "options">> {
  const { state } = await loadCustodySources(db, { assetId, total });

  if (!hasMultipleSources(state)) {
    return { multiSource: false, options: [] };
  }

  return {
    multiSource: true,
    options: await loadCustodySourceOptions({ state, organizationId }),
  };
}

/**
 * Builds the source summary the asset page loader ships to both entry points
 * of the Assign dialog (custody card and header actions) and to the Adjust
 * dialog, so they all show the same numbers: the options from
 * {@link getCustodySourceOptions} plus the pool-wide availability.
 *
 * @param assetId - A pool already org-verified by the caller's loader
 * @param total - `Asset.quantity`
 */
export async function getCustodySourceSummary({
  assetId,
  organizationId,
  total,
}: {
  assetId: string;
  organizationId: string;
  total: number;
}): Promise<CustodySourceSummary> {
  const [sources, { available }] = await Promise.all([
    getCustodySourceOptions({ assetId, organizationId, total }),
    computeCustodyAvailability(db, {
      assetId,
      organizationId,
      totalQuantity: total,
    }),
  ]);
  return { ...sources, poolAvailable: available };
}

/** What happened to units at a location, for its timeline note. */
export type CustodySourceNoteVerb =
  | "assigned"
  | "consumed"
  | "restocked"
  | "lost"
  | "added"
  | "removed"
  | "individualized";

/**
 * Writes a note on a location's timeline when units of a pool leave it into
 * custody, are used up from it, are restocked / lost there, or are made into
 * individual assets there. Holders are never named: the note says what
 * happened to the location's units.
 *
 * Only called for pools placed at two or more locations, so a pool at one location
 * adds nothing new to its location's timeline. Best-effort: the stock
 * change has committed, so a failure is logged and swallowed.
 */
export async function createCustodySourceLocationNote({
  userId,
  asset,
  locationId,
  locationName,
  quantity,
  verb,
}: {
  userId: string;
  asset: {
    id: string;
    title: string;
    type: AssetType;
    unitOfMeasure: string | null;
  };
  locationId: string;
  locationName: string | null;
  quantity: number;
  verb: CustodySourceNoteVerb;
}): Promise<void> {
  try {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    const actor = user ? wrapUserLinkForNote(user) : "Someone";
    const units = wrapAssetWithCountForNote(asset, quantity);
    const location = wrapLinkForNote(
      `/locations/${locationId}`,
      locationName ?? "this location"
    );

    const content = {
      assigned: `${actor} assigned ${units} from ${location} to custody.`,
      consumed: `${actor} marked ${units} from ${location} as used up.`,
      restocked: `${actor} restocked ${units} at ${location}.`,
      lost: `${actor} recorded ${units} as lost at ${location}.`,
      added: `${actor} added ${units} at ${location} (adjustment).`,
      removed: `${actor} removed ${units} from ${location} (adjustment).`,
      individualized: `${actor} created individual assets from ${units} at ${location}.`,
    }[verb];

    await createSystemLocationNote({ locationId, content, userId });
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to write the location note for a custody source",
        additionalData: { assetId: asset.id, locationId, verb },
        label: "Assets",
      })
    );
  }
}

/**
 * The " from <Location>" part of an Assign audit note. Empty for pools with
 * fewer than two sources, so their notes read exactly as they always have,
 * and empty when an older client named no source (nothing is known).
 */
export function assignSourceNoteSuffix(source: {
  locationId: string | null;
  locationName: string | null;
  explicit: boolean;
  multiSource: boolean;
}): string {
  if (!source.multiSource) return "";
  if (source.locationId) {
    return ` from ${wrapLinkForNote(
      `/locations/${source.locationId}`,
      source.locationName ?? "a location"
    )}`;
  }
  return source.explicit ? " from the unplaced units" : "";
}

/**
 * The " (2 from Camera Room, 1 unplaced)" part of a Release / Mark as
 * consumed audit note. Empty for pools with fewer than two sources.
 */
export function releaseSourceNoteSuffix({
  lines,
  multiSource,
}: {
  lines: Array<{
    locationId: string | null;
    locationName: string | null;
    quantity: number;
  }>;
  multiSource: boolean;
}): string {
  if (!multiSource || lines.length === 0) return "";
  const parts = lines.map((line) =>
    line.locationId
      ? `${line.quantity} from ${wrapLinkForNote(
          `/locations/${line.locationId}`,
          line.locationName ?? "a location"
        )}`
      : `${line.quantity} unplaced`
  );
  return ` (${parts.join(", ")})`;
}

/**
 * The " at <Location>" part of an Adjust audit note. Empty for pools with
 * fewer than two sources, and when no location was named.
 */
export function adjustLocationNoteSuffix(
  location: {
    locationId: string | null;
    locationName: string | null;
    multiSource: boolean;
  },
  locationWasNamed: boolean
): string {
  if (!location.multiSource || !locationWasNamed) return "";
  if (location.locationId) {
    return ` at ${wrapLinkForNote(
      `/locations/${location.locationId}`,
      location.locationName ?? "a location"
    )}`;
  }
  return " (unplaced units)";
}

/**
 * Ids of the pools at `locationId` that are placed at two or more distinct
 * manual locations: the only assets whose custody a location page splits by
 * source. Each manual placement row is one distinct location
 * (`AssetLocation_manual_unique`), so counting rows counts locations.
 *
 * @param locationId - The location the page is about
 * @param organizationIds - Workspaces the caller may read the location in
 */
export async function getMultiSourcePoolIdsAtLocation({
  locationId,
  organizationIds,
}: {
  locationId: string;
  organizationIds: string[];
}): Promise<string[]> {
  const rows = await db.assetLocation.groupBy({
    by: ["assetId"],
    where: {
      assetKitId: null,
      organizationId: { in: organizationIds },
      asset: {
        type: "QUANTITY_TRACKED",
        assetLocations: { some: { locationId } },
      },
    },
    having: { assetId: { _count: { gte: 2 } } },
  });
  return rows.map((row) => row.assetId);
}

/**
 * Custody that counts as "at this location" on a location page. A pool
 * placed at two or more locations counts only the custody taken from here.
 * Every other asset counts all of its custody, as it always has: individual
 * assets, pools at one location (with or without unplaced units, whose
 * custody may record no source) and kit-inherited rows.
 *
 * @param locationId - The location the page is about
 * @param multiSourcePoolIds - From {@link getMultiSourcePoolIdsAtLocation}
 */
export function custodyFromLocationWhere({
  locationId,
  multiSourcePoolIds,
}: {
  locationId: string;
  multiSourcePoolIds: string[];
}): Prisma.CustodyWhereInput {
  return {
    OR: [
      { assetId: { notIn: multiSourcePoolIds } },
      { locationId },
      { kitCustodyId: { not: null } },
    ],
  };
}

/**
 * Units in operator custody taken from one location, per quantity-tracked
 * asset, for the location page's "· N in custody". Only pools placed at two
 * or more locations appear in the result, so a pool at one location reads
 * there exactly as it always has.
 *
 * @param locationId - The location the page is about (already org-verified)
 * @param pools - The page's quantity-tracked assets with their totals
 * @returns `assetId -> units in custody from this location`, zero omitted
 */
export async function getCustodyFromLocationByPool({
  locationId,
  organizationId,
  pools,
}: {
  locationId: string;
  organizationId: string;
  pools: Array<{ id: string; total: number }>;
}): Promise<Record<string, number>> {
  if (pools.length === 0) return {};
  const poolIds = pools.map((pool) => pool.id);

  const [placements, custody] = await Promise.all([
    db.assetLocation.findMany({
      where: { assetId: { in: poolIds }, assetKitId: null, organizationId },
      select: { assetId: true, locationId: true, quantity: true },
    }),
    db.custody.groupBy({
      by: ["assetId"],
      where: {
        assetId: { in: poolIds },
        locationId,
        kitCustodyId: null,
        asset: { organizationId },
      },
      _sum: { quantity: true },
    }),
  ]);

  const result: Record<string, number> = {};
  for (const pool of pools) {
    const inCustody =
      custody.find((row) => row.assetId === pool.id)?._sum.quantity ?? 0;
    if (inCustody <= 0) continue;
    const state: CustodySourceState = {
      total: pool.total,
      placements: placements.filter((p) => p.assetId === pool.id),
      operatorCustody: [],
    };
    if (hasMultipleSources(state)) result[pool.id] = inCustody;
  }
  return result;
}
