/**
 * Asset Availability Primitive
 *
 * Single source of truth for "how many units of a QUANTITY_TRACKED asset are
 * available", windowed by booking date-overlap. Replaces the six divergent
 * inline availability formulas that previously lived across the asset
 * overview, booking pickers, and quantity-adjustment routes — each of which
 * computed a slightly different (and sometimes wrong) number.
 *
 * Exports, in dependency order:
 *   - {@link peakConcurrent} — pure interval-sweep primitive (no I/O).
 *   - {@link overCommittedWindows} — sibling pure sweep that returns the
 *     actual time RANGES where concurrent demand exceeds a total, instead of
 *     just the peak number. Powers the bookings-list "Stock conflict" pill
 *     (`~/modules/booking/stock-conflicts.server`).
 *   - {@link getAssetAvailability} — the windowed availability read (I/O).
 *   - {@link getAssetAvailabilityBatch} — the same read for MANY assets in a
 *     fixed small number of queries (no N+1 fan-out).
 *   - {@link buildInsufficientStockMessage} — standardized shortfall copy.
 *   - {@link assertAssetQuantityAvailable} — directional write guard, single asset.
 *   - {@link assertAssetQuantitiesAvailable} — plural sibling: validates MANY
 *     assets in ONE batched read, aggregating every shortfall into one error.
 *   - {@link assertAssetQuantityNotBelowReservations} — STOCK-LOWERING guard:
 *     blocks reducing `Asset.quantity` itself below what's already committed
 *     to custody, kits, or active bookings (the inverse direction from the
 *     two guards above, which police booking-side reservation increases).
 *
 * ## Windowed-occupancy model (ONGOING/OVERDUE, not "checked-out forever")
 *
 * A checked-out unit is NOT gone forever — it is expected back by its
 * booking's `to` date. So ONGOING bookings are treated exactly like RESERVED
 * ones: their real `[from, to]` window competes for the pool only while that
 * window is relevant. A booking that already ended before the TARGET window
 * even starts (e.g. an ONGOING booking returning Jul29, checked against a
 * booking starting Jul30) must NOT reduce that target window's availability —
 * see {@link resolveIntervalTo} and the reserved-rows query's `booking.OR`.
 *
 * OVERDUE is the one exception: an overdue-not-yet-returned booking has
 * blown past its `to` with no logged return, so there is no known date it
 * stops competing for the pool. OVERDUE rows are (a) fetched regardless of
 * the target window (they might return at any moment, so they must be
 * considered for every window, not just ones that literally overlap their
 * stale `to`) and (b) given a sentinel `to` far in the future so the
 * peak-concurrent sweep treats them as occupying every current/future window
 * until an explicit check-in changes their status.
 *
 * `checkedOut` (physically-off-the-shelf-right-now) is kept ONLY for the
 * physical-now headline ({@link AssetAvailability.physicalAvailable}) — it is
 * deliberately NOT subtracted a second time in `bookable`, because ONGOING/
 * OVERDUE occupancy is already fully captured via `reserved`'s windowed sweep
 * above. Subtracting both was the original modeling bug: every ONGOING/
 * OVERDUE unit was treated as permanently unavailable to EVERY window,
 * including windows that start after the booking's own return date.
 *
 * `bookable` is intentionally **signed** (can be negative) — callers that
 * display it must clamp for presentation; the primitive itself never clamps,
 * so write guards can distinguish "already over-committed" from "exactly at
 * capacity" (see {@link assertAssetQuantityAvailable}'s directional rule,
 * the #2725 recovery fix).
 *
 * @see superpowers/2026-07-27-qt-availability-unification-plan.md
 */

import type { BookingSourceAllocation, Prisma } from "@prisma/client";
import { BookingStatus } from "@prisma/client";
import {
  checkQuantityAvailable,
  computeAvailability,
  overCommittedWindows as overCommittedWindowsCore,
} from "@shelf/quantity-control";
import { db } from "~/database/db.server";
import { computeCheckedOutBreakdownForAsset } from "~/modules/booking/checked-out.server";
import type {
  CheckoutAttributionLog,
  CheckoutSession,
  DispositionShareUnits,
} from "~/modules/booking/checkout-attribution";
import {
  checkoutSessionsToLogsByAsset,
  computeUnitsStillOutBySlice,
  groupDispositionsForStillOut,
} from "~/modules/booking/checkout-attribution";
import { isReservationExpired } from "~/modules/booking/helpers";
import { COUNTS_ON_BOOKING } from "~/modules/consumption-log/constants";
import {
  computeAvailableQuantity,
  type AvailableQuantityClient,
} from "~/modules/consumption-log/service.server";
import type { ErrorLabel } from "~/utils/error";
import { ShelfError } from "~/utils/error";
import {
  ACTIVE_BOOKING_STATUSES,
  assertAssetQuantityNotBelowReservations,
  buildActiveBookingWhere,
  computeCustodyAvailability,
  convertedStandaloneIds,
  isConvertedSlice,
  loadRemainingReservationBySlice,
  loggedUnitsByReservationRow,
  peakConcurrent,
  RESERVATION_REDUCING_CATEGORIES,
  reservedUnitsStillHeld,
  resolveIntervalTo,
} from "./availability-primitives.server";
import type {
  AssertAssetQuantityNotBelowReservationsTxClient,
  AvailabilityInterval,
  ConvertedSliceRowsClient,
  CustodyAvailability,
  CustodyAvailabilityClient,
} from "./availability-primitives.server";

const label: ErrorLabel = "Assets";

// These symbols physically live in the dependency-free
// `./availability-primitives.server` leaf (see that file's header for the
// import-cycle rationale). Re-exported here so this module remains the single
// public entrypoint every consumer imports the QT-availability domain from.
export {
  ACTIVE_BOOKING_STATUSES,
  assertAssetQuantityNotBelowReservations,
  buildActiveBookingWhere,
  computeCustodyAvailability,
  loggedUnitsByReservationRow,
  peakConcurrent,
  RESERVATION_REDUCING_CATEGORIES,
  reservedUnitsStillHeld,
  resolveIntervalTo,
};
export type {
  AssertAssetQuantityNotBelowReservationsTxClient,
  AvailabilityInterval,
  CustodyAvailability,
  CustodyAvailabilityClient,
};

/**
 * Sibling sweep to {@link peakConcurrent}: instead of collapsing the whole
 * timeline down to a single peak number, returns every time RANGE where the
 * running concurrent quantity is STRICTLY GREATER than `total` (i.e. a
 * genuine over-commitment, not merely "at capacity"). Empty when the running
 * sum never exceeds `total`.
 *
 * The event-sweep itself is owned by `@shelf/quantity-control` — the same
 * O(n log n) walk as {@link peakConcurrent} (same events, same
 * releases-before-claims tie-break, same timestamp-grouped batching, same
 * adjacent-window merging). The package's primitive additionally tags each
 * window with the `peak` level reached inside it; this module's public
 * contract has always been `{from, to}` only (and its callers/tests depend on
 * exactly that shape), so the extra `peak` field is projected away here. The
 * `from`/`to` boundaries are byte-identical to the package's.
 *
 * @param intervals - committed booking intervals (already filtered to the assets/pool in question)
 * @param total - the asset's total quantity; the threshold intervals must NOT exceed
 * @returns the `[from, to)` ranges where concurrent demand exceeded `total` (empty for none)
 */
export function overCommittedWindows(
  intervals: AvailabilityInterval[],
  total: number
): Array<{ from: Date; to: Date }> {
  return overCommittedWindowsCore(intervals, total).map(({ from, to }) => ({
    from,
    to,
  }));
}

/* -------------------------------------------------------------------------- */
/*                            getAssetAvailability                            */
/* -------------------------------------------------------------------------- */

/**
 * Minimal Prisma surface {@link getAssetAvailability} needs. Both the
 * extended top-level client and an interactive transaction client satisfy
 * this structurally, so callers can pass either without type gymnastics
 * (same approach as `OrgValidationTxClient` / `RecordEventTxClient` — see
 * `~/utils/org-validation.server` and `~/modules/activity-event/service.server`).
 */
