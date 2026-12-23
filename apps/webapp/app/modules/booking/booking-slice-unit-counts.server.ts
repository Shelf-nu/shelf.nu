/**
 * Booking Slice Unit Counts
 *
 * Counts, for every quantity-tracked `BookingAsset` slice on a booking, how
 * many of its booked units have been checked out and how many have been
 * returned, consumed, lost or damaged. The booking overview renders these on
 * its rows and sorts on them, and the mobile booking detail orders its assets
 * by them, so both read them from here and never count a slice differently.
 *
 * Pure: the caller reads the slices, the disposition logs and the check-out
 * sessions, and keeps control of its own queries.
 *
 * @see {@link file://./checkout-attribution.ts} the session parser and the greedy attributor
 * @see {@link file://./checkout-attribution.ts} attributeCategorizedDispositionsByBookingAsset
 * @see {@link file://../../routes/_layout+/bookings.$bookingId.overview.tsx}
 * @see {@link file://../../routes/api+/mobile+/bookings.$bookingId.ts}
 */
import { resolveSentUnits } from "./checkin-receipt";
import {
  attributeCategorizedDispositionsByBookingAsset,
  attributeDispositionsByBookingAsset,
  attributeDispositionsOverDepartedUnits,
  computeDepartedUnitsBySlice,
  BOOKING_DISPOSITION_CATEGORIES,
  CATEGORY_FIELD,
  checkoutSessionsToLogsByAsset,
  compareSlicesForGreedyFill,
  isConvertedSliceMode,
  type CheckoutSession,
  type DispositionCategoryBreakdown,
} from "./checkout-attribution";

// Defined in the pure attribution module so readers that must not load the
// booking service (it would close an import cycle) can share it.
export { BOOKING_DISPOSITION_CATEGORIES } from "./checkout-attribution";

/** One of {@link BOOKING_DISPOSITION_CATEGORIES}. */
type BookingDispositionCategory =
  (typeof BOOKING_DISPOSITION_CATEGORIES)[number];

/** Narrows a `ConsumptionLog` category to the ones a disposition counts. */
function isBookingDispositionCategory(
  category: string
): category is BookingDispositionCategory {
  return (BOOKING_DISPOSITION_CATEGORIES as readonly string[]).includes(
    category
  );
}

/** One slice of a quantity-tracked asset on the booking. */
export type QtyBookingAssetRow = {
  /** The `BookingAsset.id`. */
  id: string;
  /** Units booked on this slice. */
  quantity: number;
  /** `null` for the standalone slice, the `AssetKit.id` for a kit-driven one. */
  assetKitId: string | null;
  /** When the slice last went out; `null` when it never did. */
  checkedOutAt: Date | string | null;
  /** Cumulative units the slice has sent out. */
  checkedOutQuantity: number | null;
  /**
   * `BookingAsset.sourceAllocation`. A converted slice's departures are its
   * counter alone (see `computeDepartedUnitsBySlice`); absent reads as LEGACY.
   */
  sourceAllocation?: string | null;
};

/** A `ConsumptionLog` row recorded against the booking. */
export type BookingDispositionLog = {
  assetId: string;
  /** The slice the log names, or `null` when it names only the asset. */
  bookingAssetId: string | null;
  category: string;
  quantity: number;
};

/** Per-slice unit counts, keyed by `BookingAsset.id`. */
export type BookingSliceUnitCounts = {
  /** Units each slice has checked out. */
  checkedOutByBookingAsset: Map<string, number>;
  /** Units each slice has had returned, consumed, lost or damaged. */
  dispositionedByBookingAsset: Map<string, number>;
  /** The same dispositioned units, split by category. */
  breakdownByBookingAsset: Map<string, DispositionCategoryBreakdown>;
};