export type PrismaClientOrTx = {
  assetKit: {
    aggregate: (args: {
      where: Prisma.AssetKitWhereInput;
      _sum: { quantity: true };
    }) => Promise<{ _sum: { quantity: number | null } }>;
  };
  bookingAsset: {
    findMany: (args: {
      where: Prisma.BookingAssetWhereInput;
      select: {
        // `id` and `assetKitId` place each logged unit on the slice it was
        // logged on; see `loggedUnitsByReservationRow`.
        id: true;
        bookingId: true;
        quantity: true;
        assetKitId: true;
        checkedOutAt: true;
        sourceAllocation: true;
        // Sizes a slice that came back and went out again; see
        // `reservedUnitsStillHeld`.
        checkedOutQuantity: true;
        booking: { select: { from: true; to: true; status: true } };
      };
    }) => Promise<
      Array<{
        id?: string;
        bookingId: string;
        quantity: number;
        assetKitId?: string | null;
        checkedOutAt?: Date | null;
        sourceAllocation?: BookingSourceAllocation;
        checkedOutQuantity?: number | null;
        booking: { from: Date; to: Date; status: BookingStatus } | null;
      }>
    >;
  };
  /** Source rows of converted standalone slices (see the reserved read). */
  bookingAssetSource: ConvertedSliceRowsClient["bookingAssetSource"];
  consumptionLog: {
    /**
     * The checked-out read (`computeCheckedOutBreakdownForAsset`): the RETURN /
     * CONSUME / LOSS / DAMAGE logs on the asset's active bookings, with their
     * slice tag.
     */
    findMany: (args: {
      where: Prisma.ConsumptionLogWhereInput;
      select: { bookingId: true; bookingAssetId: true; quantity: true };
    }) => Promise<
      Array<{
        bookingId: string | null;
        bookingAssetId: string | null;
        quantity: number;
      }>
    >;
    groupBy: (args: {
      by: ["bookingAssetId", "bookingId"];
      where: Prisma.ConsumptionLogWhereInput;
      _sum: { quantity: true };
    }) => Promise<
      Array<{
        bookingAssetId?: string | null;
        bookingId: string | null;
        _sum: { quantity: number | null };
      }>
    >;
  };
};

/**
 * A date range to window reservation queries by. `null` (or omitted) means
 * "no window" — reservations are summed informationally rather than peaked.
 */
export type AssetAvailabilityWindow = { from: Date; to: Date } | null;

/** The full availability breakdown for a single QUANTITY_TRACKED asset. */
export type AssetAvailability = {
  /** `Asset.quantity` — total units owned. */
  total: number;
  /** Units currently held by operator custody (`kitCustodyId IS NULL`). */
  inCustody: number;
  /** Σ `AssetKit.quantity` — units currently allocated into kits. */
  inKits: number;
  /**
   * Units physically checked out RIGHT NOW on ONGOING/OVERDUE bookings,
   * window-independent — the physical-now headline figure. Used for
   * {@link physicalAvailable} only; deliberately NOT subtracted again in
   * {@link bookable} (see the module doc's "windowed-occupancy model" note —
   * that double-subtraction was the original modeling bug).
   */
  checkedOut: number;
  /**
   * Standalone (non-kit-driven) reserved units competing for this pool.
   * With a `window`, this is the peak-concurrent quantity across
   * overlapping RESERVED/ONGOING reservations plus any OVERDUE reservation
   * (sentinel-extended — see {@link resolveIntervalTo}), computed by
   * {@link peakConcurrent}. A booking that already ended before the window
   * starts does NOT contribute. Without a window, it's the CONSERVATIVE Σ of
   * every active commitment's remaining (checked-out units included), so a
   * dateless `bookable` never over-promises.
   */
  reserved: number;
  /**
   * Window-agnostic Σ of remaining quantity across UPCOMING (RESERVED-status)
   * bookings only. ONGOING/OVERDUE units are physically out (or in progress)
   * and are reported via `checkedOut` / "Checked out (bookings)", so they are
   * deliberately excluded here — otherwise a checked-out booking would both
   * inflate this "committed, still on the shelf" figure AND be miscounted as
   * an "upcoming booking" in the tooltip. An expired reservation (RESERVED,
   * end passed, never checked out) is not upcoming and is excluded too.
   */
  reservedTotal: number;
  /** Count of distinct UPCOMING (RESERVED) bookings contributing to `reservedTotal`. */
  reservingBookingCount: number;
  /** `total − inCustody − inKits − checkedOut` — physical-now headline. */
  physicalAvailable: number;
  /**
   * `total − inCustody − inKits − reserved`. **Signed** — never clamped
   * here. A negative value means the pool is already over-committed;
   * callers clamp to 0 only when displaying the number, never before using
   * it in a write guard (see {@link assertAssetQuantityAvailable}). Does
   * NOT separately subtract `checkedOut` — ONGOING/OVERDUE occupancy is
   * already fully captured in `reserved`'s windowed sweep (see the module
   * doc).
   */
  bookable: number;
};

/** Arguments for {@link getAssetAvailability}. */
type GetAssetAvailabilityArgs = {
  /** The asset to compute availability for. */
  assetId: string;
  /** Caller's organization — scopes every reservation/kit query. */
  organizationId: string;
  /** Optional booking window to peak-concurrent the reserved quantity over. */
  window?: AssetAvailabilityWindow;
  /** Exclude this booking's own reservation from the computed sums. */
  excludeBookingId?: string;
  /** Prisma client or active transaction; defaults to the global `db`. */
  db?: PrismaClientOrTx;
};

/**
 * Computes the full windowed availability breakdown for a QUANTITY_TRACKED
 * asset. This is the single primitive every read surface and write guard in
 * the QT-availability system consumes — see the module doc for the full
 * windowed-occupancy rationale.
 *
 * Formula:
 * ```
 * physicalAvailable = total − inCustody − inKits − checkedOut
 * bookable           = total − inCustody − inKits − reserved
 * reservedTotal      = Σ(remaining across RESERVED bookings whose end is ahead)
 * ```
 *
 * `checkedOut` feeds ONLY `physicalAvailable` (the physical-now headline) —
 * it is NOT subtracted again in `bookable`. `reserved` is windowed: with a
 * `window`, RESERVED/ONGOING reservations are peak-concurrent swept over
 * their real `[from, to]` (see {@link peakConcurrent}) so a booking that
 * already ended before the window starts doesn't reduce it; OVERDUE
 * reservations are swept with a sentinel `to` (see {@link resolveIntervalTo})
 * so an unreturned unit keeps occupying every current/future window. Without
 * a `window`, `reserved` is the conservative Σ of every active commitment
 * (checked-out included) so a dateless `bookable` never over-promises.
 * `reservedTotal`/`reservingBookingCount` are the informational
 * "Reserved (bookings)" figure — UPCOMING (RESERVED) bookings only, disjoint
 * from `checkedOut`.
 *
 * Only standalone reservations (`assetKitId IS NULL`) are summed: kit-driven
 * slices are already accounted for via `inKits` and must never be summed
 * twice. The remaining quantity is picked per (booking, asset) group:
 * - A LEGACY row is its quantity minus its own already-logged
 *   RETURN/CONSUME/LOSS/DAMAGE units (partial check-in writes `ConsumptionLog`
 *   rows without decrementing `BookingAsset.quantity`). Kit-driven LEGACY rows
 *   are still read, so each logged unit is taken off the slice it was logged
 *   on and never off a sibling ({@link loggedUnitsByReservationRow}).
 * - An AUTO / MANUAL row of a converted group holds its source rows'
 *   `sum(quantity - releasedQuantity)`, UNASSIGNED included; its logs are not
 *   read.
 * All rows feed one interval list, and each remaining is clamped at 0 as
 * defence-in-depth.
 *
 * @param args.assetId - The asset to compute availability for.
 * @param args.organizationId - Caller's organization (scopes every query).
 * @param args.window - Optional booking window to peak the reserved quantity over.
 * @param args.excludeBookingId - Exclude this booking's own reservation from the sums.
 * @param args.db - Prisma client or active transaction; defaults to the global `db`.
 * @returns The full {@link AssetAvailability} breakdown.
 * @throws {ShelfError} If the underlying queries fail.
 */
export async function getAssetAvailability({
  assetId,
  organizationId,
  window = null,
  excludeBookingId,
  db: dbOrTx,
}: GetAssetAvailabilityArgs): Promise<AssetAvailability> {
  // Cast through `unknown`: the real extended Prisma client's delegate
  // methods are deeply generic (return type inferred from `select`), while
  // `PrismaClientOrTx` is a plain structural type for this module's exact
  // queries only. Calling through a `PrismaClientOrTx | ExtendedPrismaClient`
  // union (no cast) breaks TS's overload/select-based inference — same
  // rationale as `computeCheckedOutForAsset`'s `tx: any` parameter below.
  const client = (dbOrTx ?? db) as unknown as PrismaClientOrTx;
  try {
    const [{ total, inCustody }, inKitsAgg, checkedOutBreakdown] =
      await Promise.all([
        // Pass the active client so `total`/`inCustody` read from the SAME
        // transaction as the rest of this availability computation (matters when
        // a write guard calls this inside a row-locked tx — see the param doc).
        // `client` is the real db/tx behind the module's minimal `PrismaClientOrTx`
        // structural type, so it genuinely carries the `asset`/`custody` delegates
        // `AvailableQuantityClient` needs — same `as unknown as` bridge this
        // module already uses for its clients (see the cast above).
        computeAvailableQuantity(
          assetId,
          client as unknown as AvailableQuantityClient
        ),
        client.assetKit.aggregate({
          where: { assetId, organizationId },
          _sum: { quantity: true },
        }),
        computeCheckedOutBreakdownForAsset(client, assetId, organizationId),
      ]);
    const inKits = inKitsAgg._sum.quantity ?? 0;
    // #2790 ③: `physicalAvailable` must subtract only the STANDALONE
    // checked-out units — kit-driven checkout is already covered by `inKits`,
    // so subtracting the full checked-out here (as before) double-counts
    // kit-driven units and can drive the headline negative. The DISPLAYED
    // `checkedOut` field below keeps the FULL count so that number is unchanged.
    const checkedOut = checkedOutBreakdown.total;
    const standaloneCheckedOut = checkedOutBreakdown.standalone;

    /**
     * Where clause for the asset's reservation rows. Kit-driven slices are
     * fetched too, for attribution only: a unit logged on one must not be
     * taken off the standalone slice. They are skipped when summing, because
     * `inKits` already counts their units.
     */
    const bookingAssetWhere: Prisma.BookingAssetWhereInput = {
      assetId,
      booking: buildActiveBookingWhere(organizationId, window),
    };
    if (excludeBookingId) {
      bookingAssetWhere.bookingId = { not: excludeBookingId };
    }

    const reservedRows = await client.bookingAsset.findMany({
      where: bookingAssetWhere,
      select: {
        id: true,
        bookingId: true,
        quantity: true,
        assetKitId: true,
        checkedOutAt: true,
        sourceAllocation: true,
        checkedOutQuantity: true,
        booking: { select: { from: true, to: true, status: true } },
      },
    });

    let reservedTotal = 0;
    let allActiveRemaining = 0;
    const reservingBookingIds = new Set<string>();
    const intervals: AvailabilityInterval[] = [];

    if (reservedRows.length > 0) {
      // A group is all LEGACY or has no LEGACY slice, so a row's own mode
      // answers for its group. LEGACY rows keep their kit-driven siblings for
      // attribution; converted standalone rows read their source rows.
      const legacyRows = reservedRows.filter(
        (r) => !isConvertedSlice(r.sourceAllocation)
      );
      const bookingIds = legacyRows.map((r) => r.bookingId);

      /**
       * LEGACY rows: already-logged disposition quantities for this asset,
       * per slice (RETURN/CONSUME/LOSS/DAMAGE reduce the reservation
       * footprint; CHECKOUT does not, it's a custody handoff, not a
       * reduction). Converted rows (AUTO / MANUAL) read their source rows'
       * remaining reservation instead, where those logs are already
       * released. Both lanes run only when such rows exist.
       */
      const [loggedGroups, convertedRemaining] = await Promise.all([
        bookingIds.length === 0
          ? Promise.resolve([])
          : client.consumptionLog.groupBy({
              by: ["bookingAssetId", "bookingId"],
              where: {
                ...COUNTS_ON_BOOKING,
                assetId,
                bookingId: { in: bookingIds },
                category: { in: [...RESERVATION_REDUCING_CATEGORIES] },
              },
              _sum: { quantity: true },
            }),
        loadRemainingReservationBySlice(
          client,
          organizationId,
          convertedStandaloneIds(reservedRows.filter((r) => !r.assetKitId))
        ),
      ]);

      const loggedByRow = loggedUnitsByReservationRow(legacyRows, loggedGroups);

      for (const row of reservedRows) {
        // Counted via `inKits`; fetched for attribution only.
        if (row.assetKitId) continue;
        // A converted slice holds what its source rows have not released.
        // A LEGACY slice is never negative, and never below the units it has
        // out right now: a slice returned in full and checked out again
        // still holds the units of its second trip.
        const remaining = isConvertedSlice(row.sourceAllocation)
          ? convertedRemaining.get(row.id ?? "") ?? 0
          : reservedUnitsStillHeld(
              {
                quantity: row.quantity,
                checkedOutQuantity: row.checkedOutQuantity ?? null,
              },
              loggedByRow.get(row) ?? 0
            );
        if (remaining === 0) continue;

        // Every active booking occupies its window for the peak-concurrency
        // sweep (and the windowless conservative `reserved` below).
        allActiveRemaining += remaining;

        // "Reserved (bookings)" is informational and means UPCOMING
        // commitments — RESERVED-status bookings only. ONGOING/OVERDUE units
        // are physically out (or in progress) and surface via `checkedOut` /
        // "Checked out (bookings)"; counting them here would double-report and
        // inflate the booking count (e.g. show "2 upcoming bookings" when one
        // is already checked out). An expired reservation (end passed, never
        // checked out) is not upcoming either, so it is left out, as on every
        // other quantity surface (`isReservationExpired`).
        if (
          row.booking?.status === BookingStatus.RESERVED &&
          !isReservationExpired(row.booking.status, row.booking.to)
        ) {
          reservedTotal += remaining;
          reservingBookingIds.add(row.bookingId);
        }

        if (window) {
          // A row with no window on its own booking can't be placed on the
          // timeline — treat it as spanning (and therefore always
          // concurrent within) the query window, the conservative reading.
          const from = row.booking?.from ?? window.from;
          const to = resolveIntervalTo(
            row.booking?.status,
            row.booking?.to,
            window.to
          );
          intervals.push({ from, to, qty: remaining });
        }
      }
    }

    // `reservedTotal` counts only RESERVED (upcoming) bookings, which have no
    // checked-out units, so it's inherently disjoint from `checkedOut` — no
    // netting needed.
    //
    // Windowless `reserved` (drives `bookable` when no dates are in scope, e.g.
    // add-to-existing) stays CONSERVATIVE: subtract every active commitment,
    // including checked-out ONGOING/OVERDUE units.
    const reserved = window ? peakConcurrent(intervals) : allActiveRemaining;
    // Signed headline figures come from the pure package formula:
    //   physicalAvailable = total − inCustody − inKits − checkedOut
    //   bookable          = total − inCustody − inKits − reservedPeak
    // `bookable` deliberately subtracts `reserved` (mapped to `reservedPeak`),
    // NOT `checkedOut` a second time — ONGOING/OVERDUE occupancy is already
    // captured in `reserved`'s windowed sweep (see the module doc).
    //
    // #2790 ③: feed the STANDALONE checked-out into `computeAvailability` so
    // `physicalAvailable` subtracts only free-pool units off the shelf — the
    // kit-driven ones are already subtracted via `inKits`. The full
    // `checkedOut` is restored on the returned struct below (display value).
    const { physicalAvailable, bookable } = computeAvailability({
      total,
      inCustody,
      inKits,
      reservedPeak: reserved,
      checkedOut: standaloneCheckedOut,
    });

    return {
      total,
      inCustody,
      inKits,
      checkedOut,
      reserved,
      reservedTotal,
      reservingBookingCount: reservingBookingIds.size,
      physicalAvailable,
      bookable,
    };
  } catch (cause) {
    if (cause instanceof ShelfError) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while computing asset availability. Please try again or contact support.",
      additionalData: { assetId, organizationId, excludeBookingId },
      label,
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                         getAssetAvailabilityBatch                          */
/* -------------------------------------------------------------------------- */

/**
 * Minimal Prisma surface {@link getAssetAvailabilityBatch} needs. Deliberately
 * a SEPARATE type from {@link PrismaClientOrTx} (the singular primitive's
 * surface) rather than an extension of it: every query here is shaped
 * `assetId: { in: [...] }` + `groupBy`/`findMany` across many assets, while
 * the singular type's methods are shaped for a single `assetId` — sharing one
 * type would force one of the two primitives into an unnatural cast.
 */
export type AvailabilityBatchClient = {
  asset: {
    findMany: (args: {
      where: Prisma.AssetWhereInput;
      select: { id: true; quantity: true };
    }) => Promise<Array<{ id: string; quantity: number | null }>>;
  };
  custody: {
    groupBy: (args: {
      by: ["assetId"];
      where: Prisma.CustodyWhereInput;
      _sum: { quantity: true };
    }) => Promise<
      Array<{ assetId: string; _sum: { quantity: number | null } }>
    >;
  };
  assetKit: {
    groupBy: (args: {
      by: ["assetId"];
      where: Prisma.AssetKitWhereInput;
      _sum: { quantity: true };
    }) => Promise<
      Array<{ assetId: string; _sum: { quantity: number | null } }>
    >;
  };
  /**
   * Used for BOTH the checked-out pivots read and the reserved-rows read
   * (one select shape for both: the checked-out read ignores the
   * `booking.from`/`booking.to`/`booking.status` fields it does not need).
   * Reusing one signature for both call sites keeps this type from needing
   * method overloads.
   *
   * Both reads select `id` and `assetKitId`. The checked-out read uses `id` to
   * attribute checkout claims per slice and `assetKitId` to split standalone
   * from kit-driven units (#2790). The reserved read uses `id` to find a
   * converted slice's source balance and a LEGACY slice's logged units, and
   * `assetKitId` to skip kit-driven slices (counted through `inKits`) while
   * keeping them for log attribution. They are optional only so narrower
   * test fixtures still compile.
   */
  bookingAsset: {
    findMany: (args: {
      where: Prisma.BookingAssetWhereInput;
      select: {
        id?: true;
        assetId: true;
        bookingId: true;
        quantity: true;
        assetKitId?: true;
        // Optional like `id`/`assetKitId`: only the checked-out read needs the
        // slice's departure records.
        checkedOutAt?: true;
        checkedOutQuantity?: true;
        // The reserved-rows and checked-out reads select the mode, to pick
        // the method per group; reads that do not split by group omit it.
        sourceAllocation?: true;
        booking: { select: { from: true; to: true; status: true } };
      };
    }) => Promise<
      Array<{
        id?: string;
        assetId: string;
        bookingId: string;
        quantity: number;
        assetKitId?: string | null;
        checkedOutAt?: Date | null;
        checkedOutQuantity?: number | null;
        sourceAllocation?: BookingSourceAllocation;
        booking: { from: Date; to: Date; status: BookingStatus } | null;
      }>
    >;
  };
  /** Source rows of converted standalone slices (see the reserved read). */
  bookingAssetSource: ConvertedSliceRowsClient["bookingAssetSource"];
  /**
   * The checked-out read's disposition shares of converted groups, each
   * naming the slice its units came off. Issued only when an active booking
   * holds a converted slice of a requested asset.
   */
  bookingDispositionShare: {
    findMany: (args: {
      where: Prisma.BookingDispositionShareWhereInput;
      select: {
        bookingId: true;
        assetId: true;
        bookingAssetId: true;
        quantity: true;
      };
    }) => Promise<
      Array<{
        bookingId: string;
        assetId: string;
        bookingAssetId: string | null;
        quantity: number;
      }>
    >;
  };
  partialBookingCheckout: {
    findMany: (args: {
      where: Prisma.PartialBookingCheckoutWhereInput;
      select: {
        bookingId: true;
        assetIds: true;
        quantities: true;
        bookingAssetIds: true;
      };
    }) => Promise<
      Array<{
        bookingId: string;
        assetIds: string[];
        quantities: number[];
        bookingAssetIds: string[];
      }>
    >;
  };
  consumptionLog: {
    /**
     * The checked-out read: every RETURN / CONSUME / LOSS / DAMAGE log on the
     * active bookings, with its slice tag, so units that came back are taken
     * off the slice they came back to.
     */
    findMany: (args: {
      where: Prisma.ConsumptionLogWhereInput;
      select: {
        bookingId: true;
        assetId: true;
        bookingAssetId: true;
        quantity: true;
      };
    }) => Promise<
      Array<{
        bookingId: string | null;
        assetId: string;
        bookingAssetId: string | null;
        quantity: number;
      }>
    >;
    groupBy: (args: {
      by: ["bookingAssetId", "bookingId", "assetId"];
      where: Prisma.ConsumptionLogWhereInput;
      _sum: { quantity: true };
    }) => Promise<
      Array<{
        bookingAssetId?: string | null;
        bookingId: string | null;
        assetId: string;
        _sum: { quantity: number | null };
      }>
    >;
  };
};

/** Arguments shared by every asset in a {@link getAssetAvailabilityBatch} call. */
type GetAssetAvailabilityBatchCommonArgs = {
  /** Caller's organization — scopes every asset/reservation/kit/custody query. */
  organizationId: string;
  /** Booking window to peak-concurrent the reserved quantity over (`null` = unwindowed). */
  window: AssetAvailabilityWindow;
  /** Exclude this booking's own reservation from the computed `reserved` sums. */
  excludeBookingId?: string;
  /** Prisma client or active transaction; defaults to the global `db`. */
  db?: AvailabilityBatchClient;
};

/**
 * Batched sibling of {@link getAssetAvailability}: computes the same
 * `AssetAvailability` breakdown for MANY assets in a FIXED small number of
 * queries, regardless of how many assets are requested.
 *
 * The singular primitive fires ~4 round-trips per call (total+custody,
 * inKits, checkedOut, reserved [+ an optional logged-dispositions read]).
 * Calling it once per candidate asset — e.g. every QUANTITY_TRACKED asset
 * listed in the booking "manage assets" picker — would turn a loader with N
 * assets into `O(4·N)` reads, the exact fan-out this batch primitive exists
 * to avoid. Instead, every input is fetched ONCE with
 * `assetId: { in: assetIds } }` + `groupBy`/`findMany`, and each asset's
 * breakdown — including the {@link peakConcurrent} sweep — is derived in
 * memory afterward.
 *
 * Per-asset semantics are byte-for-byte identical to
 * {@link getAssetAvailability} — see that function's doc and the module doc's
 * "windowed-occupancy model" note for the full rationale:
 * - Only standalone (`assetKitId: null`) slices are summed into reserved:
 *   kit-driven slices are already counted via `inKits`, so summing them here
 *   too would double-count the same units.
 * - The remaining reserved quantity is picked per (booking, asset) group
 *   before the peak-concurrent sweep, clamped at 0: LEGACY rows subtract the
 *   RETURN/CONSUME/LOSS/DAMAGE units logged on that slice (kit-driven LEGACY
 *   rows are still read to place each logged unit, see
 *   {@link loggedUnitsByReservationRow}); AUTO / MANUAL rows of a converted
 *   group hold their source rows' `sum(quantity - releasedQuantity)`. The
 *   logs read runs only for LEGACY rows and the source-row read only for
 *   converted ones, in parallel.
 * - `checkedOut` is window-independent and feeds ONLY `physicalAvailable`;
 *   `bookable` subtracts `reserved` only — ONGOING bookings are windowed by
 *   their real `[from, to]`, OVERDUE bookings get a sentinel `to`
 *   ({@link resolveIntervalTo}) so they occupy every current/future window.
 *
 * `checkedOut` reimplements {@link computeCheckedOutForAsset}'s physically-out
 * math for all requested assets at once (see the `// why:` comment on
 * {@link computeCheckedOutBatch}) rather than calling that per-asset helper
 * in a loop, which is the same N+1 shape this whole primitive avoids.
 *
 * @param assetIds - Assets to compute availability for (deduped internally).
 * @param common - Shared arguments — see {@link GetAssetAvailabilityBatchCommonArgs}.
 * @returns Map keyed by every requested `assetId` → its {@link AssetAvailability}.
 * @throws {ShelfError} If the underlying queries fail.
 */
export async function getAssetAvailabilityBatch(
  assetIds: string[],
  {
    organizationId,
    window,
    excludeBookingId,
    db: dbOrTx,
  }: GetAssetAvailabilityBatchCommonArgs
): Promise<Map<string, AssetAvailability>> {
  const uniqueAssetIds = [...new Set(assetIds)];
  const result = new Map<string, AssetAvailability>();
  // Nothing requested → nothing to read. Early-return so callers can invoke
  // this unconditionally without paying for six pointless round-trips.
  if (uniqueAssetIds.length === 0) {
    return result;
  }

  const client = (dbOrTx ?? db) as unknown as AvailabilityBatchClient;

  try {
    const [assetRows, custodyGroups, inKitsGroups, checkedOutBreakdownByAsset] =
      await Promise.all([
        client.asset.findMany({
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: id-keyed quantity read for the requested assets; callers choose the pool, and a booking holding an archived asset still needs its figures
          where: { id: { in: uniqueAssetIds }, organizationId },
          select: { id: true, quantity: true },
        }),
        client.custody.groupBy({
          by: ["assetId"],
          // Custody has no `organizationId` column of its own — scope
          // through the asset relation so a custody row on another
          // workspace's asset (which should never happen for an id we
          // resolved ourselves, but this primitive is a reusable export
          // that any caller can hand arbitrary ids to) can never leak into
          // `inCustody`. Mirrors the org-scope-user-supplied-ids rule.
          // `kitCustodyId: null` = OPERATOR custody only — kit-inherited
          // custody rows are already counted via `AssetKit.quantity`
          // (`inKits`), so including them here would double-deduct.
          where: {
            assetId: { in: uniqueAssetIds },
            asset: { organizationId },
            kitCustodyId: null,
          },
          _sum: { quantity: true },
        }),
        client.assetKit.groupBy({
          by: ["assetId"],
          where: { assetId: { in: uniqueAssetIds }, organizationId },
          _sum: { quantity: true },
        }),
        computeCheckedOutBreakdownBatch(client, uniqueAssetIds, organizationId),
      ]);

    const totalByAsset = new Map(assetRows.map((a) => [a.id, a.quantity ?? 0]));
    const inCustodyByAsset = new Map(
      custodyGroups.map((c) => [c.assetId, c._sum.quantity ?? 0])
    );
    const inKitsByAsset = new Map(
      inKitsGroups.map((k) => [k.assetId, k._sum.quantity ?? 0])
    );

    // Kit-driven slices are fetched too, for attribution only (see the
    // singular primitive). They are skipped when summing: `inKits` already
    // counts their units.
    const bookingAssetWhere: Prisma.BookingAssetWhereInput = {
      assetId: { in: uniqueAssetIds },
      booking: buildActiveBookingWhere(organizationId, window),
    };
    if (excludeBookingId) {
      bookingAssetWhere.bookingId = { not: excludeBookingId };
    }

    const reservedRows = await client.bookingAsset.findMany({
      where: bookingAssetWhere,
      select: {
        id: true,
        assetId: true,
        bookingId: true,
        quantity: true,
        assetKitId: true,
        checkedOutAt: true,
        sourceAllocation: true,
        checkedOutQuantity: true,
        booking: { select: { from: true, to: true, status: true } },
      },
    });

    const reservedTotalByAsset = new Map<string, number>();
    const allActiveRemainingByAsset = new Map<string, number>();
    const reservingBookingIdsByAsset = new Map<string, Set<string>>();
    const intervalsByAsset = new Map<string, AvailabilityInterval[]>();

    if (reservedRows.length > 0) {
      // Same per-group split as the singular primitive.
      const legacyRows = reservedRows.filter(
        (r) => !isConvertedSlice(r.sourceAllocation)
      );
      const reservedBookingIds = [
        ...new Set(legacyRows.map((r) => r.bookingId)),
      ];

      // LEGACY rows: grouped by slice, booking and asset, since this read
      // spans many assets and a booking can hold one asset on several
      // slices. Converted rows read their source rows instead. Each lane
      // runs only when such rows exist.
      const [loggedGroups, convertedRemaining] = await Promise.all([
        reservedBookingIds.length === 0
          ? Promise.resolve([])
          : client.consumptionLog.groupBy({
              by: ["bookingAssetId", "bookingId", "assetId"],
              where: {
                ...COUNTS_ON_BOOKING,
                assetId: { in: uniqueAssetIds },
                bookingId: { in: reservedBookingIds },
                category: { in: [...RESERVATION_REDUCING_CATEGORIES] },
              },
              _sum: { quantity: true },
            }),
        loadRemainingReservationBySlice(
          client,
          organizationId,
          convertedStandaloneIds(reservedRows.filter((r) => !r.assetKitId))
        ),
      ]);

      const loggedByRow = loggedUnitsByReservationRow(legacyRows, loggedGroups);

      for (const row of reservedRows) {
        // Counted via `inKits`; fetched for attribution only.
        if (row.assetKitId) continue;
        // Converted slices read their source rows; LEGACY slices are never
        // negative and never below the units they have out right now.
        // Mirrors the singular primitive.
        const remaining = isConvertedSlice(row.sourceAllocation)
          ? convertedRemaining.get(row.id ?? "") ?? 0
          : reservedUnitsStillHeld(
              {
                quantity: row.quantity,
                checkedOutQuantity: row.checkedOutQuantity ?? null,
              },
              loggedByRow.get(row) ?? 0
            );
        if (remaining === 0) continue;

        // Every active booking occupies its window (peak-concurrency sweep +
        // windowless conservative `reserved`).
        allActiveRemainingByAsset.set(
          row.assetId,
          (allActiveRemainingByAsset.get(row.assetId) ?? 0) + remaining
        );

        // Informational "Reserved (bookings)" = UPCOMING (RESERVED) bookings
        // only. ONGOING/OVERDUE units surface via `checkedOut`, and an
        // expired reservation is not upcoming. See the singular primitive's
        // matching comment.
        if (
          row.booking?.status === BookingStatus.RESERVED &&
          !isReservationExpired(row.booking.status, row.booking.to)
        ) {
          reservedTotalByAsset.set(
            row.assetId,
            (reservedTotalByAsset.get(row.assetId) ?? 0) + remaining
          );

          let reservingBookingIds = reservingBookingIdsByAsset.get(row.assetId);
          if (!reservingBookingIds) {
            reservingBookingIds = new Set();
            reservingBookingIdsByAsset.set(row.assetId, reservingBookingIds);
          }
          reservingBookingIds.add(row.bookingId);
        }

        if (window) {
          // A row with no window on its own booking can't be placed on the
          // timeline — treat it as spanning (and therefore always
          // concurrent within) the query window, the conservative reading.
          const from = row.booking?.from ?? window.from;
          const to = resolveIntervalTo(
            row.booking?.status,
            row.booking?.to,
            window.to
          );
          let intervals = intervalsByAsset.get(row.assetId);
          if (!intervals) {
            intervals = [];
            intervalsByAsset.set(row.assetId, intervals);
          }
          intervals.push({ from, to, qty: remaining });
        }
      }
    }

    for (const assetId of uniqueAssetIds) {
      const total = totalByAsset.get(assetId) ?? 0;
      const inCustody = inCustodyByAsset.get(assetId) ?? 0;
      const inKits = inKitsByAsset.get(assetId) ?? 0;
      const checkedOutBreakdown = checkedOutBreakdownByAsset.get(assetId) ?? {
        total: 0,
        standalone: 0,
      };
      // #2790 ③: DISPLAYED "Checked out" is the FULL count (kit + standalone);
      // `physicalAvailable` below subtracts only the STANDALONE portion so
      // kit-driven checked-out units aren't double-counted against `inKits`.
      const checkedOut = checkedOutBreakdown.total;
      // RESERVED-only, so already disjoint from `checkedOut` — no netting.
      const reservedTotal = reservedTotalByAsset.get(assetId) ?? 0;
      // Windowed uses the peak-concurrency sweep; windowless stays conservative
      // (all active commitments). Mirrors the singular primitive.
      const reserved = window
        ? peakConcurrent(intervalsByAsset.get(assetId) ?? [])
        : allActiveRemainingByAsset.get(assetId) ?? 0;
      // Same pure package formula as the singular primitive — `bookable`
      // subtracts `reserved` (as `reservedPeak`), never `checkedOut` twice.
      // `checkedOut` fed here is the STANDALONE portion (#2790 ③): the full
      // count is restored on the returned struct's `checkedOut` field below.
      const { physicalAvailable, bookable } = computeAvailability({
        total,
        inCustody,
        inKits,
        reservedPeak: reserved,
        checkedOut: checkedOutBreakdown.standalone,
      });

      result.set(assetId, {
        total,
        inCustody,
        inKits,
        checkedOut,
        reserved,
        reservedTotal,
        reservingBookingCount:
          reservingBookingIdsByAsset.get(assetId)?.size ?? 0,
        physicalAvailable,
        bookable,
      });
    }

    return result;
  } catch (cause) {
    if (cause instanceof ShelfError) {
      throw cause;
    }
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while computing batched asset availability. Please try again or contact support.",
      additionalData: {
        assetIds: uniqueAssetIds,
        organizationId,
        excludeBookingId,
      },
      label,
    });
  }
}