/**
 * Drops the units of a slice's earlier trips from its disposition breakdown.
 *
 * A slice sends out more units than it booked only by going out again after
 * units came back, so every unit sent past the booked quantity was settled on
 * an earlier trip. Leaving those settlements in would count the slice back
 * while its units are out again, and count more units back than it booked.
 *
 * The logs carry no trip, so the earlier trips' units come off the returns
 * first: a slice goes out again with units that came back. A unit consumed,
 * lost or damaged on an earlier trip only comes off once the returns are used
 * up.
 *
 * Exact when the current trip sent the whole slice. When it sent only part of
 * it, the units sent past the booked quantity undercount the earlier trips, so
 * some of their returns stay in and read as back on this trip. The units still
 * out (sent minus dispositioned) stay exact either way; the logs carry no trip
 * to tell the two apart.
 *
 * @param breakdown - The slice's dispositions over every trip
 * @param earlierTripUnits - Units the slice sent past its booked quantity
 * @returns The dispositions of the slice's current trip
 */
function withoutEarlierTrips(
  breakdown: DispositionCategoryBreakdown,
  earlierTripUnits: number
): DispositionCategoryBreakdown {
  const current = { ...breakdown };
  let remaining = earlierTripUnits;
  for (const field of ["returned", "consumed", "lost", "damaged"] as const) {
    const drop = Math.min(current[field], remaining);
    current[field] -= drop;
    remaining -= drop;
  }
  return current;
}

/** One disposition log of an asset, as the attribution reads it. */
type SliceDispositionLog = {
  bookingAssetId: string | null;
  category: BookingDispositionCategory;
  quantity: number;
};

/**
 * Places an asset's dispositions on its slices over every trip they made, so
 * {@link withoutEarlierTrips} can then take the earlier trips off.
 *
 * A log that names its slice lands on it. Untagged logs are placed in passes,
 * standalone slices first in each, and each pass places only what the ones
 * before it could not:
 *
 * 1. The units each slice sent on the trip it is on: its booked units, but
 *    never more than it sent. A slice that never left takes nothing.
 * 2. The room a slice has from earlier trips: the units it sent minus those
 *    already on it.
 * 3. Each slice's booked units, for slices with no record of leaving (rows
 *    from before check-outs were recorded per slice).
 *
 * A slice that went out again therefore takes an untagged unit only when no
 * slice's current trip can hold it, and never a sibling's returns. A unit past
 * every slice's room lands nowhere.
 *
 * Untagged logs name neither a slice nor a trip, so the same logs can come
 * from different histories and no placement is right for all of them: when a
 * slice that went out again returned on every trip while a sibling is still
 * out, the sibling can read back. A log is untagged when it was written before
 * slices were tagged, when a check-in's units fit on no slice, or when its
 * slice is removed from the booking (the foreign key sets it to NULL).
 *
 * @param rows - The asset's slices on the booking
 * @param logs - The asset's disposition logs over every trip
 * @param sentByRow - Units each slice sent over every trip, by slice id
 * @returns Each slice's dispositions over every trip, by slice id
 */