/** Per-asset checked-out breakdown: full total + the standalone-only portion. */
export type CheckedOutBreakdown = { total: number; standalone: number };

/**
 * Batched `checkedOut` breakdown — reimplements
 * {@link computeCheckedOutBreakdownForAsset}'s physically-out math for MANY
 * assets in THREE queries total, instead of calling that per-asset helper in a
 * loop (which would turn a picker with N assets into `O(3·N)` extra
 * round-trips — the exact fan-out {@link getAssetAvailabilityBatch} exists to
 * avoid).
 *
 * // why: there IS already a batched checkout-remaining helper
 * // (`computeBookingAssetsRemainingToCheckOut` in booking/service.server.ts),
 * // but it's batched over "many assets on ONE booking" — this call site
 * // needs the transposed shape, "many assets across POTENTIALLY MANY
 * // different active bookings", so it isn't directly reusable without
 * // calling it once per distinct booking (which is itself a form of
 * // per-something DB fan-out, just bounded by booking count instead of
 * // asset count). Re-deriving the formula directly against the raw tables
 * // keeps the query count fixed at 3 regardless of how many bookings or
 * // assets are involved. Only the grouping is repeated here; the per-slice
 * // arithmetic is the shared `computeUnitsStillOutBySlice`.
 *
 * Returns per asset BOTH figures (#2790 ③):
 *   - `total`     — every checked-out unit (kit + standalone); the DISPLAYED
 *                   "Checked out" number, byte-identical to the pre-split math.
 *   - `standalone`— only units checked out via standalone
 *                   (`assetKitId IS NULL`) slices; what `physicalAvailable`
 *                   subtracts so kit-driven checked-out units aren't
 *                   double-counted against `inKits`.
 *
 * Per (booking, asset), the units still out come from the same
 * {@link computeUnitsStillOutBySlice} the singular
 * {@link computeCheckedOutBreakdownForAsset} runs: what left (the larger of the
 * slice's session claims, or the whole slice when only its `checkedOutAt`
 * records the departure, and the stored `checkedOutQuantity`) minus what came
 * back or was used up. A LEGACY group nets its raw disposition logs; a
 * converted group nets its disposition shares on the slices they name (see
 * {@link groupDispositionsForStillOut}), read in a fourth query issued only
 * when a converted group is present. The two are pinned together by
 * `checked-out-batch-parity.test.ts`.
 *
 * Booking statuses are pre-filtered to ONGOING/OVERDUE by the pivots query,
 * so — unlike the check-out-side helpers, which fetch `Booking.status`
 * separately to bound the legacy fallback to an active booking — every booking
 * that shows up here already satisfies that condition; the loop below never reads
 * `booking.status` (it's only selected because {@link AvailabilityBatchClient}
 * shares one `bookingAsset.findMany` select shape with the reserved-rows
 * read, which DOES need it — see that type's doc).
 *
 * @param client - Batch Prisma surface (see {@link AvailabilityBatchClient}).
 * @param assetIds - Assets to compute checked-out totals for (already deduped).
 * @param organizationId - Caller's organization — scopes the active-booking lookup.
 * @returns Map keyed by every requested `assetId` → its {@link CheckedOutBreakdown}.
 */
async function computeCheckedOutBreakdownBatch(
  client: AvailabilityBatchClient,
  assetIds: string[],
  organizationId: string
): Promise<Map<string, CheckedOutBreakdown>> {
  const breakdownByAsset = new Map<string, CheckedOutBreakdown>(
    assetIds.map((id) => [id, { total: 0, standalone: 0 }])
  );
  const byAssetByBooking = await computeCheckedOutByBookingBatch(
    client,
    assetIds,
    organizationId
  );
  for (const [assetId, byBooking] of byAssetByBooking) {
    const acc = breakdownByAsset.get(assetId) ?? { total: 0, standalone: 0 };
    for (const booking of byBooking.values()) {
      acc.total += booking.total;
      acc.standalone += booking.standalone;
    }
    breakdownByAsset.set(assetId, acc);
  }
  return breakdownByAsset;
}

/**
 * {@link computeCheckedOutBreakdownBatch}, kept per booking: for every
 * requested asset, the units of it still off the shelf on each ONGOING /
 * OVERDUE booking it is on, in the same three queries (a fourth for converted
 * groups). The batched sibling of `computeCheckedOutByBookingForAsset`, for
 * list surfaces that show one line per booking (the asset index status badge).
 *
 * @param client - Batch Prisma surface (see {@link AvailabilityBatchClient}).
 * @param assetIds - Assets to compute checked-out units for (already deduped).
 * @param organizationId - Caller's organization. Scopes the active-booking lookup.
 * @returns assetId → bookingId → {@link CheckedOutBreakdown}, for every active
 *   booking holding a slice of the asset, including bookings with nothing out.
 *   Assets on no active booking are absent.
 */