function placeDispositionsOverEveryTrip(
  rows: QtyBookingAssetRow[],
  logs: SliceDispositionLog[],
  sentByRow: ReadonlyMap<string, number>
): Map<string, DispositionCategoryBreakdown> {
  const sent = (row: QtyBookingAssetRow) => sentByRow.get(row.id) ?? 0;
  /** The most units each pass lets a slice hold, counting what is on it. */
  const passLimits: Array<(row: QtyBookingAssetRow) => number> = [
    (row) => Math.min(row.quantity, sent(row)),
    (row) => sent(row),
    (row) => row.quantity,
  ];

  const [firstLimit, ...laterLimits] = passLimits;
  const breakdowns = attributeCategorizedDispositionsByBookingAsset({
    bookingAssetRows: rows.map((row) => ({
      ...row,
      quantity: firstLimit(row),
    })),
    consumptionLogs: logs,
  });
  const onSlice = (rowId: string) => {
    const placed = breakdowns.get(rowId);
    return placed
      ? placed.returned + placed.consumed + placed.lost + placed.damaged
      : 0;
  };

  for (const limit of laterLimits) {
    // What the passes so far left: every logged unit minus what is now on the
    // slices. A log naming a slice always lands, so only untagged units can be
    // left.
    const leftover = new Map<BookingDispositionCategory, number>();
    for (const log of logs) {
      leftover.set(
        log.category,
        (leftover.get(log.category) ?? 0) + log.quantity
      );
    }
    for (const breakdown of breakdowns.values()) {
      for (const category of BOOKING_DISPOSITION_CATEGORIES) {
        leftover.set(
          category,
          (leftover.get(category) ?? 0) - breakdown[CATEGORY_FIELD[category]]
        );
      }
    }
    const leftoverLogs: SliceDispositionLog[] = [...leftover]
      .filter(([, quantity]) => quantity > 0)
      .map(([category, quantity]) => ({
        bookingAssetId: null,
        category,
        quantity,
      }));
    if (leftoverLogs.length === 0) break;

    const placedThisPass = attributeCategorizedDispositionsByBookingAsset({
      bookingAssetRows: rows.map((row) => ({
        ...row,
        quantity: Math.max(0, limit(row) - onSlice(row.id)),
      })),
      consumptionLogs: leftoverLogs,
    });
    for (const [rowId, extra] of placedThisPass) {
      const breakdown = breakdowns.get(rowId);
      if (!breakdown) continue;
      breakdown.returned += extra.returned;
      breakdown.consumed += extra.consumed;
      breakdown.lost += extra.lost;
      breakdown.damaged += extra.damaged;
    }
  }
  return breakdowns;
}

/**
 * Units each slice sent out over every trip.
 *
 * A LEGACY slice: the Check out button writes no session, so a slice it sent
 * out is counted from its own markers. Sessions still place untagged scans on
 * the slices; whichever record says more units left wins. Both add up every
 * trip the slice makes.
 *
 * A converted slice (`isConvertedSliceMode`) reads its `checkedOutQuantity`
 * alone, as `computeDepartedUnitsBySlice` does: the counter is exact, and an
 * untagged claim is spread by each slice's current booked quantity, which
 * stops matching where the units went once a slice grows while out.
 *
 * @param rows - One asset's slices on the booking
 * @param checkedOut - The asset's check-out claims placed on those slices
 * @returns Units sent, by slice id
 */
function sentUnitsByRow(
  rows: QtyBookingAssetRow[],
  checkedOut: ReadonlyMap<string, number>
): Map<string, number> {
  return new Map(
    rows.map((row) => [
      row.id,
      isConvertedSliceMode(row.sourceAllocation)
        ? row.checkedOutQuantity ?? 0
        : Math.max(
            checkedOut.get(row.id) ?? 0,
            resolveSentUnits({
              quantity: row.quantity,
              checkedOutAt: row.checkedOutAt
                ? new Date(row.checkedOutAt)
                : null,
              checkedOutQuantity: row.checkedOutQuantity,
            })
          ),
    ])
  );
}

/**
 * Counts the checked-out and dispositioned units of every quantity-tracked
 * slice on a booking.
 *
 * A LEGACY slice's checked-out units are the larger of what its check-out
 * sessions put on it and what its own markers say left (`resolveSentUnits`):
 * the Check out button stamps the markers and writes no session. A converted
 * slice's are its `checkedOutQuantity` alone (see `sentUnitsByRow`). Both add up every trip
 * the slice makes, so the count is capped at the slice's booked units, and the
 * units sent past it come off its dispositions: they were settled on an earlier
 * trip, and only the current trip's units count as back.
 *
 * A log or session entry that names its slice lands on that slice. One that
 * names only the asset is spread across the asset's slices, standalone first:
 * a check-out entry up to each slice's booked quantity, a disposition over the
 * units each slice sent ({@link placeDispositionsOverEveryTrip}), since the
 * earlier trips only come off afterwards. Dispositions are spread
 * across all four
 * categories at once, because the slices' capacity is shared between them: a
 * pass per category would refill every slice for each category.
 *
 * Only assets in `bookingAssetRowsByAsset` are counted; sessions and logs for
 * any other asset are ignored. Every slice in the map gets an entry in each
 * result, zero when nothing names it.
 *
 * @param args.bookingAssetRowsByAsset - Each quantity-tracked asset's slices on
 *   the booking, keyed by asset id.
 * @param args.dispositionLogs - The booking's disposition logs for those
 *   assets.
 * @param args.checkoutSessions - The booking's `PartialBookingCheckout` rows.
 * @returns The per-slice counts, keyed by `BookingAsset.id`.
 */