export async function computeCheckedOutByBookingBatch(
  client: AvailabilityBatchClient,
  assetIds: string[],
  organizationId: string
): Promise<Map<string, Map<string, CheckedOutBreakdown>>> {
  const byAssetByBooking = new Map<string, Map<string, CheckedOutBreakdown>>();

  const pivots = await client.bookingAsset.findMany({
    where: {
      assetId: { in: assetIds },
      booking: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId,
      },
    },
    select: {
      // `id` + `assetKitId` are needed for per-slice attribution and the
      // standalone/kit-driven split (#2790). See the select type on
      // `AvailabilityBatchClient.bookingAsset`.
      id: true,
      assetId: true,
      bookingId: true,
      quantity: true,
      assetKitId: true,
      checkedOutAt: true,
      checkedOutQuantity: true,
      sourceAllocation: true,
      booking: { select: { from: true, to: true, status: true } },
    },
  });

  if (pivots.length === 0) return byAssetByBooking;

  /**
   * Converted groups, keyed `${bookingId}:${assetId}`. One slice's mode
   * answers for its group, because conversion converts every slice at once.
   */
  const convertedGroups = new Set<string>();
  const convertedBookingIds = new Set<string>();
  const convertedAssetIds = new Set<string>();

  /** slices grouped: bookingId → assetId → its slices on that booking. */
  type Slice = {
    id: string;
    quantity: number;
    assetKitId: string | null;
    checkedOutAt: Date | null;
    checkedOutQuantity: number;
    sourceAllocation: BookingSourceAllocation | null;
  };
  const slicesByBookingByAsset = new Map<string, Map<string, Slice[]>>();
  for (const p of pivots) {
    let byAsset = slicesByBookingByAsset.get(p.bookingId);
    if (!byAsset) {
      byAsset = new Map();
      slicesByBookingByAsset.set(p.bookingId, byAsset);
    }
    const slice: Slice = {
      // `id` is always selected in production; the `??` fallback only covers
      // untyped test mocks that omit it (single-slice fixtures — a synthesized
      // key is unique enough there).
      id: p.id ?? `${p.bookingId}:${p.assetId}`,
      quantity: p.quantity ?? 0,
      assetKitId: p.assetKitId ?? null,
      checkedOutAt: p.checkedOutAt ?? null,
      checkedOutQuantity: p.checkedOutQuantity ?? 0,
      sourceAllocation: p.sourceAllocation ?? null,
    };
    const list = byAsset.get(p.assetId);
    if (list) {
      list.push(slice);
    } else {
      byAsset.set(p.assetId, [slice]);
    }
    if (isConvertedSlice(p.sourceAllocation)) {
      convertedGroups.add(`${p.bookingId}:${p.assetId}`);
      convertedBookingIds.add(p.bookingId);
      convertedAssetIds.add(p.assetId);
    }
  }

  const activeBookingIds = [...slicesByBookingByAsset.keys()];
  const [sessions, dispositionLogs, shares] = await Promise.all([
    client.partialBookingCheckout.findMany({
      where: { bookingId: { in: activeBookingIds } },
      select: {
        bookingId: true,
        assetIds: true,
        quantities: true,
        bookingAssetIds: true,
      },
    }),
    client.consumptionLog.findMany({
      where: {
        ...COUNTS_ON_BOOKING,
        assetId: { in: assetIds },
        bookingId: { in: activeBookingIds },
        category: { in: [...RESERVATION_REDUCING_CATEGORIES] },
      },
      select: {
        bookingId: true,
        assetId: true,
        bookingAssetId: true,
        quantity: true,
      },
    }),
    // Converted groups only: a batch with no converted group issues no share
    // read. Orphaned shares name no slice and net nothing, so they are left out.
    convertedGroups.size === 0
      ? Promise.resolve([])
      : client.bookingDispositionShare.findMany({
          where: {
            organizationId,
            bookingId: { in: [...convertedBookingIds] },
            assetId: { in: [...convertedAssetIds] },
            bookingAssetId: { not: null },
          },
          select: {
            bookingId: true,
            assetId: true,
            bookingAssetId: true,
            quantity: true,
          },
        }),
  ]);

  /** shares grouped: `${bookingId}:${assetId}` to its shares. */
  const sharesByGroup = new Map<string, DispositionShareUnits[]>();
  for (const share of shares) {
    const key = `${share.bookingId}:${share.assetId}`;
    // The two `in` filters form a cross product; keep converted groups only.
    if (!convertedGroups.has(key)) continue;
    const list = sharesByGroup.get(key) ?? [];
    list.push({
      bookingAssetId: share.bookingAssetId,
      quantity: share.quantity,
    });
    sharesByGroup.set(key, list);
  }

  /** dispositions grouped: bookingId → assetId → its logs on that booking. */
  const dispositionsByBookingByAsset = new Map<
    string,
    Map<string, CheckoutAttributionLog[]>
  >();
  for (const log of dispositionLogs) {
    if (!log.bookingId) continue;
    let byAsset = dispositionsByBookingByAsset.get(log.bookingId);
    if (!byAsset) {
      byAsset = new Map();
      dispositionsByBookingByAsset.set(log.bookingId, byAsset);
    }
    const list = byAsset.get(log.assetId) ?? [];
    list.push({ bookingAssetId: log.bookingAssetId, quantity: log.quantity });
    byAsset.set(log.assetId, list);
  }

  const sessionsByBooking = new Map<string, CheckoutSession[]>();
  for (const s of sessions) {
    let forBooking = sessionsByBooking.get(s.bookingId);
    if (!forBooking) {
      forBooking = [];
      sessionsByBooking.set(s.bookingId, forBooking);
    }
    forBooking.push(s);
  }

  for (const [bookingId, byAsset] of slicesByBookingByAsset) {
    const sessionsForBooking = sessionsByBooking.get(bookingId) ?? [];
    const logsByAsset = checkoutSessionsToLogsByAsset(
      sessionsForBooking,
      (id) => byAsset.has(id)
    );

    for (const [assetId, slices] of byAsset) {
      const stillOutBySlice = computeUnitsStillOutBySlice({
        slices,
        checkoutClaims: logsByAsset.get(assetId) ?? [],
        dispositions: groupDispositionsForStillOut({
          converted: convertedGroups.has(`${bookingId}:${assetId}`),
          logs: dispositionsByBookingByAsset.get(bookingId)?.get(assetId) ?? [],
          shares: sharesByGroup.get(`${bookingId}:${assetId}`) ?? [],
        }),
      });

      const acc: CheckedOutBreakdown = { total: 0, standalone: 0 };
      for (const slice of slices) {
        const out = stillOutBySlice.get(slice.id) ?? 0;
        acc.total += out;
        // Standalone (free-pool) iff no kit FK. `== null` matches
        // `attributeDispositionsByBookingAsset`'s kit-driven test.
        if (slice.assetKitId == null) {
          acc.standalone += out;
        }
      }
      let byBooking = byAssetByBooking.get(assetId);
      if (!byBooking) {
        byBooking = new Map();
        byAssetByBooking.set(assetId, byBooking);
      }
      byBooking.set(bookingId, acc);
    }
  }

  return byAssetByBooking;
}