export function computeBookingSliceUnitCounts({
  bookingAssetRowsByAsset,
  dispositionLogs,
  checkoutSessions,
}: {
  bookingAssetRowsByAsset: ReadonlyMap<string, QtyBookingAssetRow[]>;
  dispositionLogs: BookingDispositionLog[];
  checkoutSessions: CheckoutSession[];
}): BookingSliceUnitCounts {
  const logsByAsset = new Map<
    string,
    Array<{
      bookingAssetId: string | null;
      category: BookingDispositionCategory;
      quantity: number;
    }>
  >();
  for (const log of dispositionLogs) {
    if (!isBookingDispositionCategory(log.category)) continue;
    const logs = logsByAsset.get(log.assetId) ?? [];
    logs.push({
      bookingAssetId: log.bookingAssetId ?? null,
      category: log.category,
      quantity: log.quantity,
    });
    logsByAsset.set(log.assetId, logs);
  }

  // Parsed through the shared positional reader, so a session entry tagged with
  // its slice lands on it and an untagged one is spread.
  const checkoutLogsByAsset = checkoutSessionsToLogsByAsset(
    checkoutSessions,
    (assetId) => bookingAssetRowsByAsset.has(assetId)
  );

  const checkedOutByBookingAsset = new Map<string, number>();
  const dispositionedByBookingAsset = new Map<string, number>();
  const breakdownByBookingAsset = new Map<
    string,
    DispositionCategoryBreakdown
  >();

  // One asset's slices per call: an untagged entry is a single pool across the
  // rows it is handed, so two assets' rows together would share one pool.
  for (const [assetId, rows] of bookingAssetRowsByAsset) {
    const checkedOut = attributeDispositionsByBookingAsset({
      bookingAssetRows: rows,
      consumptionLogs: checkoutLogsByAsset.get(assetId) ?? [],
    });
    const sentByRow = sentUnitsByRow(rows, checkedOut);
    const breakdowns = placeDispositionsOverEveryTrip(
      rows,
      logsByAsset.get(assetId) ?? [],
      sentByRow
    );

    for (const row of rows) {
      const sent = sentByRow.get(row.id) ?? 0;
      // How far through the booking the slice is, so never past its booked
      // units.
      checkedOutByBookingAsset.set(row.id, Math.min(row.quantity, sent));

      const breakdown = withoutEarlierTrips(
        breakdowns.get(row.id) ?? {
          returned: 0,
          consumed: 0,
          lost: 0,
          damaged: 0,
        },
        Math.max(0, sent - row.quantity)
      );
      breakdownByBookingAsset.set(row.id, breakdown);
      dispositionedByBookingAsset.set(
        row.id,
        breakdown.returned +
          breakdown.consumed +
          breakdown.lost +
          breakdown.damaged
      );
    }
  }

  return {
    checkedOutByBookingAsset,
    dispositionedByBookingAsset,
    breakdownByBookingAsset,
  };
}

/** A stored check-out session, as naming its slices rewrites it. */
export type StoredCheckoutSession = CheckoutSession & { id: string };

/** A stored disposition log, as naming its slices splits it. */
export type StoredDispositionLog = BookingDispositionLog & {
  id: string;
  /** The signed change to stock, or `null` when the log moved none. */
  stockChange: number | null;
};