/* -------------------------------------------------------------------------- */
/*                       buildInsufficientStockMessage                        */
/* -------------------------------------------------------------------------- */

/**
 * Standardized copy for an insufficient-availability rejection. Used by every
 * write guard so the shortfall message is byte-identical everywhere it
 * appears (server error, client-side `validationErrors` fallback).
 *
 * @param args.available - Units actually available (clamped to 0 for display).
 * @param args.total - `Asset.quantity` — the asset's total owned units.
 * @param args.unit - The asset's unit of measure; falls back to "units" when absent.
 * @returns The exact shortfall sentence, e.g. `"Only 3 of 10 boards available in this window — reduce the quantity to continue."`
 */
export function buildInsufficientStockMessage({
  available,
  total,
  unit,
}: {
  available: number;
  total: number;
  unit?: string | null;
}): string {
  const clamped = Math.max(0, available);
  return `Only ${clamped} of ${total} ${
    unit || "units"
  } available in this window — reduce the quantity to continue.`;
}

/* -------------------------------------------------------------------------- */
/*                       assertAssetQuantityAvailable                        */
/* -------------------------------------------------------------------------- */

/** Arguments for {@link assertAssetQuantityAvailable}. */
type AssertAssetQuantityAvailableArgs = {
  /** The asset being adjusted. */
  assetId: string;
  /** Caller's organization — scopes the underlying availability read. */
  organizationId: string;
  /** Prisma transaction the guard's read must run inside, so it commits atomically with the mutation. */
  tx: PrismaClientOrTx;
  /** Booking window to measure availability over (`null` for an unwindowed check). */
  window: AssetAvailabilityWindow;
  /** Exclude this booking's own reservation from the availability read. */
  excludeBookingId?: string;
  /** The row's quantity before this submission. */
  currentQuantity: number;
  /** The row's quantity as submitted by the caller. */
  requestedQuantity: number;
  /** Asset title, surfaced in `additionalData` for debugging. */
  assetTitle: string;
  /** Asset's unit of measure, used in the shortfall message. */
  unitOfMeasure?: string | null;
};

/**
 * Directional availability guard for a single asset's quantity on a booking.
 *
 * A reduction (`requestedQuantity ≤ currentQuantity`) can never oversubscribe
 * the pool and always passes — this is the #2725 recovery fix: without this
 * rule, a booking that became over-reserved (e.g. after the asset's total
 * quantity was lowered elsewhere) could never be edited back down, because an
 * absolute availability check would reject even a reduction. Only the
 * *increase* portion of a submission is measured against windowed
 * availability. Call inside the mutation's own transaction, behind
 * `lockAssetForQuantityUpdate`, so the read-then-decide is race-safe.
 *
 * @param args - See {@link AssertAssetQuantityAvailableArgs}.
 * @throws {ShelfError} 400 (`shouldBeCaptured: false`) when the increase exceeds availability.
 */
export async function assertAssetQuantityAvailable({
  assetId,
  organizationId,
  tx,
  window,
  excludeBookingId,
  currentQuantity,
  requestedQuantity,
  assetTitle,
  unitOfMeasure,
}: AssertAssetQuantityAvailableArgs): Promise<void> {
  // A reduction (or no-op) can never oversubscribe the pool → always allowed.
  // This is the #2725 recovery: an already-over-committed booking can still be
  // edited back down.
  if (requestedQuantity <= currentQuantity) return;

  const { bookable, total } = await getAssetAvailability({
    assetId,
    organizationId,
    window,
    excludeBookingId,
    db: tx,
  });

  // The verdict (allowed vs oversubscribed) comes from the pure package guard.
  // `bookable` EXCLUDES this booking (via `excludeBookingId`), so it is the
  // ABSOLUTE maximum this booking may hold given every OTHER overlapping
  // commitment — the full requested amount competes against it, not just the
  // delta. Comparing the delta (`requested − current > bookable`) would
  // double-count this booking's own headroom and allow it to grow to
  // `current + bookable`, oversubscribing the pool by `current` units. The
  // thrown message + `additionalData` stay app-side so the exact
  // (webapp-specific) shortfall copy `buildInsufficientStockMessage` produces
  // is preserved — the package's own message differs and is deliberately unused.
  const verdict = checkQuantityAvailable({
    requestedQuantity,
    currentQuantity,
    bookable,
    assetTitle,
    unitOfMeasure,
  });
  if (!verdict.ok) {
    throw new ShelfError({
      cause: null,
      title: "Insufficient availability",
      // `available` is `bookable` — the true max this booking may hold once
      // other overlapping bookings are accounted for.
      message: buildInsufficientStockMessage({
        available: bookable,
        total,
        unit: unitOfMeasure,
      }),
      additionalData: {
        assetId,
        assetTitle,
        requestedQuantity,
        currentQuantity,
        bookable,
      },
      label: "Booking",
      status: 400,
      shouldBeCaptured: false,
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                      assertAssetQuantitiesAvailable                        */
/* -------------------------------------------------------------------------- */

/**
 * One asset's requested-quantity check, as input to
 * {@link assertAssetQuantitiesAvailable}.
 */
export type AssetQuantityCheckItem = {
  /** The asset being adjusted. */
  assetId: string;
  /** The row's quantity as submitted by the caller. */
  requestedQuantity: number;
  /**
   * The row's existing quantity for THIS booking on this asset, before this
   * submission. Defaults to `0` when omitted — a brand-new booking has
   * nothing existing to compare against, so its request is checked
   * ABSOLUTELY (equivalent to "increasing from 0"). Enables the same
   * directional rule as {@link assertAssetQuantityAvailable}: a
   * reduction/no-op against the row's own prior quantity can never
   * oversubscribe the pool and always passes.
   */
  currentQuantity?: number;
  /** Asset title, surfaced in the aggregated shortfall message + `additionalData`. */
  assetTitle: string;
  /** Asset's unit of measure, used in the shortfall message line. */
  unitOfMeasure?: string | null;
};

/** Arguments shared by every item in a {@link assertAssetQuantitiesAvailable} call. */
type AssertAssetQuantitiesAvailableCommonArgs = {
  /** Caller's organization — scopes the underlying batched availability read. */
  organizationId: string;
  /** Prisma transaction the guard's batched read must run inside, so it commits atomically with the mutation. */
  tx: AvailabilityBatchClient;
  /** Booking window to measure availability over (`null` for an unwindowed check). */
  window: AssetAvailabilityWindow;
  /** Exclude this booking's own reservation from the availability read. */
  excludeBookingId?: string;
};

/** One asset's shortfall detail, collected for the aggregated error's `additionalData`. */
type AssetQuantityShortfall = {
  assetId: string;
  assetTitle: string;
  requestedQuantity: number;
  /** Signed `bookable` from the batch read (display callers should clamp; the message line clamps inline). */
  bookable: number;
  total: number;
  unitOfMeasure?: string | null;
};

/**
 * Batched sibling of {@link assertAssetQuantityAvailable}: validates MANY
 * QUANTITY_TRACKED assets' requested quantities against the windowed pool in
 * a SINGLE {@link getAssetAvailabilityBatch} read, instead of fanning out one
 * `getAssetAvailability` call per asset (the shape a naive per-asset loop —
 * e.g. `checkoutBookingWritesWithinTx`'s existing guard — uses today). Booking
 * write paths that validate several QT assets at once in the same submission
 * (`createBooking`, `reserveBooking`, `updateBookingAssets`) should call this,
 * not loop {@link assertAssetQuantityAvailable}.
 *
 * Same directional rule per item as the singular guard: a reduction/no-op
 * (`requestedQuantity <= currentQuantity`) can never oversubscribe the pool
 * and is always allowed for that item WITHOUT comparing it against
 * `bookable` — only items requesting an INCREASE over their own prior
 * quantity are measured. `currentQuantity` defaults to `0`, so a brand-new
 * booking (nothing existing to compare against) is checked absolutely. The
 * batched availability read itself still runs for every requested asset
 * regardless of directionality (one fixed-cost read), but only the
 * increasing items can fail it.
 *
 * Every failing item is collected and reported together in ONE aggregated
 * `ShelfError`, mirroring `checkoutBookingWritesWithinTx`'s existing
 * multi-line shortfall message — the operator sees every asset that needs
 * adjusting in one pass instead of fixing them one rejection at a time. Call
 * inside the mutation's own transaction, with each asset already behind
 * `lockAssetForQuantityUpdate`, so the read-then-decide is race-safe (same
 * contract as the singular guard).
 *
 * @param items - The assets + requested quantities to validate. Empty is a no-op (no read is issued).
 * @param common - Shared arguments — see {@link AssertAssetQuantitiesAvailableCommonArgs}.
 * @throws {ShelfError} 400 (`shouldBeCaptured: false`) aggregating every asset whose increase exceeds availability.
 */
export async function assertAssetQuantitiesAvailable(
  items: AssetQuantityCheckItem[],
  {
    organizationId,
    tx,
    window,
    excludeBookingId,
  }: AssertAssetQuantitiesAvailableCommonArgs
): Promise<void> {
  // Nothing to check → nothing to read. Mirrors `getAssetAvailabilityBatch`'s
  // own empty-input short-circuit so callers can invoke this unconditionally.
  if (items.length === 0) return;

  // ONE batched read for every asset in `items` — never a per-item call to
  // the singular `getAssetAvailability` primitive (that would reintroduce
  // the exact N+1 fan-out this sibling exists to avoid).
  const availabilityByAsset = await getAssetAvailabilityBatch(
    items.map((item) => item.assetId),
    { organizationId, window, excludeBookingId, db: tx }
  );

  const shortfalls: AssetQuantityShortfall[] = [];

  for (const item of items) {
    // An asset id the batch read couldn't resolve (should not happen for an
    // id the caller validated itself, but this primitive makes no such
    // assumption) is treated as zero bookable — the conservative reading,
    // never silently skipped.
    const availability = availabilityByAsset.get(item.assetId);
    const bookable = availability?.bookable ?? 0;
    const total = availability?.total ?? 0;

    // Per-item verdict from the pure package guard, same directional rule as
    // the singular guard: a reduction/no-op against this row's own prior
    // quantity is always allowed (the #2725 recovery, without even touching
    // `bookable`), and — since `bookable` already EXCLUDES this booking (via
    // `excludeBookingId`) — an increase competes against the full pool, not
    // just the delta over `current`. `currentQuantity` defaults to `0` inside
    // the package guard, so a brand-new booking's item is checked absolutely.
    // The aggregated shortfall message stays app-side (its webapp-specific
    // multi-line copy differs from the package's), so `verdict.message` is
    // deliberately unused — only the ok/not-ok decision is taken from it.
    const verdict = checkQuantityAvailable({
      requestedQuantity: item.requestedQuantity,
      currentQuantity: item.currentQuantity,
      bookable,
    });
    if (!verdict.ok) {
      shortfalls.push({
        assetId: item.assetId,
        assetTitle: item.assetTitle,
        requestedQuantity: item.requestedQuantity,
        bookable,
        total,
        unitOfMeasure: item.unitOfMeasure,
      });
    }
  }

  if (shortfalls.length === 0) return;

  const lines = shortfalls.map(
    (s) =>
      `"${s.assetTitle}": requested ${s.requestedQuantity}, only ${Math.max(
        0,
        s.bookable
      )} of ${s.total} ${s.unitOfMeasure || "units"} available in this window`
  );

  throw new ShelfError({
    cause: null,
    label: "Booking",
    status: 400,
    shouldBeCaptured: false,
    message: `Some quantity-tracked assets don't fit the pool for these dates:\n${lines.join(
      "\n"
    )}\nPlease reduce the quantities before continuing.`,
    additionalData: { shortfalls },
  });
}