/** One part of a disposition log once it names the slice it belongs to. */
export type DispositionLogPart = {
  /** The slice, or `null` for units no slice has room for. */
  bookingAssetId: string | null;
  quantity: number;
  stockChange: number | null;
};

/** The untagged records of a booking, rewritten to name their slices. */
export type SliceNamingPlan = {
  /** Sessions whose entries changed, with their new arrays. */
  sessions: StoredCheckoutSession[];
  /**
   * Logs that changed. The first part stays on the log's row; every other
   * part is a new log with the same time, author and booking.
   */
  logs: Array<{ id: string; parts: DispositionLogPart[] }>;
};

/**
 * Names the slice of every check-out entry and disposition log of the given
 * assets that names none.
 *
 * Readers credit untagged records to slices when they read them, and not all
 * by the same rule. Once a slice is removed, its credit would move to the
 * slices that stay: a slice that never left would read as out, one still out
 * would read as back. Naming every record first leaves nothing to move, and
 * every reader then reads the same slices. A removal runs this, then takes the
 * removed slices' named records off the booking.
 *
 * Check-out entries are named up to each slice's booked units, the way every
 * reader credits them, so no slice's units out change.
 *
 * Dispositions follow the rule availability reads
 * ({@link computeUnitsStillOutBySlice}): every category together, each slice
 * up to the units it sent across all its trips. So no slice's units still out
 * change, which is what availability and units out per source show. Units
 * beyond what any slice sent change nothing that is out; they are named the
 * way the booking's slice counts place them
 * ({@link placeDispositionsOverEveryTrip}), so a removal cannot move them.
 *
 * Naming keeps what is out, not every displayed breakdown: where the booking's
 * slice counts and availability credit an untagged return to different slices
 * (one returned over several trips), the per-slice returned and consumed
 * figures on the booking page take the availability reading from then on.
 *
 * Entries and logs are named oldest first, slices in the order an untagged
 * claim fills them, and a record that spans slices is split. A split log keeps
 * its stock change summing to what it was. Units no slice has room for under
 * either rule stay untagged.
 *
 * @param args.bookingAssetRowsByAsset - Every slice of each asset to name,
 *   keyed by asset id
 * @param args.checkoutSessions - The booking's sessions, oldest first
 * @param args.dispositionLogs - The booking's disposition logs for those
 *   assets that still count on it, oldest first
 * @returns The sessions and logs to rewrite
 */
export function planSliceNaming({
  bookingAssetRowsByAsset,
  checkoutSessions,
  dispositionLogs,
}: {
  bookingAssetRowsByAsset: ReadonlyMap<string, QtyBookingAssetRow[]>;
  checkoutSessions: StoredCheckoutSession[];
  dispositionLogs: StoredDispositionLog[];
}): SliceNamingPlan {
  // Working copies with aligned arrays, made on first change. A short
  // `bookingAssetIds` reads as untagged, and a misaligned `quantities` as one
  // unit per entry, so the copy spells out what the reader already assumed.
  const changedSessions = new Map<string, StoredCheckoutSession>();
  const sessionCopy = (session: StoredCheckoutSession) => {
    const existing = changedSessions.get(session.id);
    if (existing) return existing;
    const assetIds = [...(session.assetIds ?? [])];
    const quantities =
      (session.quantities ?? []).length === assetIds.length
        ? [...session.quantities]
        : assetIds.map(() => 1);
    const bookingAssetIds = assetIds.map(
      (_, i) => (session.bookingAssetIds ?? [])[i] ?? ""
    );
    const copy = { id: session.id, assetIds, quantities, bookingAssetIds };
    changedSessions.set(session.id, copy);
    return copy;
  };
  const logParts = new Map<string, DispositionLogPart[]>();

  for (const [assetId, rows] of bookingAssetRowsByAsset) {
    const ordered = [...rows].sort(compareSlicesForGreedyFill);

    // Check-out entries: each slice's credit beyond the entries naming it.
    const claims =
      checkoutSessionsToLogsByAsset(
        checkoutSessions,
        (id) => id === assetId
      ).get(assetId) ?? [];
    const checkedOut = attributeDispositionsByBookingAsset({
      bookingAssetRows: rows,
      consumptionLogs: claims,
    });
    const claimShares = ordered.map((row) => ({
      sliceId: row.id,
      units: Math.max(
        0,
        (checkedOut.get(row.id) ?? 0) -
          claims
            .filter((claim) => claim.bookingAssetId === row.id)
            .reduce((sum, claim) => sum + claim.quantity, 0)
      ),
    }));
    for (const session of checkoutSessions) {
      const entryCount = (session.assetIds ?? []).length;
      for (let i = 0; i < entryCount; i++) {
        const entries = changedSessions.get(session.id) ?? session;
        if (entries.assetIds[i] !== assetId) continue;
        if ((entries.bookingAssetIds ?? [])[i]) continue;
        const aligned =
          (entries.quantities ?? []).length === entries.assetIds.length;
        let units = aligned ? entries.quantities[i] ?? 1 : 1;
        const parts: Array<{ sliceId: string; units: number }> = [];
        for (const share of claimShares) {
          if (units === 0) break;
          const take = Math.min(units, share.units);
          if (take === 0) continue;
          parts.push({ sliceId: share.sliceId, units: take });
          share.units -= take;
          units -= take;
        }
        if (parts.length === 0) continue;
        const copy = sessionCopy(session);
        // The entry keeps its place for the first part; units no slice has
        // room for stay on it untagged.
        const [first, ...rest] = parts;
        if (units > 0) {
          copy.quantities[i] = units;
          rest.unshift(first);
        } else {
          copy.quantities[i] = first.units;
          copy.bookingAssetIds[i] = first.sliceId;
        }
        for (const part of rest) {
          copy.assetIds.push(assetId);
          copy.quantities.push(part.units);
          copy.bookingAssetIds.push(part.sliceId);
        }
      }
    }

    // Dispositions: each slice's credit beyond the logs naming it, every
    // category together, by the rule the still-out reader uses (each slice
    // takes up to the units it sent, cumulative over its trips). Availability
    // and units out per source read that rule, so naming never moves a unit
    // between "out" and "back" for them.
    const assetLogs = dispositionLogs.filter(
      (log) =>
        log.assetId === assetId && isBookingDispositionCategory(log.category)
    );
    const disposed = attributeDispositionsOverDepartedUnits({
      slices: rows,
      departedBySlice: computeDepartedUnitsBySlice({
        slices: rows,
        checkoutClaims: claims,
      }),
      dispositions: assetLogs.map((log) => ({
        bookingAssetId: log.bookingAssetId ?? null,
        quantity: log.quantity,
      })),
    });
    const shares = ordered.map((row) => ({
      sliceId: row.id,
      units: Math.max(
        0,
        (disposed.get(row.id) ?? 0) -
          assetLogs
            .filter((log) => log.bookingAssetId === row.id)
            .reduce((sum, log) => sum + log.quantity, 0)
      ),
    }));
    // Logs in the order they were read (oldest first), each split over the
    // slices with room left.
    const partsByLog = new Map<
      string,
      Array<{ bookingAssetId: string | null; quantity: number }>
    >();
    for (const log of assetLogs) {
      if (log.bookingAssetId) continue;
      partsByLog.set(log.id, takeFromShares(log.quantity, shares));
    }

    // Units beyond what any slice sent (more came back than went out) have no
    // room under that rule and change no slice's units out. The booking's
    // slice counts still place them, so they are named the way those counts
    // do, or a removal would move them between the slices that stay.
    const named = assetLogs.flatMap((log) =>
      (
        partsByLog.get(log.id) ?? [
          { bookingAssetId: log.bookingAssetId, quantity: log.quantity },
        ]
      ).map((part) => ({
        bookingAssetId: part.bookingAssetId ?? null,
        category: log.category as BookingDispositionCategory,
        quantity: part.quantity,
      }))
    );
    const placed = placeDispositionsOverEveryTrip(
      rows,
      named,
      sentUnitsByRow(rows, checkedOut)
    );
    for (const category of BOOKING_DISPOSITION_CATEGORIES) {
      const overflowShares = ordered.map((row) => ({
        sliceId: row.id,
        units: Math.max(
          0,
          (placed.get(row.id)?.[CATEGORY_FIELD[category]] ?? 0) -
            named
              .filter(
                (part) =>
                  part.bookingAssetId === row.id && part.category === category
              )
              .reduce((sum, part) => sum + part.quantity, 0)
        ),
      }));
      for (const log of assetLogs) {
        if (log.category !== category) continue;
        const parts = partsByLog.get(log.id);
        const leftover = parts?.find((part) => part.bookingAssetId === null);
        if (!parts || !leftover) continue;
        const more = takeFromShares(leftover.quantity, overflowShares);
        partsByLog.set(log.id, [
          ...parts.filter((part) => part !== leftover),
          ...more,
        ]);
      }
    }

    for (const log of assetLogs) {
      const parts = partsByLog.get(log.id);
      // A log no slice has room for stays as it is.
      if (!parts || parts.every((part) => part.bookingAssetId === null)) {
        continue;
      }
      logParts.set(log.id, withStockChange(mergeParts(parts), log));
    }
  }

  return {
    sessions: [...changedSessions.values()],
    logs: [...logParts].map(([id, parts]) => ({ id, parts })),
  };
}

/**
 * Takes `units` from the shares in order, each up to what it has left, and
 * returns the parts taken; units no share has room for come back as one
 * untagged part.
 */
function takeFromShares(
  units: number,
  shares: Array<{ sliceId: string; units: number }>
): Array<{ bookingAssetId: string | null; quantity: number }> {
  const parts: Array<{ bookingAssetId: string | null; quantity: number }> = [];
  let left = units;
  for (const share of shares) {
    if (left === 0) break;
    const take = Math.min(left, share.units);
    if (take === 0) continue;
    parts.push({ bookingAssetId: share.sliceId, quantity: take });
    share.units -= take;
    left -= take;
  }
  if (left > 0) parts.push({ bookingAssetId: null, quantity: left });
  return parts;
}

/** Joins parts naming the same slice, keeping the untagged one last. */
function mergeParts(
  parts: Array<{ bookingAssetId: string | null; quantity: number }>
): Array<{ bookingAssetId: string | null; quantity: number }> {
  const bySlice = new Map<string | null, number>();
  for (const part of parts) {
    bySlice.set(
      part.bookingAssetId,
      (bySlice.get(part.bookingAssetId) ?? 0) + part.quantity
    );
  }
  const merged = [...bySlice]
    .filter(([sliceId]) => sliceId !== null)
    .map(([bookingAssetId, quantity]) => ({ bookingAssetId, quantity }));
  const untagged = bySlice.get(null);
  return untagged
    ? [...merged, { bookingAssetId: null, quantity: untagged }]
    : merged;
}

/**
 * Shares a log's stock change over its parts in proportion to their units,
 * rounded toward zero, the last part taking the rest so the parts sum to it.
 */
function withStockChange(
  parts: Array<{ bookingAssetId: string | null; quantity: number }>,
  log: StoredDispositionLog
): DispositionLogPart[] {
  let left = log.stockChange;
  return parts.map((part, i) => {
    if (log.stockChange === null || left === null) {
      return { ...part, stockChange: null };
    }
    const stockChange =
      i === parts.length - 1
        ? left
        : Math.trunc((log.stockChange * part.quantity) / log.quantity);
    left -= stockChange;
    return { ...part, stockChange };
  });
}
