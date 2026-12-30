/**
 * BookingModelRequest Service (Phase 3d — Book-by-Model)
 *
 * Lets a booking reserve N units of an `AssetModel` without picking
 * specific assets upfront. Downstream code (check-in, conflict detection,
 * PDF, email) keeps treating `BookingAsset.assetId` as always pointing to a
 * concrete asset, because a reservation never produces a `BookingAsset` row
 * on its own — a real asset has to arrive.
 *
 * A reservation is discharged whenever a matching asset lands on the booking,
 * regardless of how it got there: "Manage assets", the web scanner, the asset
 * index, or the mobile API. Every one of those routes through
 * {@link fulfilModelRequestsForAssets}. That helper's JSDoc explains why this
 * is deliberately surface-independent.
 *
 * Unassigned units never hold a check-out back: a booking goes ongoing once at
 * least one item leaves, and whatever is still unassigned stays open on it —
 * and stays adjustable, so units that turn out to be damaged or were never
 * collected can be released back to the pool instead of being held for the
 * rest of the booking.
 *
 * ## Availability formula
 *
 * For a given `(assetModel, bookingWindow)`:
 *
 *   available = total − inCustody − reservedConcrete − reservedViaRequest
 *
 * - `total`              : count of INDIVIDUAL assets with this model in the org
 * - `inCustody`          : sum of `Custody.quantity` on those assets
 * - `reservedConcrete`   : distinct units of this model OTHER overlapping
 *                          bookings hold by name at the peak instant, less
 *                          the units already counted in custody
 * - `reservedViaRequest` : units OTHER overlapping bookings are still owed by
 *                          model at the peak instant
 *
 * Both reservation terms are measured at the instant inside the window where
 * they peak ({@link measureModelPoolPeak}), never summed across the window.
 *
 * @see {@link file://./../../../../../packages/database/prisma/schema.prisma} — BookingModelRequest model
 * @see {@link file://./../booking/service.server.ts} — downstream booking service
 * @see {@link file://./../../routes/api+/bookings.$bookingId.model-requests.ts} — HTTP surface
 */

import type { Asset, BookingModelRequest } from "@prisma/client";
import { AssetType, BookingStatus, Prisma } from "@prisma/client";
import type { ITXClientDenyList } from "@prisma/client/runtime/library";
import { isOutOfService } from "@shelf/labels";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { db } from "~/database/db.server";
import type { ModelReservationShortfall } from "~/modules/asset/archive-shortfall";
import { applyRequestGrowthRule } from "~/modules/booking/request-change.server";
import { isSliceOutByMarker } from "~/modules/booking/slice-return";
import {
  assertCanWriteBookingUnderLock,
  touchBookingVersion,
} from "~/modules/booking/utils.server";
import {
  canEditModelReservations,
  getReservationCeiling,
} from "~/utils/booking-model-requests";
import type { ClientHint } from "~/utils/client-hints";
import { getDateTimeFormatFromHints } from "~/utils/client-hints";
import type { RawFormatPrefs } from "~/utils/date-format";
import { formatDate } from "~/utils/date-format";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import type { ErrorLabel } from "~/utils/error";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { stripMarkdocDelimiters } from "~/utils/markdoc-sanitize";
import {
  wrapLinkForNote,
  wrapNameForNote,
  wrapUserLinkForNote,
} from "~/utils/markdoc-wrappers";
import type { RoleAccess } from "~/utils/permissions/role-access";
import { recordEvent, recordEvents } from "../activity-event/service.server";
import type {
  ActivityEventInput,
  ActorSnapshot,
} from "../activity-event/types";
import { createSystemBookingNote } from "../booking-note/service.server";
import { getUserByID } from "../user/service.server";

const label: ErrorLabel = "Booking";

/** Booking statuses that claim availability for a given window. */
const ACTIVE_BOOKING_STATUSES = [
  BookingStatus.RESERVED,
  BookingStatus.ONGOING,
  BookingStatus.OVERDUE,
] as const;

/**
 * The most distinct models one call may reserve in a single transaction.
 *
 * Every model in a batch costs its own round of work inside the one
 * interactive transaction the batch commits in: the two `SELECT … FOR UPDATE`
 * locks its caller takes, then, in {@link writeBookingModelRequestInTx}, the
 * booking and model lookups, the same two locks again, the current-quantity
 * read, the four windowed aggregates behind
 * {@link getAssetModelAvailability}, the by-name read, the upsert and the
 * activity event. Fourteen statements per model, and none of them can move
 * outside the transaction without giving up what the transaction is for: two
 * concurrent batches measuring the same free pool and both committing.
 *
 * **This number cannot bound the transaction on its own, and is not what
 * mainly protects it.** Two of the four aggregates filter through the model's
 * `Asset` relation, so Postgres drives a nested loop over that model's own
 * fan-out: its units, then each unit's `BookingAsset` rows. The cost is linear
 * in that fan-out, which is workspace data rather than anything a caller
 * passes. A model with a handful of units costs well under a millisecond to
 * measure; one with hundreds of units across years of bookings costs hundreds.
 * Capping the COUNT of models says nothing about the cost of each, so the
 * `timeout` both batch writers pass is what actually bounds the duration. This
 * limit keeps the ordinary case far inside that bound, and caps something the
 * timeout cannot: how much of the workspace one batch locks.
 *
 * Lock breadth is the sharper reason for a low number. Each model's pool lock
 * is held to COMMIT, so a batch blocks every concurrent reservation write and
 * every assignment touching any model it names, for as long as it runs. Twenty
 * is deliberately close to the number of models a small workspace has at all.
 *
 * Twenty is also exactly the asset index's default page, so ticking the header
 * checkbox on an unmodified page always fits. Reaching the limit takes a
 * widened page (the selector offers 50 and 100) or a selection carried across
 * pages, and splitting that costs one extra submit.
 */
export const MAX_MODELS_PER_RESERVATION_BATCH = 20;

/**
 * Interactive-transaction budget for a reservation batch, in milliseconds.
 *
 * Prisma's default is five seconds, and no client-level `transactionOptions`
 * raises it (`createDatabaseClient` passes none), so a batch writer that omits
 * this runs a multi-model loop on the budget meant for a single write. Fifteen
 * seconds is what every other multi-write transaction in this repo asks for.
 *
 * This is the bound that holds when {@link MAX_MODELS_PER_RESERVATION_BATCH}
 * cannot: per-model cost scales with each model's fan-out, so a legal batch of
 * heavily-booked models can take far longer than the same count of sparse
 * ones. Raising it further is not the answer if batches start expiring here.
 * A batch that needs more than fifteen seconds is holding every model's pool
 * lock for that long, and the fix is a smaller limit or a cheaper measurement,
 * not a longer window.
 */
export const RESERVATION_BATCH_TX_TIMEOUT_MS = 15_000;

/**
 * Refuses a batch naming more models than one transaction can carry.
 *
 * Counts DISTINCT models rather than submitted entries, because both batch
 * writers fold repeated entries for one model into a single write: a list that
 * names a model three times costs exactly what naming it once costs.
 *
 * Call before opening the transaction. Opening one to reject input holds locks
 * on behalf of a request that was never going to commit.
 *
 * @param assetModelIds - Every model id the batch names, repeats included.
 * @throws {ShelfError} 400 when the batch names more than
 *   {@link MAX_MODELS_PER_RESERVATION_BATCH} distinct models.
 */
export function assertReservationBatchWithinLimit(
  assetModelIds: string[]
): void {
  const distinctModels = new Set(assetModelIds).size;
  if (distinctModels <= MAX_MODELS_PER_RESERVATION_BATCH) return;

  throw new ShelfError({
    cause: null,
    label,
    status: 400,
    message: `Reserve at most ${MAX_MODELS_PER_RESERVATION_BATCH} models at a time. This selection names ${distinctModels}. Reserve them in smaller batches.`,
    shouldBeCaptured: false,
  });
}

/**
 * The `Booking` predicate for "overlaps this window".
 *
 * An absent end means a draft with no dates: nothing can overlap it, so the
 * predicate is empty and every active booking counts — the conservative
 * reading, and the one the DRAFT to RESERVED transition re-measures once real
 * dates exist. Shared so the pool read and the reservation lookup that gates
 * it always ask about the same span.
 */
function bookingWindowOverlap(
  from?: Date | null,
  to?: Date | null
): Prisma.BookingWhereInput {
  if (!from || !to) return {};
  return {
    OR: [
      { from: { lte: to }, to: { gte: from } },
      { from: { gte: from }, to: { lte: to } },
    ],
  };
}

/**
 * The bookings whose claim on a model pool reaches a window: the ones whose
 * dates overlap it, and the ones that start after it but already have a unit
 * of the measured models out. A check-out before the planned start keeps the
 * booking's dates, so its units are off the shelf over a stretch its dates do
 * not cover; {@link earlyDepartureOf} says which of its units that is.
 *
 * @param from - Start of the window
 * @param to - End of the window
 * @param unitOfTheseModels - The asset filter of the pool being measured
 * @returns A where clause; empty without a window, when every booking competes
 */
function bookingsReachingWindow(
  from: Date | null | undefined,
  to: Date | null | undefined,
  unitOfTheseModels: Prisma.AssetWhereInput
): Prisma.BookingWhereInput {
  if (!from || !to) return {};
  return {
    OR: [
      ...(bookingWindowOverlap(from, to).OR ?? []),
      {
        from: { gt: to },
        bookingAssets: {
          some: { asset: unitOfTheseModels, checkedOutAt: { lte: to } },
        },
      },
    ],
  };
}

/**
 * When a booking's unit left ahead of the booking's planned start, if it did
 * and is still out.
 *
 * @param slice - The unit's row on the booking, with its markers
 * @param plannedFrom - The booking's stored start
 * @returns The departure, or `null` when the unit has not left, is back, or
 *   left at or after the start
 */
function earlyDepartureOf(
  slice: { checkedOutAt?: Date | null; checkedInAt?: Date | null },
  plannedFrom: Date | null
): Date | null {
  const { checkedOutAt = null, checkedInAt = null } = slice;
  if (!plannedFrom || !checkedOutAt) return null;
  if (!isSliceOutByMarker({ checkedOutAt, checkedInAt })) return null;
  return checkedOutAt.getTime() < plannedFrom.getTime() ? checkedOutAt : null;
}

/**
 * The bookings that ended before a window and still have a unit of the
 * measured models out. By their dates they hold nothing in the window, so
 * their units count as free there; this read is what lets the pool say how
 * many of its free units are not back on the shelf yet
 * ({@link AssetModelUnitsNotReturned}).
 *
 * Only bookings whose end has also passed are read. One that ends before the
 * window but is still running has nothing late on it, and by its dates it has
 * no place in this window's pool at all.
 *
 * @param from - Start of the window
 * @param now - The current instant
 * @param unitOfTheseModels - The asset filter of the pool being measured
 * @returns A where clause, or `null` without a window: every booking competes
 *   then, so no unit out on one is counted as free
 */
function bookingsEndedBeforeWindowWithUnitOut(
  from: Date | null | undefined,
  now: Date,
  unitOfTheseModels: Prisma.AssetWhereInput
): Prisma.BookingWhereInput | null {
  if (!from) return null;
  return {
    to: { lt: from.getTime() < now.getTime() ? from : now },
    bookingAssets: {
      some: { asset: unitOfTheseModels, checkedOutAt: { not: null } },
    },
  };
}

/**
 * Whether a claim holds anything at some instant of the window, by the same
 * half-open reading as {@link measureModelPoolPeak}: the claim's span, clipped
 * to the window, is not empty. The pool read also returns bookings that start
 * after the window with a unit already out; their planned claim is not active
 * in it, only the early stretch of the departed unit is.
 *
 * Without a full window, or for a window that is a single instant, every claim
 * counts: the conservative reading.
 *
 * @param claim - The claim's own span (`null` ends are open)
 * @param window - The window being measured
 */
function claimIsActiveInWindow(
  claim: Pick<ModelPoolClaim, "from" | "to">,
  window: { from?: Date | null; to?: Date | null }
): boolean {
  if (!window.from || !window.to) return true;
  const windowFrom = window.from.getTime();
  const windowTo = window.to.getTime();
  if (windowTo <= windowFrom) return true;
  const start = Math.max(claim.from?.getTime() ?? windowFrom, windowFrom);
  const end = Math.min(claim.to?.getTime() ?? windowTo, windowTo);
  return start < end;
}

/**
 * Whether a booking ended before the window starts, so by its dates it claims
 * nothing in it.
 *
 * @param booking - The booking's stored end
 * @param windowStart - Start of the window, `null` when no full window is known
 */
function endedBeforeWindow(
  booking: { to: Date | null },
  windowStart: Date | null
): boolean {
  if (!windowStart || !booking.to) return false;
  return booking.to.getTime() < windowStart.getTime();
}

/* -------------------------------------------------------------------------- */
/*                          getAssetModelAvailability                         */
/* -------------------------------------------------------------------------- */

type GetAssetModelAvailabilityArgs = {
  assetModelId: string;
  organizationId: string;
  /**
   * Exclude this booking from the reserved-concrete + reserved-via-request
   * sums. Required — we never want a booking's own reservation to reduce
   * its own displayed availability.
   */
  bookingId: string;
  /**
   * Optional booking window. When both `from` and `to` are supplied the
   * reserved counts only include bookings whose window overlaps this
   * one — non-overlapping reservations don't compete for the same pool.
   * When either is missing (e.g. a DRAFT with no dates yet) we count
   * ALL active-status bookings as competing, which is the conservative
   * reading.
   */
  from?: Date | null;
  to?: Date | null;
  /**
   * Prisma client or active transaction; defaults to the global `db`.
   *
   * A caller deciding whether a reservation fits MUST pass its own `tx`.
   * Reading through the global client runs the counts outside the caller's
   * transaction, so they neither see its uncommitted writes nor participate
   * in the locks it holds, and two concurrent reservations both measure the
   * same free pool and both commit.
   */
  db?: AssetModelAvailabilityClient;
};

/**
 * The tagged-template `$queryRaw` an interactive transaction exposes. Declared
 * structurally so the transaction client satisfies it without a cast.
 */
type RawQueryClient = {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
};

/**
 * Custody rows reach the model only through `Asset`, and Prisma cannot group
 * by a relation field, so they are read as rows and summed per model in code.
 * `assetId` names the unit in custody, so the same unit named on another
 * booking is not deducted a second time.
 */
type CustodyOnModelRow = {
  assetId: string;
  quantity: number;
  asset: { assetModelId: string | null };
};

/** The select behind {@link CustodyOnModelRow}. */
type CustodyOnModelSelect = {
  assetId: true;
  quantity: true;
  asset: { select: { assetModelId: true } };
};

/**
 * One OTHER active booking that touches the window, with what it holds of the
 * measured models: the units it names and the reservations it is still owed.
 * The pool is measured at the instant demand peaks, and that needs each
 * claim's own dates, which a sum per model cannot carry.
 */
type PoolBookingRow = {
  id: string;
  name: string;
  from: Date | null;
  to: Date | null;
  bookingAssets: Array<{
    assetId: string;
    /** The slice's markers: together they say whether the unit is out. */
    checkedOutAt?: Date | null;
    checkedInAt?: Date | null;
    asset: { assetModelId: string | null };
  }>;
  modelRequests: Array<{
    assetModelId: string;
    quantity: number;
    fulfilledQuantity: number;
  }>;
};

/** The select behind {@link PoolBookingRow}. */
type PoolBookingSelect = {
  id: true;
  name: true;
  from: true;
  to: true;
  bookingAssets: {
    where: Prisma.BookingAssetWhereInput;
    select: {
      assetId: true;
      checkedOutAt: true;
      checkedInAt: true;
      asset: { select: { assetModelId: true } };
    };
  };
  modelRequests: {
    where: Prisma.BookingModelRequestWhereInput;
    select: { assetModelId: true; quantity: true; fulfilledQuantity: true };
  };
};

/**
 * The exact reads {@link getAssetModelAvailabilities} issues. Structural rather
 * than Prisma's own client type so an interactive transaction client
 * satisfies it without casting.
 */
export type AssetModelAvailabilityClient = {
  asset: {
    groupBy: (args: {
      by: ["assetModelId"];
      where: Prisma.AssetWhereInput;
      _count: { _all: true };
    }) => Promise<
      Array<{ assetModelId: string | null; _count: { _all: number } }>
    >;
  };
  custody: {
    findMany: (args: {
      where: Prisma.CustodyWhereInput;
      select: CustodyOnModelSelect;
    }) => Promise<CustodyOnModelRow[]>;
  };
  booking: {
    findMany: (args: {
      where: Prisma.BookingWhereInput;
      select: PoolBookingSelect;
    }) => Promise<PoolBookingRow[]>;
  };
};

/** Where inside the window a model's pool is tightest, and who holds it there. */
export type AssetModelPoolPeak = {
  /**
   * The instant at which demand on the pool peaks. `null` when the window is
   * missing (every claim is then counted as concurrent) or nothing claims the
   * pool at all.
   */
  at: Date | null;
  /**
   * Other bookings still owed unnamed units of the model at that instant, so
   * an operator can see which reservation to assign a specific unit to.
   */
  requestedBy: Array<{ id: string; name: string; outstanding: number }>;
};

/**
 * Units a pool counts as free for a window while they are still out on a
 * booking whose end has passed. A reservation over the window is a plan, and
 * such a unit is expected back before it starts, so it stays in `available`;
 * this is the part of `available` that is not on the shelf yet.
 *
 * `bookings` names other members' bookings. A caller shows it only to a member
 * who may see every booking (`access.bookings.seeAll`), and sends `count`
 * alone to everyone else.
 */
export type AssetModelUnitsNotReturned = {
  /**
   * How many of the pool's `available` units are such units. Never more than
   * `available`: when other reservations take part of the pool, which of the
   * remaining free units are the late ones is not known, so this is the most
   * it can be.
   */
  count: number;
  /** The bookings still holding them, with the units each has out. */
  bookings: Array<{ id: string; name: string; units: number }>;
};

/**
 * {@link AssetModelUnitsNotReturned} as one member may see it: the count for
 * everyone, the bookings only for a member who sees every booking. A member
 * who sees only their own would otherwise learn the names of other members'
 * bookings from an availability hint.
 *
 * @param notReturned - The pool's late units, as measured
 * @param viewer.seesAllBookings - `access.bookings.seeAll` of the member
 * @returns The same count, with the bookings left out for a restricted member
 */
export function unitsNotReturnedForViewer(
  notReturned: AssetModelUnitsNotReturned,
  viewer: { seesAllBookings: boolean }
): AssetModelUnitsNotReturned {
  return viewer.seesAllBookings
    ? notReturned
    : { count: notReturned.count, bookings: [] };
}

export type AssetModelAvailability = {
  total: number;
  inCustody: number;
  /**
   * Distinct units other bookings hold by name at the peak instant. A unit
   * that moves from one booking to the next is one unit, not one per booking.
   */
  reservedConcrete: number;
  /** Units other bookings are still owed by model at the peak instant. */
  reservedViaRequest: number;
  /** Total reserved at the peak (concrete + via request). */
  reserved: number;
  available: number;
  peak: AssetModelPoolPeak;
  /** The part of `available` still out on a booking whose end has passed. */
  notReturned: AssetModelUnitsNotReturned;
};

/**
 * One other booking's claim on a model's pool, as {@link measureModelPoolPeak}
 * sees it.
 */
export type ModelPoolClaim = {
  bookingId: string;
  bookingName: string;
  /**
   * When the claim holds: the booking's own dates, or, for units that left
   * ahead of its start, from that departure to the start. `null` means "the
   * whole window".
   */
  from: Date | null;
  to: Date | null;
  /** Distinct units of the model the booking holds by name. */
  named: ReadonlySet<string>;
  /** Units of the booking's model request still unassigned. */
  outstanding: number;
};

/**
 * Measures a model pool's demand at the instant inside `window` where it
 * peaks. Never add the claims up: bookings run for months and move the same
 * units from one job to the next, so the claims overlapping a window
 * routinely total more units than the model has while no two of them run at
 * the same time. A pool is full only when it is full at some instant. The
 * quantity-tracked pool follows the same rule (`peakConcurrent` in
 * `@shelf/quantity-control`); this one also keeps the peak instant and the
 * bookings active at it, so a refusal can name them.
 *
 * Demand only changes when a claim starts, so the instants worth measuring
 * are the window's start and every claim's start inside it. A claim is active
 * on `[start, end)`: one that ends exactly when another begins never overlaps
 * it, the same tie-break `peakConcurrent` applies. The earliest instant wins a
 * tie, so the date in a refusal is the first day the operator has to free.
 *
 * One sorted sweep over the claims' starts and ends: a running count of
 * outstanding units, and a per-unit count of the active claims naming each
 * unit, so a unit named by two concurrent claims counts once. At one instant
 * ends are applied before starts, which is what makes the interval
 * end-exclusive. Cost is O(E log E) for E start and end events plus the named
 * units they carry, whatever the length of the window.
 *
 * Without a window there is nothing to sweep: every claim counts as concurrent,
 * the conservative reading for a draft without dates.
 *
 * Pure, and exported for its own tests.
 */
export function measureModelPoolPeak(
  claims: ModelPoolClaim[],
  window: { from?: Date | null; to?: Date | null }
): {
  named: number;
  requested: number;
  at: Date | null;
  requestedBy: AssetModelPoolPeak["requestedBy"];
} {
  const requestedBy = (active: ModelPoolClaim[]) =>
    active
      .filter((claim) => claim.outstanding > 0)
      .map((claim) => ({
        id: claim.bookingId,
        name: claim.bookingName,
        outstanding: claim.outstanding,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  const demandOf = (active: ModelPoolClaim[]) => {
    const named = new Set<string>();
    let requested = 0;
    for (const claim of active) {
      for (const assetId of claim.named) named.add(assetId);
      requested += claim.outstanding;
    }
    return { named: named.size, requested };
  };

  if (claims.length === 0) {
    return { named: 0, requested: 0, at: null, requestedBy: [] };
  }

  if (!window.from || !window.to) {
    return { ...demandOf(claims), at: null, requestedBy: requestedBy(claims) };
  }

  const windowFrom = window.from.getTime();
  const windowTo = window.to.getTime();
  // A window that is a single instant has no half-open interior; the claims
  // that reach that instant are the ones active on it, so no claim ends. A
  // claim that starts after the instant, or ended before it, does not reach
  // it: the pool read also returns bookings that start later with a unit
  // already out, and only their early stretch can reach the instant.
  const degenerate = windowTo <= windowFrom;
  const reachesInstant = (claim: ModelPoolClaim) =>
    (claim.from?.getTime() ?? windowFrom) <= windowFrom &&
    (claim.to?.getTime() ?? windowFrom) >= windowFrom;
  const bounded = claims
    .filter((claim) => !degenerate || reachesInstant(claim))
    .map((claim) => ({
      claim,
      start: Math.max(claim.from?.getTime() ?? windowFrom, windowFrom),
      end: degenerate
        ? Infinity
        : Math.min(claim.to?.getTime() ?? windowTo, windowTo),
    }))
    // A claim whose clamped interval is empty is never active.
    .filter(({ start, end }) => start < end);
  const activeAt = (t: number) =>
    bounded
      .filter(({ start, end }) => start <= t && t < end)
      .map(({ claim }) => claim);

  const instants = [
    ...new Set([
      windowFrom,
      ...bounded
        .map(({ start }) => start)
        .filter((start) => degenerate || start < windowTo),
    ]),
  ].sort((a, b) => a - b);

  // Ends sort before starts at the same time: `[start, end)`.
  type SweepEvent = { time: number; isStart: boolean; claim: ModelPoolClaim };
  const events: SweepEvent[] = [];
  for (const { claim, start, end } of bounded) {
    events.push({ time: start, isStart: true, claim });
    if (end !== Infinity) events.push({ time: end, isStart: false, claim });
  }
  events.sort(
    (a, b) => a.time - b.time || Number(a.isStart) - Number(b.isStart)
  );

  const holders = new Map<string, number>();
  let distinctNamed = 0;
  let requested = 0;
  let next = 0;
  let best: { at: number; demand: number } | null = null;
  for (const t of instants) {
    while (next < events.length && events[next].time <= t) {
      const { isStart, claim } = events[next++];
      requested += isStart ? claim.outstanding : -claim.outstanding;
      for (const assetId of claim.named) {
        const count = (holders.get(assetId) ?? 0) + (isStart ? 1 : -1);
        if (isStart && count === 1) distinctNamed += 1;
        if (!isStart && count === 0) distinctNamed -= 1;
        if (count === 0) holders.delete(assetId);
        else holders.set(assetId, count);
      }
    }
    const demand = distinctNamed + requested;
    if (best === null || demand > best.demand) best = { at: t, demand };
  }
  if (best === null || best.demand === 0) {
    return { named: 0, requested: 0, at: null, requestedBy: [] };
  }
  const active = activeAt(best.at);
  return {
    ...demandOf(active),
    at: new Date(best.at),
    requestedBy: requestedBy(active),
  };
}

/** The refusal for a model id the caller's workspace does not hold. */
export function assetModelNotFound(): ShelfError {
  return new ShelfError({
    cause: null,
    label,
    status: 404,
    message: "Asset model not found in current workspace.",
    shouldBeCaptured: false,
  });
}

/**
 * Serializes reservations competing for several `AssetModel` pools, in one
 * statement.
 *
 * Availability is a read-then-decide: count what is free, then write a row
 * claiming some of it. Under READ COMMITTED a plain `SELECT` inside a
 * transaction takes no lock, so two concurrent reservations both read the
 * same free pool and both commit — the sum then exceeds what exists. Taking
 * `FOR UPDATE` on the model row first makes the second caller wait for the
 * first to commit and re-read the pool it actually left behind.
 *
 * The model row is the right grain for POOL contention: what competes is
 * "requests for this model", across bookings. It is not a lock on any one
 * reservation, and most writers of a `BookingModelRequest` row never take it
 * — `materializeModelRequestForAsset` does not, and
 * `assertModelUnitsNotReservedElsewhere` skips it for a write that fits
 * inside the booking's own remaining units. A caller that needs one
 * reservation held still needs {@link lockModelRequestRow}.
 *
 * Scoped by `organizationId` as well as `id`, so a caller supplying another
 * workspace's model id takes no lock on it rather than contending on a row it
 * cannot see, the same rule as `lockAssetForQuantityUpdate`.
 *
 * Rows are locked in plain code-unit id order, the order every writer of these
 * rows uses, so two transactions contending for the same models cannot
 * deadlock. `FOR UPDATE` locks rows as the sorted result is produced, and
 * `COLLATE "C"` makes the database's order byte order, which is what
 * JavaScript's `sort()` gives for these ASCII ids whatever collation the
 * database was created with. Same shape as `lockAssetsForQuantityUpdate`.
 *
 * @param tx - Prisma interactive transaction client
 * @param assetModelIds - Models whose pools are being claimed; duplicates are
 *   ignored, and an empty list issues no query
 * @param organizationId - The caller's authenticated organization id
 * @throws {ShelfError} 404 if any model is not in the caller's workspace
 */
export async function lockAssetModelsForReservation(
  tx: RawQueryClient,
  assetModelIds: string[],
  organizationId: string
): Promise<void> {
  const ids = [...new Set(assetModelIds)];
  const locked = await lockExistingAssetModelsForReservation(
    tx,
    ids,
    organizationId
  );
  if (locked.size < ids.length) throw assetModelNotFound();
}

/**
 * {@link lockAssetModelsForReservation} without the refusal: takes the same
 * `FOR UPDATE` locks, in the same order and workspace scope, and returns the
 * models it found instead of throwing when one is missing.
 *
 * For a caller that read the model ids off assets before locking them, where a
 * missing model was deleted in between and its assets now have none. Such a
 * caller re-reads the assets under their lock and checks their models against
 * the returned set, rather than failing on a model nobody holds any more.
 *
 * @param tx - Prisma interactive transaction client
 * @param assetModelIds - Models whose pools are being claimed; duplicates are
 *   ignored, and an empty list issues no query
 * @param organizationId - The caller's authenticated organization id
 * @returns The models locked: those that exist in the workspace
 */
export async function lockExistingAssetModelsForReservation(
  tx: RawQueryClient,
  assetModelIds: string[],
  organizationId: string
): Promise<Set<string>> {
  const ids = [...new Set(assetModelIds)].sort();
  if (ids.length === 0) return new Set();

  // Column names are literal: `AssetModel` declares no `@map`.
  // @see {@link file://./../../../../../.claude/rules/raw-sql-respects-prisma-map.md}
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "AssetModel"
    WHERE id IN (${Prisma.join(ids)}) AND "organizationId" = ${organizationId}
    ORDER BY id COLLATE "C"
    FOR UPDATE
  `;
  return new Set((rows ?? []).map((row) => row.id));
}

/**
 * Locks the models whose pools a change is about to shrink: archiving an
 * asset, or taking it out of service. "Create assets from stock" takes the
 * same lock on the model its new assets join.
 *
 * `FOR NO KEY UPDATE` is the weakest lock that still waits for, and is waited
 * on by, a reservation's {@link lockAssetModelsForReservation} (`FOR UPDATE`),
 * so a reservation either measures the pool before the change or after it.
 * Unlike `FOR UPDATE` it does not block the key-share lock a row pointing at
 * the model takes through its foreign key. Linking an asset to the model locks
 * the asset row and then takes that key-share lock, so with `FOR UPDATE` here
 * a change holding the model and waiting on that asset would deadlock with it.
 * A model being deleted waits for this lock too.
 *
 * A model already deleted matches no row and is left out of the returned set:
 * its assets now have no model, which the caller reads under its asset lock. A
 * caller that needs the model to exist checks the set and throws
 * {@link assetModelNotFound}.
 * Ids are locked in the same byte order as {@link lockAssetModelsForReservation},
 * scoped by `organizationId`.
 *
 * @param tx - Prisma interactive transaction client
 * @param assetModelIds - Models whose pools are shrinking; duplicates are
 *   ignored, and an empty list issues no query
 * @param organizationId - The caller's authenticated organization id
 * @returns The models locked: those that still exist in the workspace
 */
export async function lockAssetModelPoolsForShrink(
  tx: RawQueryClient,
  assetModelIds: string[],
  organizationId: string
): Promise<Set<string>> {
  const ids = [...new Set(assetModelIds)].sort();
  if (ids.length === 0) return new Set();

  // Column names are literal: `AssetModel` declares no `@map`.
  // @see {@link file://./../../../../../.claude/rules/raw-sql-respects-prisma-map.md}
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "AssetModel"
    WHERE id IN (${Prisma.join(ids)}) AND "organizationId" = ${organizationId}
    ORDER BY id COLLATE "C"
    FOR NO KEY UPDATE
  `;
  return new Set((rows ?? []).map((row) => row.id));
}

/**
 * {@link lockAssetModelsForReservation} for a single model, for callers that
 * claim one pool at a time. Takes the same row lock under the same workspace
 * scope; a single row needs no ordering.
 *
 * @param tx - Prisma interactive transaction client
 * @param assetModelId - Model whose pool is being claimed
 * @param organizationId - The caller's authenticated organization id
 * @throws {ShelfError} 404 if the model is not in the caller's workspace
 */
async function lockAssetModelForReservation(
  tx: RawQueryClient,
  assetModelId: string,
  organizationId: string
): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "AssetModel" WHERE id = ${assetModelId} AND "organizationId" = ${organizationId} FOR UPDATE
  `;

  if (!rows || rows.length === 0) throw assetModelNotFound();
}

/**
 * Serializes every writer of one booking's reservation of one model.
 *
 * `quantity` and `fulfilledQuantity` are moved by different callers: an
 * operator sets the first, assignment increments the second
 * ({@link materializeModelRequestForAsset}), and cancellation removes the row
 * on the condition that the second is zero. Each of those decisions is taken
 * in application code against a row the transaction has read, so without a
 * lock on that row the decision rests on a snapshot another transaction is
 * free to invalidate before the write lands — leaving `fulfilledQuantity`
 * above `quantity`, or deleting a reservation whose units have just arrived
 * and stripping their provenance through the FK's `ON DELETE SET NULL`.
 *
 * The pool lock cannot stand in for this.
 * {@link assertModelUnitsNotReservedElsewhere} skips it entirely for a write
 * that fits inside the booking's own remaining units — which is exactly the
 * assignment that competes here.
 *
 * Locks nothing when the reservation does not exist yet: there is no row to
 * lock, and two concurrent creates serialize on the unique constraint
 * instead, which the upsert's `wasCreated` discriminator already expects.
 *
 * Needs no `organizationId` of its own: both callers prove the booking
 * belongs to the caller's workspace before reaching this.
 *
 * Callers that take both locks take {@link lockAssetModelForReservation}
 * FIRST, matching the order assignment takes them in, so the two paths cannot
 * deadlock.
 *
 * @param tx - Prisma interactive transaction client
 * @param bookingId - The booking whose reservation is being written
 * @param assetModelId - The reserved model
 */
async function lockModelRequestRow(
  tx: RawQueryClient,
  bookingId: string,
  assetModelId: string
): Promise<void> {
  // Column names are literal — `BookingModelRequest` declares no `@map`.
  // @see {@link file://./../../../../../.claude/rules/raw-sql-respects-prisma-map.md}
  await tx.$queryRaw`
    SELECT "id" FROM "BookingModelRequest"
    WHERE "bookingId" = ${bookingId} AND "assetModelId" = ${assetModelId}
    FOR UPDATE
  `;
}

/** Sums each row's `quantity` into the model of the unit it sits on. */
function sumQuantityByModel(rows: CustodyOnModelRow[]): Map<string, number> {
  const byModel = new Map<string, number>();
  for (const row of rows) {
    const assetModelId = row.asset.assetModelId;
    if (!assetModelId) continue;
    byModel.set(assetModelId, (byModel.get(assetModelId) ?? 0) + row.quantity);
  }
  return byModel;
}

/**
 * A unit of a model's pool: an asset book-by-model can hand out.
 *
 * INDIVIDUAL only, because QUANTITY_TRACKED assets have their own quantity
 * booking path. Not archived and not out of service, because neither can be
 * booked. Every read that measures a pool uses this one definition, on both
 * sides of the comparison: the pool itself ({@link getAssetModelAvailabilities})
 * and the units a booking is charged for holding ({@link readOwnNamedUnits}).
 * Filtering only the pool would charge a booking for a unit the pool no
 * longer counts, and refuse it over nothing.
 */
const MODEL_POOL_UNIT = {
  type: AssetType.INDIVIDUAL,
  archivedAt: null,
  outOfServiceAt: null,
} satisfies Prisma.AssetWhereInput;

/** Arguments for {@link getAssetModelAvailabilities}. */
type GetAssetModelAvailabilitiesArgs = Omit<
  GetAssetModelAvailabilityArgs,
  "assetModelId"
> & {
  /** Models to measure. Duplicates are ignored. */
  assetModelIds: string[];
};

/**
 * Compute availability for several `AssetModel`s over one booking window.
 *
 * Three Prisma reads, whatever the number of models: an interactive
 * transaction runs its statements one after another on a single connection,
 * so a per-model read inside one costs a round trip per model. The statement
 * count is fixed but is more than three: the custody read and the booking read
 * carry nested relation selects, and without the `relationJoins` preview
 * feature Prisma resolves each nested relation with a follow-up query (the
 * booking's `bookingAssets`, their `asset`, its `modelRequests`, and the
 * custody rows' `asset`). Every model asked for gets an entry, with zeros for
 * a model that has no rows.
 *
 * `reservedConcrete` and `reservedViaRequest` are what OTHER bookings take
 * from the pool at the instant inside the window where that is largest
 * ({@link measureModelPoolPeak}), not the sum of every booking that touches
 * the window. Custody is not dated, so it is deducted in full, and a unit in
 * custody is left out of the units other bookings hold by name.
 *
 * Safe to call from any loader/action path. Does not mutate. Excludes the
 * supplied `bookingId` from reservation sums.
 *
 * @returns One {@link AssetModelAvailability} per distinct id asked for
 * @throws {ShelfError} When any of the reads fails
 */
export async function getAssetModelAvailabilities(
  args: GetAssetModelAvailabilitiesArgs
): Promise<Map<string, AssetModelAvailability>> {
  return (await readModelPools(args)).availabilities;
}

/** What {@link readModelPools} reads for a set of models. */
type ModelPools = {
  /** One entry per distinct model asked for. */
  availabilities: Map<string, AssetModelAvailability>;
  /**
   * Per model, what each OTHER booking overlapping the window takes from the
   * pool. A model nobody else touches has no entry.
   */
  claimsByModel: Map<string, ModelPoolClaim[]>;
};

/**
 * The reads behind {@link getAssetModelAvailabilities}, with the other
 * bookings' claims the availability was measured from.
 *
 * {@link measureModelPoolFits} needs the claims themselves: a unit the
 * measured booking names can be the very unit another claim names (two
 * bookings holding it back to back), and only the claims say so.
 *
 * @throws {ShelfError} When any of the reads fails
 */
async function readModelPools({
  assetModelIds,
  organizationId,
  bookingId,
  from,
  to,
  db: dbClient,
}: GetAssetModelAvailabilitiesArgs): Promise<ModelPools> {
  const ids = [...new Set(assetModelIds)];
  const availabilities = new Map<string, AssetModelAvailability>();
  const claimsByModel = new Map<string, ModelPoolClaim[]>();
  if (ids.length === 0) return { availabilities, claimsByModel };

  const client = dbClient ?? db;

  try {
    const unitOfTheseModels: Prisma.AssetWhereInput = {
      organizationId,
      assetModelId: { in: ids },
      ...MODEL_POOL_UNIT,
    };
    const windowReach = bookingsReachingWindow(from, to, unitOfTheseModels);
    const now = new Date();
    // A window is known only with both ends, the same test `windowReach`
    // applies. With one end missing every booking competes, so none is late.
    const windowStart = from && to ? from : null;
    const endedWithUnitOut = bookingsEndedBeforeWindowWithUnitOut(
      windowStart,
      now,
      unitOfTheseModels
    );
    // Without a window `windowReach` is empty and every booking is read.
    const bookingsToRead: Prisma.BookingWhereInput =
      windowReach.OR && endedWithUnitOut
        ? { OR: [...windowReach.OR, endedWithUnitOut] }
        : windowReach;

    const [totalRows, custodyRows, otherBookings] = await Promise.all([
      // The pool: see `MODEL_POOL_UNIT`. The custody and booking reads below
      // read the same asset set, so the subtraction stays coherent: a unit
      // that is not in the pool is deducted from it nowhere.
      client.asset.groupBy({
        by: ["assetModelId"],
        // The same filter as `unitOfTheseModels`, written inline: `groupBy`
        // infers its row type from a literal argument.
        where: {
          organizationId,
          assetModelId: { in: ids },
          ...MODEL_POOL_UNIT,
        },
        _count: { _all: true },
      }),
      // Units currently held by team members / users.
      client.custody.findMany({
        where: { asset: unitOfTheseModels },
        select: {
          assetId: true,
          quantity: true,
          asset: { select: { assetModelId: true } },
        },
      }),
      // The OTHER active bookings that reach the window (their dates overlap
      // it, or a unit of theirs left before their start) and that hold units
      // of these models, by name or by reservation, each with those rows, plus
      // the ones that ended before the window with a unit still out. One
      // read whatever the number of models or bookings. Only units STILL
      // OUTSTANDING on a reservation count (`quantity - fulfilledQuantity`):
      // fulfilled units have been materialised into `BookingAsset` rows and
      // arrive as named units.
      client.booking.findMany({
        where: {
          organizationId,
          id: { not: bookingId },
          status: { in: [...ACTIVE_BOOKING_STATUSES] },
          ...bookingsToRead,
          AND: [
            {
              OR: [
                { bookingAssets: { some: { asset: unitOfTheseModels } } },
                {
                  modelRequests: {
                    some: { assetModelId: { in: ids }, fulfilledAt: null },
                  },
                },
              ],
            },
          ],
        },
        select: {
          id: true,
          name: true,
          from: true,
          to: true,
          bookingAssets: {
            where: { asset: unitOfTheseModels },
            select: {
              assetId: true,
              checkedOutAt: true,
              checkedInAt: true,
              asset: { select: { assetModelId: true } },
            },
          },
          modelRequests: {
            where: { assetModelId: { in: ids }, fulfilledAt: null },
            select: {
              assetModelId: true,
              quantity: true,
              fulfilledQuantity: true,
            },
          },
        },
      }),
    ]);

    const totalByModel = new Map<string, number>();
    for (const row of totalRows) {
      if (row.assetModelId) totalByModel.set(row.assetModelId, row._count._all);
    }
    const inCustodyByModel = sumQuantityByModel(custodyRows);
    // Custody is deducted in full above, so a unit in custody that another
    // booking also names must not be charged again as a named unit.
    const unitsInCustody = new Set(custodyRows.map((row) => row.assetId));

    // One claim per (model, booking): the units the booking names of the
    // model (a unit holding both a standalone and a kit row counts once) plus
    // what it is still owed of it. A booking with units out ahead of its
    // start has one more claim per departure, over the stretch before it.
    type MutableClaim = Omit<ModelPoolClaim, "named"> & { named: Set<string> };
    const claimsByModelAndBooking = new Map<
      string,
      Map<string, MutableClaim>
    >();
    /**
     * The claim of `booking` on a model over its own dates, or, with
     * `leftAt`, its claim over the stretch from that departure to its
     * planned start.
     */
    const claimFor = (
      assetModelId: string,
      booking: PoolBookingRow,
      leftAt?: Date
    ) => {
      let byBooking = claimsByModelAndBooking.get(assetModelId);
      if (!byBooking) {
        byBooking = new Map();
        claimsByModelAndBooking.set(assetModelId, byBooking);
      }
      const key = leftAt ? `${booking.id}@${leftAt.getTime()}` : booking.id;
      let claim = byBooking.get(key);
      if (!claim) {
        claim = {
          bookingId: booking.id,
          bookingName: booking.name,
          from: leftAt ?? booking.from,
          to: leftAt ? booking.from : booking.to,
          named: new Set<string>(),
          outstanding: 0,
        };
        byBooking.set(key, claim);
      }
      return claim;
    };
    /**
     * Per model, the units still out on a booking that ended before the
     * window and whose end has passed, by booking. Such a booking claims
     * nothing in the window; its units are what `notReturned` reports.
     */
    const lateUnitsByModel = new Map<
      string,
      Map<string, { name: string; unitIds: Set<string> }>
    >();
    for (const booking of otherBookings) {
      if (endedBeforeWindow(booking, windowStart)) {
        // Late only once its end has passed: until then its units are out as
        // planned, and due back before the window.
        const endHasPassed =
          booking.to !== null && booking.to.getTime() < now.getTime();
        for (const row of endHasPassed ? booking.bookingAssets : []) {
          const { checkedOutAt = null, checkedInAt = null } = row;
          if (!row.asset.assetModelId || unitsInCustody.has(row.assetId)) {
            continue;
          }
          if (!isSliceOutByMarker({ checkedOutAt, checkedInAt })) continue;
          let byBooking = lateUnitsByModel.get(row.asset.assetModelId);
          if (!byBooking) {
            byBooking = new Map();
            lateUnitsByModel.set(row.asset.assetModelId, byBooking);
          }
          let late = byBooking.get(booking.id);
          if (!late) {
            late = { name: booking.name, unitIds: new Set() };
            byBooking.set(booking.id, late);
          }
          late.unitIds.add(row.assetId);
        }
        continue;
      }
      for (const row of booking.bookingAssets) {
        if (!row.asset.assetModelId || unitsInCustody.has(row.assetId)) {
          continue;
        }
        claimFor(row.asset.assetModelId, booking).named.add(row.assetId);
        // A unit that left before the booking's planned start is off the
        // shelf from that departure, a stretch the booking's own dates do
        // not cover. It is claimed there too, for as long as it is out.
        const leftAt = earlyDepartureOf(row, booking.from);
        if (leftAt) {
          claimFor(row.asset.assetModelId, booking, leftAt).named.add(
            row.assetId
          );
        }
      }
      for (const request of booking.modelRequests) {
        const outstanding = Math.max(
          0,
          request.quantity - request.fulfilledQuantity
        );
        if (outstanding === 0) continue;
        claimFor(request.assetModelId, booking).outstanding += outstanding;
      }
    }

    for (const assetModelId of ids) {
      const total = totalByModel.get(assetModelId) ?? 0;
      const inCustody = inCustodyByModel.get(assetModelId) ?? 0;
      const claims = [
        ...(claimsByModelAndBooking.get(assetModelId)?.values() ?? []),
      ];
      if (claims.length > 0) claimsByModel.set(assetModelId, claims);
      const peak = measureModelPoolPeak(claims, { from, to });
      const reservedConcrete = peak.named;
      const reservedViaRequest = peak.requested;
      const reserved = reservedConcrete + reservedViaRequest;
      const available = Math.max(0, total - inCustody - reserved);

      // A late unit that a claim inside the window also names is deducted
      // there as a named unit, so it is not one of the free ones. A claim
      // wholly outside the window deducts nothing, so it hides nothing either.
      const namedInWindow = new Set(
        claims
          .filter((claim) => claimIsActiveInWindow(claim, { from, to }))
          .flatMap((claim) => [...claim.named])
      );
      const lateUnitIds = new Set<string>();
      const lateBookings: AssetModelUnitsNotReturned["bookings"] = [];
      for (const [lateBookingId, late] of lateUnitsByModel.get(assetModelId) ??
        []) {
        const units = [...late.unitIds].filter((id) => !namedInWindow.has(id));
        if (units.length === 0) continue;
        for (const id of units) lateUnitIds.add(id);
        lateBookings.push({
          id: lateBookingId,
          name: late.name,
          units: units.length,
        });
      }
      const notReturnedCount = Math.min(lateUnitIds.size, available);

      availabilities.set(assetModelId, {
        total,
        inCustody,
        reservedConcrete,
        reservedViaRequest,
        reserved,
        available,
        peak: { at: peak.at, requestedBy: peak.requestedBy },
        notReturned: {
          count: notReturnedCount,
          // With nothing free, no free unit is late: name no booking either.
          bookings: notReturnedCount > 0 ? lateBookings : [],
        },
      });
    }
    return { availabilities, claimsByModel };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: "Failed to compute asset-model availability.",
      additionalData: { assetModelIds: ids, bookingId, organizationId },
    });
  }
}

/**
 * Compute availability for one `AssetModel` over a booking window.
 *
 * {@link getAssetModelAvailabilities} for a single model, so there is one
 * implementation of the pool math. Callers measuring several models should
 * call the batch directly.
 *
 * Safe to call from any loader/action path. Does not mutate. Excludes
 * the supplied `bookingId` from reservation sums.
 *
 * @throws {ShelfError} When any of the reads fails
 */
export async function getAssetModelAvailability({
  assetModelId,
  ...args
}: GetAssetModelAvailabilityArgs): Promise<AssetModelAvailability> {
  const availabilities = await getAssetModelAvailabilities({
    ...args,
    assetModelIds: [assetModelId],
  });
  // The batch returns an entry for every id it is asked about.
  return availabilities.get(assetModelId)!;
}

/**
 * The day a pool refusal points at, in the acting user's locale and time zone
 * when the caller has them, UTC otherwise. A refusal is read by the person who
 * has to free a unit, so it names the first day that needs freeing.
 */
function formatPoolDay(at: Date, hints?: ClientHint): string {
  const options = { day: "numeric", month: "short", year: "numeric" } as const;
  const utc = { locale: "en-US", timeZone: "UTC" };
  try {
    return getDateTimeFormatFromHints(hints ?? utc, options).format(at);
  } catch {
    // The hint cookie is not validated upstream; a time zone Intl rejects
    // must not turn a refusal into a crash inside the caller's transaction.
    return getDateTimeFormatFromHints(utc, options).format(at);
  }
}

/** The `user` read {@link resolveUserFormatPrefsById} issues, structurally. */
type UserFormatPrefsClient = {
  user: {
    findFirst: (args: {
      where: { id: string };
      select: {
        dateFormat: true;
        timeFormat: true;
        weekStart: true;
        timeZone: true;
      };
    }) => Promise<RawFormatPrefs | null>;
  };
};

/**
 * Builds the formatter for the days a refusal names, in the acting user's own
 * date preferences when `userId` is given (date only, no time). Without a
 * user, or when the preferences cannot be read or applied, it falls back to
 * {@link formatPoolDay}: a refusal must never fail on how it prints a date.
 *
 * Call only on the refusal path, never before a guard knows it will throw: the
 * preference read is one more statement inside the caller's transaction.
 *
 * @param args.userId - The acting user, whose preferences the day follows
 * @param args.hints - The request's locale and time zone, for the fallback and
 *   for preferences the user has not set
 * @param args.tx - The caller's transaction client
 * @returns A function formatting one instant as a day
 */
async function poolDayFormatter({
  userId,
  hints,
  tx,
}: {
  userId?: string;
  hints?: ClientHint;
  tx: UserFormatPrefsClient;
}): Promise<(at: Date) => string> {
  const fallback = (at: Date) => formatPoolDay(at, hints);
  if (!userId) return fallback;
  try {
    const prefs = await resolveUserFormatPrefsById(userId, hints ?? null, tx);
    return (at: Date) => {
      try {
        return formatDate(at, prefs);
      } catch {
        return fallback(at);
      }
    };
  } catch {
    return fallback;
  }
}

/**
 * Names the bookings that still hold a model by reservation, so the operator
 * knows where a specific unit can be assigned to free the pool.
 */
function describeRequestedBy(
  requestedBy: AssetModelPoolPeak["requestedBy"]
): string {
  const names = requestedBy.map((booking) => `"${booking.name}"`);
  if (names.length === 0) return "";
  if (names.length <= 3) {
    return names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  }
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** `n` with "unit" or "units". */
function units(n: number): string {
  return `${n} ${n === 1 ? "unit" : "units"}`;
}

/**
 * What a pool already owes at its peak instant, as one clause: custody first,
 * then units other bookings hold by name, then units still promised by model.
 *
 * @param revealOtherBookings - Whether the reader may see other members'
 *   bookings. Only then are the bookings owed units by model named; otherwise
 *   the clause says only that they are other bookings.
 */
function describePoolDeductions(
  availability: AssetModelAvailability,
  revealOtherBookings: boolean
): string {
  const requestedBy = revealOtherBookings
    ? describeRequestedBy(availability.peak.requestedBy)
    : "";
  return [
    availability.inCustody > 0
      ? `${units(availability.inCustody)} in custody`
      : null,
    availability.reservedConcrete > 0
      ? `${units(availability.reservedConcrete)} on other bookings`
      : null,
    availability.reservedViaRequest > 0
      ? `${units(availability.reservedViaRequest)} reserved by model ${
          requestedBy ? `for ${requestedBy}` : "for other bookings"
        }`
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
}

/**
 * The second half of a refusal sentence, after "but": the day the pool runs
 * out and what holds it then.
 *
 * `available` is clamped to zero while the deductions are not, so a pool that
 * is claimed beyond its size (a unit archived or taken into custody after it
 * was promised by model) cannot be written as "0 of 3 are free"
 * followed by deductions that add up to more than 3. That case states the
 * claim against the pool instead.
 *
 * @param availability - The pool, measured at its peak
 * @param day - The formatted peak day, or `null` when the pool has no peak
 *   instant (no window)
 * @param revealOtherBookings - See {@link describePoolDeductions}
 * @returns e.g. ` on May 1, 2026 only 0 of 3 are free: 1 unit in custody, ...`
 */
function describePoolAtPeak(
  availability: AssetModelAvailability,
  day: string | null,
  revealOtherBookings: boolean
): string {
  const when = day ? ` on ${day}` : " for these dates";
  const deductions = describePoolDeductions(availability, revealOtherBookings);
  const claimed = availability.inCustody + availability.reserved;
  if (claimed > availability.total) {
    return `${when} none are free: ${units(claimed)} ${
      claimed === 1 ? "is" : "are"
    } claimed against a pool of ${availability.total} (${deductions})`;
  }
  return `${when} only ${availability.available} of ${availability.total} ${
    availability.total === 1 ? "is" : "are"
  } free${deductions ? `: ${deductions}` : ""}`;
}

/**
 * The pool numbers a refusal may carry in its `additionalData`, which the
 * HTTP layer serialises into the response body for any role. The bookings
 * holding reservations at the peak are named in the message only for a reader
 * allowed to see them (`revealOtherBookings`); their ids never leave the
 * server, because a user who may only see their own bookings must not be able
 * to enumerate other people's. The same goes for the bookings still holding
 * late units: a refusal carries how many units are not back, never on which
 * bookings.
 */
function availabilityForErrorData(availability: AssetModelAvailability) {
  const { peak, notReturned, ...numbers } = availability;
  return {
    ...numbers,
    notReturned: unitsNotReturnedForViewer(notReturned, {
      seesAllBookings: false,
    }),
    peakAt: peak.at,
  };
}

/* -------------------------------------------------------------------------- */
/*                    assertModelUnitsNotReservedElsewhere                    */
/* -------------------------------------------------------------------------- */

/** An INDIVIDUAL asset about to hold a standalone row on a booking. */
type ModelUnitCandidate = Pick<Asset, "id" | "title" | "assetModelId">;

/**
 * The reads {@link assertModelUnitsNotReservedElsewhere} issues on top of the
 * availability reads, including the acting user's date preferences a refusal
 * reads. Structural, like {@link AssetModelAvailabilityClient}, so an
 * interactive transaction client satisfies it without a cast.
 */
export type ModelReservationGuardClient = RawQueryClient &
  AssetModelAvailabilityClient &
  UserFormatPrefsClient & {
    bookingModelRequest: {
      findMany: (args: {
        where: Prisma.BookingModelRequestWhereInput;
        select: {
          assetModelId: true;
          quantity: true;
          fulfilledQuantity: true;
        };
      }) => Promise<
        Array<{
          assetModelId: string;
          quantity: number;
          fulfilledQuantity: number;
        }>
      >;
    };
    asset: AssetModelAvailabilityClient["asset"] & {
      findMany: (args: {
        where: Prisma.AssetWhereInput;
        select: {
          id: true;
          assetModelId: true;
          outOfServiceAt: true;
          custody: { select: { id: true }; take: 1 };
        };
      }) => Promise<
        Array<{
          id: string;
          assetModelId: string | null;
          outOfServiceAt: Date | null;
          custody: Array<{ id: string }>;
        }>
      >;
    };
    assetModel: {
      findMany: (args: {
        where: Prisma.AssetModelWhereInput;
        select: { id: true; name: true };
      }) => Promise<Array<{ id: string; name: string }>>;
    };
  };

type AssertModelUnitsNotReservedElsewhereArgs = {
  /**
   * The INDIVIDUAL assets about to hold a `BookingAsset` row on `bookingId`,
   * whether that row is standalone or kit-driven. Assets without a model are
   * ignored.
   *
   * Kit-driven units belong here: a model pool has ONE axis, and
   * {@link getAssetModelAvailability} counts every INDIVIDUAL `BookingAsset`
   * row of the model without looking at `assetKitId`. A unit arriving inside a
   * kit therefore leaves the loose pool exactly as a loose one does, and it can
   * discharge a model reservation on the same terms.
   *
   * QUANTITY_TRACKED assets are not model units and must not be passed.
   */
  assets: ModelUnitCandidate[];
  bookingId: string;
  /**
   * The booking's status at the time of the write. A DRAFT claims nothing on
   * the pool yet, so everything it would hold of a model has to fit. An active
   * booking already holds its units and its own request, so only the units a
   * write adds beyond that request are measured; a write that merely fulfils
   * the request never changes what the booking takes from the pool.
   */
  bookingStatus: BookingStatus;
  /**
   * The booking's window is changing (an extension). The pool for the new
   * dates has never measured this booking, so its whole footprint is checked
   * again, exactly as for a draft, even though nothing is being added.
   */
  windowChanged?: boolean;
  /**
   * `assets` are the booking's units off the shelf ahead of its planned start
   * (leaving now or already out), and `from` to `to` is the stretch before
   * that start. Only those units are charged: neither the units it holds for
   * later nor its request's unassigned remainder take anything there. They are
   * measured whatever the status is or the write adds.
   */
  departingUnitsOnly?: boolean;
  organizationId: string;
  /**
   * The booking's window. When either end is missing there is nothing to
   * overlap, so the check is skipped; the DRAFT → RESERVED transition runs it
   * again once the dates exist.
   */
  from: Date | null | undefined;
  to: Date | null | undefined;
  /**
   * The caller's interactive transaction. Required: the model lock only
   * serialises writers when it is held by the transaction that goes on to
   * write, and the counts only see that transaction's own rows through it.
   */
  tx: ModelReservationGuardClient;
  /** Acting user's locale and time zone, for the day a refusal names. */
  hints?: ClientHint;
  /**
   * The acting user. When given, a refusal names its day in that user's own
   * date preferences, read only once the guard knows it will refuse. Without
   * it the day follows `hints`, else UTC.
   */
  userId?: string;
  /**
   * Whether the acting user may see other members' bookings (callers pass
   * `access.bookings.seeAll`). Only then does a refusal name the other
   * bookings holding the model; otherwise it calls them "other bookings".
   * Defaults to `false`.
   */
  revealOtherBookings?: boolean;
};

/** Groups asset ids by model, each asset counted once per model. */
function groupAssetIdsByModel(
  rows: Array<{ assetId: string; assetModelId: string | null }>
): Map<string, Set<string>> {
  const byModel = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.assetModelId) continue;
    const ids = byModel.get(row.assetModelId) ?? new Set<string>();
    ids.add(row.assetId);
    byModel.set(row.assetModelId, ids);
  }
  return byModel;
}

/** Units of one model a booking holds by name, and how many are in custody. */
type OwnNamedUnits = {
  /**
   * Distinct asset ids, standalone and kit-driven alike, that are units of the
   * pool. Out-of-service units the booking holds are not among them.
   */
  unitIds: Set<string>;
  /** How many of those units a custodian is holding. */
  inCustody: number;
  /** Those units: the subset of `unitIds` a custodian is holding. */
  inCustodyUnitIds: Set<string>;
  /**
   * The units the booking holds that are out of service. They are not part of
   * the pool, so they are charged to neither side of a pool comparison.
   */
  outOfServiceUnitIds: Set<string>;
};

/**
 * The units of these models a booking holds by name, with the subset a
 * custodian holds.
 *
 * Both halves feed a pool comparison, and each answers a question the sums in
 * {@link getAssetModelAvailability} cannot:
 *
 * - **Kit-driven rows count.** A kit member is a physical unit off the loose
 *   pool, and the pool read already counts it that way for every OTHER booking
 *   (`reservedConcrete` does not filter `assetKitId`). Leaving it out of the
 *   booking's own footprint is the asymmetry that lets a booking hold a unit
 *   through a kit and still name another. `unitIds` is a set, so an asset
 *   carrying both a standalone and a kit row counts once.
 * - **Custody is already deducted.** `available` subtracts every unit of the
 *   model a custodian holds. Charging such a unit again as a named one refuses
 *   a booking that took nothing a foreign reservation could have drawn on.
 * - **Out-of-service units are not pool units.** The pool leaves them out
 *   (`MODEL_POOL_UNIT`), so a booking that holds one, for instance a unit
 *   taken out of service while it was checked out, is not charged for it.
 *   They are returned apart, in `outOfServiceUnitIds`, so a caller holding
 *   the booking's asset ids can leave them out of its own count too.
 *
 * @param args.assetModelIds - Models to report on; others are ignored
 * @returns One entry per model that has at least one held unit
 */
export async function readOwnNamedUnits({
  bookingId,
  assetModelIds,
  organizationId,
  tx,
}: {
  bookingId: string;
  assetModelIds: string[];
  organizationId: string;
  tx: Pick<ModelReservationGuardClient, "asset">;
}): Promise<Map<string, OwnNamedUnits>> {
  const rows = await tx.asset.findMany({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: units the booking already holds count toward its footprint whether or not archived since
    where: {
      organizationId,
      assetModelId: { in: assetModelIds },
      type: AssetType.INDIVIDUAL,
      bookingAssets: { some: { bookingId } },
    },
    select: {
      id: true,
      assetModelId: true,
      outOfServiceAt: true,
      // Existence only: the count of rows is irrelevant, a unit is either in
      // someone's hands or it is not.
      custody: { select: { id: true }, take: 1 },
    },
  });

  const byModel = new Map<string, OwnNamedUnits>();
  for (const row of rows) {
    if (!row.assetModelId) continue;
    const entry = byModel.get(row.assetModelId) ?? {
      unitIds: new Set<string>(),
      inCustody: 0,
      inCustodyUnitIds: new Set<string>(),
      outOfServiceUnitIds: new Set<string>(),
    };
    if (isOutOfService(row)) {
      entry.outOfServiceUnitIds.add(row.id);
    } else if (!entry.unitIds.has(row.id)) {
      entry.unitIds.add(row.id);
      if (row.custody.length > 0) {
        entry.inCustody += 1;
        entry.inCustodyUnitIds.add(row.id);
      }
    }
    byModel.set(row.assetModelId, entry);
  }
  return byModel;
}

/**
 * Models in `assetModelIds` that another booking still owes unnamed units of,
 * over the same window {@link getAssetModelAvailability} measures.
 *
 * This is the only thing the by-name guard protects. A model nobody has
 * reserved cannot be over-committed by naming its units: named units and the
 * units other bookings hold by name are disjoint sets, because the per-asset
 * conflict rule already forbids one unit on two overlapping bookings. So a
 * model that fails this test needs no lock, no pool read and no decision — and
 * skipping it is what keeps a picker page of N models from costing 4N queries.
 *
 * @param args.excludeBookingId - The booking being written; its own request is
 *   a promise to itself, not competition
 * @returns The subset of `assetModelIds` with outstanding foreign units
 */
export async function findModelsReservedByOtherBookings({
  assetModelIds,
  excludeBookingId,
  organizationId,
  from,
  to,
  db: dbClient,
}: {
  assetModelIds: string[];
  excludeBookingId: string;
  organizationId: string;
  from?: Date | null;
  to?: Date | null;
  db?: Pick<ModelReservationGuardClient, "bookingModelRequest">;
}): Promise<Set<string>> {
  if (assetModelIds.length === 0) return new Set();

  const client = dbClient ?? db;
  const rows = await client.bookingModelRequest.findMany({
    where: {
      assetModelId: { in: assetModelIds },
      bookingId: { not: excludeBookingId },
      fulfilledAt: null,
      booking: {
        organizationId,
        status: { in: [...ACTIVE_BOOKING_STATUSES] },
        ...bookingWindowOverlap(from, to),
      },
    },
    select: { assetModelId: true, quantity: true, fulfilledQuantity: true },
  });

  const outstandingByModel = new Map<string, number>();
  for (const row of rows) {
    outstandingByModel.set(
      row.assetModelId,
      (outstandingByModel.get(row.assetModelId) ?? 0) +
        (row.quantity - row.fulfilledQuantity)
    );
  }
  return new Set(
    [...outstandingByModel.entries()]
      .filter(([, outstanding]) => outstanding > 0)
      .map(([assetModelId]) => assetModelId)
  );
}

/** What a booking would take from one model's pool once a write lands. */
type ModelClaim = {
  assetModelId: string;
  /** Units of the model the booking holds by name after the write. */
  named: number;
  /**
   * The same units minus the ones a custodian holds — what the booking
   * actually takes from the pool a foreign reservation draws on. This is the
   * number the pool is compared against; `named` only states the claim.
   */
  namedNotInCustody: number;
  /** Units of the booking's own request still unassigned after the write. */
  stillToAssign: number;
};

/**
 * Refuses to book a model's units by name when other bookings have already
 * reserved that model's free pool for the same window.
 *
 * A `BookingModelRequest` promises N unnamed units of a model. Naming one of
 * those units on another booking takes it out of the pool the promise draws
 * from, so it competes for the same units as the request even though no
 * `BookingAsset` row ever names the request. This guard is the per-asset
 * counterpart of the reservation guard in {@link upsertBookingModelRequest}:
 * both measure the same pool through {@link getAssetModelAvailability}, under
 * the same per-model lock.
 *
 * The pool is measured excluding `bookingId`, so what is compared against it is
 * the booking's whole footprint on the model once the write lands: the units it
 * will hold by name (its existing ones plus `assets`, each asset counted once,
 * kit-driven rows included) and the units of its own outstanding request that
 * stay unassigned. A new unit fulfils that request before it claims anything
 * (see {@link fulfilModelRequestsForAssets}), so run this before fulfilment,
 * while the request is still outstanding.
 *
 * Two things are deliberately NOT charged to the booking. Units a custodian
 * holds are already deducted from the pool, so naming one takes nothing a
 * reservation could have drawn on. And a model no other booking is owed units
 * of is skipped entirely — nothing can be over-committed there, because one
 * unit cannot sit on two overlapping bookings. That skip is what keeps the
 * cost at one query for the overwhelming majority of writes, and it is taken
 * under the model locks so a reservation cannot appear after it.
 *
 * A DRAFT holds nothing on the pool yet, so its whole footprint must fit. An
 * active booking's footprint is already on the pool; only a write that adds
 * units beyond its own request is measured, and a write that only fulfils the
 * request is never refused, even on a pool that is already over-committed.
 * When the window changes (`windowChanged`), the pool for the new dates has
 * never seen this booking, so its whole footprint is measured again. A
 * check-out before the planned start (`departingUnitsOnly`) is measured over
 * the stretch before that start, where only the units leaving count.
 *
 * @throws {ShelfError} 400 (`shouldBeCaptured: false`) naming every model whose
 *   units do not fit, in one message.
 * @throws {ShelfError} 404 when a model is not in the caller's workspace.
 */
export async function assertModelUnitsNotReservedElsewhere({
  assets,
  bookingId,
  bookingStatus,
  windowChanged = false,
  departingUnitsOnly = false,
  organizationId,
  from,
  to,
  tx,
  hints,
  userId,
  revealOtherBookings = false,
}: AssertModelUnitsNotReservedElsewhereArgs): Promise<void> {
  if (!from || !to) return;

  const newAssetIdsByModel = groupAssetIdsByModel(
    assets.map((asset) => ({
      assetId: asset.id,
      assetModelId: asset.assetModelId,
    }))
  );
  if (newAssetIdsByModel.size === 0) return;
  const candidateModelIds = [...newAssetIdsByModel.keys()];

  const ownRequests = await tx.bookingModelRequest.findMany({
    where: {
      bookingId,
      assetModelId: { in: candidateModelIds },
      fulfilledAt: null,
    },
    select: { assetModelId: true, quantity: true, fulfilledQuantity: true },
  });
  const remainingByModel = new Map<string, number>();
  for (const request of ownRequests) {
    remainingByModel.set(
      request.assetModelId,
      (remainingByModel.get(request.assetModelId) ?? 0) +
        Math.max(0, request.quantity - request.fulfilledQuantity)
    );
  }

  // Units of these models the booking already holds by name. They are not in
  // `availability` (it excludes this booking), so they count on the booking's
  // side.
  const heldByModel = await readOwnNamedUnits({
    bookingId,
    assetModelIds: candidateModelIds,
    organizationId,
    tx,
  });

  /**
   * The booking's footprint on one model once the write lands, from one read
   * of the units it holds, and how many units the write adds to it.
   */
  const claimOf = (
    assetModelId: string,
    held: OwnNamedUnits | undefined
  ): { claim: ModelClaim; addedUnits: number } => {
    const heldAssetIds = held?.unitIds ?? new Set<string>();
    // An out-of-service unit the booking holds is not a unit of the pool, so
    // it is charged to neither side. Without this a window change on a
    // booking that has such a unit out would be measured as claiming a unit
    // the pool no longer counts, and be refused over nothing.
    const newAssetIds = [...newAssetIdsByModel.get(assetModelId)!].filter(
      (assetId) => !held?.outOfServiceUnitIds.has(assetId)
    );
    const addedUnits = newAssetIds.filter(
      (assetId) => !heldAssetIds.has(assetId)
    ).length;
    const remaining = remainingByModel.get(assetModelId) ?? 0;
    // Before the planned start only the units off the shelf take anything:
    // the caller names them (leaving now or already out). A unit the booking
    // holds for later stays on the shelf until then.
    const named = new Set(
      departingUnitsOnly ? newAssetIds : [...newAssetIds, ...heldAssetIds]
    );
    return {
      addedUnits,
      claim: {
        assetModelId,
        named: named.size,
        // `available` has already deducted every unit of this model a
        // custodian holds. A named unit among them takes nothing a foreign
        // reservation could have drawn on, so charging it again would refuse
        // the booking for a unit that was never in the promisable pool. Only
        // units this booking holds can be discounted: a unit it is merely
        // adding is not yet known to be one of them.
        // In `departingUnitsOnly` mode only the named units off the shelf are
        // charged, so only those among them a custodian holds are discounted.
        namedNotInCustody:
          named.size -
          (departingUnitsOnly
            ? newAssetIds.filter((id) => held?.inCustodyUnitIds.has(id)).length
            : held?.inCustody ?? 0),
        stillToAssign: departingUnitsOnly
          ? 0
          : Math.max(0, remaining - addedUnits),
      },
    };
  };

  const isDraft = bookingStatus === BookingStatus.DRAFT;
  const claims: ModelClaim[] = [];
  for (const assetModelId of newAssetIdsByModel.keys()) {
    const { claim, addedUnits } = claimOf(
      assetModelId,
      heldByModel.get(assetModelId)
    );
    // On an active booking a write that stays within its own request adds no
    // claim: the units it names were promised to it already. A window change,
    // or a departure ahead of the start, is measured in full, whatever it adds.
    if (
      !isDraft &&
      !windowChanged &&
      !departingUnitsOnly &&
      addedUnits <= (remainingByModel.get(assetModelId) ?? 0)
    ) {
      continue;
    }
    claims.push(claim);
  }
  if (claims.length === 0) return;

  // Every lock is taken in one statement, in the global id order
  // `lockAssetModelsForReservation` imposes, before any pool is measured,
  // matching the reservation guard.
  //
  // The claims are sorted in the same plain code-unit order so the refusal
  // names models in a stable order. `localeCompare` would be a second ordering
  // over one lock set.
  claims.sort((a, b) =>
    a.assetModelId < b.assetModelId
      ? -1
      : a.assetModelId > b.assetModelId
      ? 1
      : 0
  );
  await lockAssetModelsForReservation(
    tx,
    claims.map((claim) => claim.assetModelId),
    organizationId
  );

  /**
   * Only a model another booking still owes unnamed units of can be
   * over-committed by naming units, so only those are worth measuring. Read
   * through `tx` and AFTER the locks: a competing `upsertBookingModelRequest`
   * is serialised behind them, so a reservation cannot slip in between this
   * answer and the write it gates.
   */
  const contestedModelIds = await findModelsReservedByOtherBookings({
    assetModelIds: claims.map((claim) => claim.assetModelId),
    excludeBookingId: bookingId,
    organizationId,
    from,
    to,
    db: tx,
  });
  const contestedModelClaims = claims.filter((claim) =>
    contestedModelIds.has(claim.assetModelId)
  );
  if (contestedModelClaims.length === 0) return;

  /**
   * The units the booking holds, read again under the locks: a take-out or a
   * put-back takes the same model lock, so this read and the pool read below
   * see each unit in one service state. The read above decided only which
   * models to measure, and a unit's service state does not change that.
   */
  const heldUnderLock = await readOwnNamedUnits({
    bookingId,
    assetModelIds: contestedModelClaims.map((claim) => claim.assetModelId),
    organizationId,
    tx,
  });
  const contestedClaims = contestedModelClaims.map(
    ({ assetModelId }) =>
      claimOf(assetModelId, heldUnderLock.get(assetModelId)).claim
  );

  // One batched read for every contested model, under the locks above.
  const availabilities = await getAssetModelAvailabilities({
    assetModelIds: contestedClaims.map((claim) => claim.assetModelId),
    organizationId,
    bookingId,
    from,
    to,
    db: tx,
  });

  const shortfalls: Array<
    ModelClaim & { availability: AssetModelAvailability }
  > = [];
  for (const claim of contestedClaims) {
    // The batch returns an entry for every id it is asked about.
    const availability = availabilities.get(claim.assetModelId)!;
    if (
      claim.namedNotInCustody + claim.stillToAssign >
      availability.available
    ) {
      shortfalls.push({ ...claim, availability });
    }
  }
  if (shortfalls.length === 0) return;

  const models = await tx.assetModel.findMany({
    where: {
      id: { in: shortfalls.map((s) => s.assetModelId) },
      organizationId,
    },
    select: { id: true, name: true },
  });
  const nameById = new Map(models.map((m) => [m.id, m.name]));
  const formatDay = await poolDayFormatter({ userId, hints, tx });

  // One sentence per model, written for the person who has to free a unit:
  // what this booking needs, the day the pool runs out, and what holds it
  // then.
  const lines = shortfalls.map((s) => {
    const { availability } = s;
    const needs =
      s.stillToAssign > 0
        ? `${units(s.named)} by name and ${units(
            s.stillToAssign
          )} still to assign from its own reservation`
        : `${units(s.named)} by name`;
    const day = availability.peak.at ? formatDay(availability.peak.at) : null;
    return `"${
      nameById.get(s.assetModelId) ?? s.assetModelId
    }": this booking needs ${needs}, but${describePoolAtPeak(
      availability,
      day,
      revealOtherBookings
    )}.`;
  });
  // The remedy points at the bookings by name only for a reader who can see
  // them; anyone else is told what to free without being told whose it is.
  const remedy = revealOtherBookings
    ? "Change the dates, or free a unit of that model: assign a specific unit to the reservation named above, or remove a unit from one of those bookings."
    : "Change the dates, or free a unit of that model: a specific unit assigned to a reservation on another booking, or a unit removed from another booking, makes room for this one.";

  throw new ShelfError({
    cause: null,
    label,
    status: 400,
    shouldBeCaptured: false,
    title: "Not enough units",
    message: `Some assets cannot be booked for these dates:\n${lines.join(
      "\n"
    )}\n${remedy}`,
    additionalData: {
      bookingId,
      shortfalls: shortfalls.map(({ availability, ...claim }) => ({
        ...claim,
        availability: availabilityForErrorData(availability),
      })),
    },
  });
}

/* -------------------------------------------------------------------------- */
/*                            measureModelPoolFit                             */
/* -------------------------------------------------------------------------- */

/**
 * The reads {@link measureModelPoolFits} issues. Structural, like
 * {@link AssetModelAvailabilityClient}, so an interactive transaction client
 * satisfies it without a cast.
 */
export type ModelPoolFitClient = Pick<
  ModelReservationGuardClient,
  "asset" | "custody" | "booking" | "bookingModelRequest"
>;

/** What one model's free pool holds, and what one booking takes from it. */
export type ModelPoolFit = {
  /** The pool, measured with this booking excluded. */
  availability: AssetModelAvailability;
  /**
   * Units of the model the booking holds by name, less the ones a custodian
   * holds. `availability.available` has already deducted every unit in
   * custody, so charging one again refuses a booking over units the pool never
   * offered.
   */
  namedNotInCustody: number;
  /** Units of the booking's own reservation that stay unassigned. */
  outstanding: number;
  /** Whether both halves of that footprint fit inside the free pool. */
  fits: boolean;
};

/**
 * Measures one booking's whole footprint on several models' pools.
 *
 * {@link getAssetModelAvailabilities} excludes the booking, so BOTH halves of
 * what it takes belong on the booking's side of the comparison: the units it
 * holds by name, and the units of its own reservation that stay unassigned. A
 * reservation and a named unit draw on the same physical pool, so measuring
 * either half alone lets a pair of writes that each pass still over-commit it.
 *
 * A fixed number of statements whatever the number of models: the pool reads
 * of {@link getAssetModelAvailabilities} (three Prisma reads, plus the
 * follow-up queries Prisma issues for their nested relations) and one
 * {@link readOwnNamedUnits} (one more, plus one for its `custody` relation).
 *
 * Callers take {@link lockAssetModelsForReservation} on the models FIRST. This
 * is a read-then-decide, and under READ COMMITTED a plain `SELECT` takes no
 * lock, so two callers otherwise measure the same free pool and both commit.
 *
 * Reports the numbers rather than refusing, because the callers refuse in
 * different registers: adding a reservation names the model and the quantity
 * asked for, a booking starting to claim the pool names every model that no
 * longer fits.
 *
 * @param args.outstandingByModel - Per model, units of the booking's
 *   reservation left unassigned once the caller's write lands. Already-fulfilled
 *   units are named units, so they belong to the other half and have to be
 *   netted out of this one. The keys are the models measured.
 * @param args.from - Start of the window being claimed. With either end
 *   missing there is nothing to overlap, so every active booking competes, per
 *   {@link getAssetModelAvailabilities}.
 * @param args.to - End of that window.
 * @param args.tx - The caller's interactive transaction. Required: the counts
 *   see the transaction's own rows, and take part in its locks, only through it.
 * @returns One {@link ModelPoolFit} per key of `outstandingByModel`
 */
export async function measureModelPoolFits({
  bookingId,
  organizationId,
  from,
  to,
  outstandingByModel,
  tx,
}: {
  bookingId: string;
  organizationId: string;
  from: Date | null | undefined;
  to: Date | null | undefined;
  outstandingByModel: Map<string, number>;
  tx: ModelPoolFitClient;
}): Promise<Map<string, ModelPoolFit>> {
  const fits = new Map<string, ModelPoolFit>();
  const assetModelIds = [...outstandingByModel.keys()];
  if (assetModelIds.length === 0) return fits;

  const { availabilities, claimsByModel } = await readModelPools({
    assetModelIds,
    organizationId,
    bookingId,
    from,
    to,
    db: tx,
  });

  const heldByModel = await readOwnNamedUnits({
    bookingId,
    assetModelIds,
    organizationId,
    tx,
  });

  for (const [assetModelId, outstanding] of outstandingByModel) {
    // The batch returns an entry for every id it is asked about.
    const availability = availabilities.get(assetModelId)!;
    const held = heldByModel.get(assetModelId);
    const ownUnits = new Set(
      [...(held?.unitIds ?? [])].filter(
        (unitId) => !held?.inCustodyUnitIds.has(unitId)
      )
    );
    /**
     * The booking's claim is swept with everyone else's, so a unit it names
     * that another claim also names in the window counts once. That happens
     * when a window grows over a neighbour's: two bookings holding one unit
     * back to back share it for the time they now overlap, and that unit is
     * one unit of demand on the pool, not two. Whether the booking may hold
     * the unit over that time is the per-asset conflict rule's question.
     * When no unit is shared this is the booking's footprint on top of the
     * others' peak, the same as comparing it with `availability.available`.
     */
    const peak = measureModelPoolPeak(
      [
        ...(claimsByModel.get(assetModelId) ?? []),
        {
          bookingId,
          bookingName: "",
          from: null,
          to: null,
          named: ownUnits,
          outstanding,
        },
      ],
      { from, to }
    );
    fits.set(assetModelId, {
      availability,
      namedNotInCustody: ownUnits.size,
      outstanding,
      fits:
        peak.named + peak.requested <=
        availability.total - availability.inCustody,
    });
  }
  return fits;
}

/**
 * Measures one booking's whole footprint on one model's pool.
 *
 * {@link measureModelPoolFits} for a single model; see it for what is measured
 * and the lock a caller takes first.
 *
 * @param args.outstanding - Units of the booking's reservation left unassigned
 *   once the caller's write lands, net of already-fulfilled units.
 * @param args.tx - The caller's interactive transaction.
 */
export async function measureModelPoolFit({
  assetModelId,
  outstanding,
  ...args
}: {
  bookingId: string;
  assetModelId: string;
  organizationId: string;
  from: Date | null | undefined;
  to: Date | null | undefined;
  outstanding: number;
  tx: ModelPoolFitClient;
}): Promise<ModelPoolFit> {
  const fits = await measureModelPoolFits({
    ...args,
    outstandingByModel: new Map([[assetModelId, outstanding]]),
  });
  // The batch returns an entry for every model it is asked about.
  return fits.get(assetModelId)!;
}

/* -------------------------------------------------------------------------- */
/*                    lockModelsForOutstandingRequests                        */
/* -------------------------------------------------------------------------- */

/**
 * Statuses of the bookings whose model reservations an archive can leave
 * short: {@link findModelReservationsShortAfterArchive} reads these, and the
 * archive locks them before its asset lock so it can note them.
 */
export const MODEL_SHORTFALL_BOOKING_STATUSES = [
  BookingStatus.DRAFT,
  BookingStatus.RESERVED,
  BookingStatus.ONGOING,
  BookingStatus.OVERDUE,
] as const;

/**
 * Model reservations an archive would leave short (issue #382).
 *
 * Archiving an asset takes one unit out of its model's pool, and a booking
 * that reserved units of that model by model request can then be promised
 * more than the pool holds. Called INSIDE the archive transaction, after the
 * archive write: the pool is measured through `tx`, so it already excludes
 * the assets being archived ({@link getAssetModelAvailability} counts only
 * active units).
 *
 * Drafts are included although they do not claim the pool yet: a draft that
 * no longer fits is refused when it is reserved, so its owner should hear
 * about it now, not then.
 *
 * The caller holds the models' locks ({@link lockAssetModelsForReservation}),
 * the lock a reservation measures the pool under. So a reservation either
 * committed before this read, and is measured here, or waits and then
 * measures the pool without the archived units. The archive still goes ahead
 * once the user confirms.
 *
 * @param args.assetModelIds - Models of the assets being archived
 * @param args.organizationId - The caller's workspace
 * @param args.tx - The archive transaction, already holding the archive write
 * @returns One entry per booking left short, empty when every reservation fits
 */
export async function findModelReservationsShortAfterArchive({
  assetModelIds,
  organizationId,
  tx,
}: {
  assetModelIds: string[];
  organizationId: string;
  tx: ModelPoolFitClient;
}): Promise<ModelReservationShortfall[]> {
  const modelIds = [...new Set(assetModelIds)];
  if (modelIds.length === 0) return [];

  // The reservations themselves are untouched by the archive, so the plain
  // client reads them; only the pool below needs the transaction's view.
  const requests = await db.bookingModelRequest.findMany({
    where: {
      assetModelId: { in: modelIds },
      fulfilledAt: null,
      booking: {
        organizationId,
        status: { in: [...MODEL_SHORTFALL_BOOKING_STATUSES] },
      },
    },
    select: {
      bookingId: true,
      assetModelId: true,
      quantity: true,
      fulfilledQuantity: true,
      booking: { select: { name: true, from: true, to: true } },
      assetModel: { select: { name: true } },
    },
  });

  // One measurement per booking rather than per reservation: a booking has
  // one window and at most one reservation per model, so its reservations
  // share every input the batch needs.
  const outstandingRequests = requests.filter(
    (request) => request.quantity - request.fulfilledQuantity > 0
  );
  const requestsByBooking = new Map<string, typeof outstandingRequests>();
  for (const request of outstandingRequests) {
    const group = requestsByBooking.get(request.bookingId) ?? [];
    group.push(request);
    requestsByBooking.set(request.bookingId, group);
  }

  const fitsByBooking = new Map<string, Map<string, ModelPoolFit>>();
  for (const [bookingId, group] of requestsByBooking) {
    fitsByBooking.set(
      bookingId,
      await measureModelPoolFits({
        bookingId,
        organizationId,
        from: group[0].booking.from,
        to: group[0].booking.to,
        outstandingByModel: new Map(
          group.map((request) => [
            request.assetModelId,
            request.quantity - request.fulfilledQuantity,
          ])
        ),
        tx,
      })
    );
  }

  // Reported in the order the reservations were read.
  const shortfalls: ModelReservationShortfall[] = [];
  for (const request of outstandingRequests) {
    // Every outstanding reservation was measured above.
    const fit = fitsByBooking
      .get(request.bookingId)!
      .get(request.assetModelId)!;
    if (fit.fits) continue;

    shortfalls.push({
      bookingId: request.bookingId,
      bookingName: request.booking.name,
      modelName: request.assetModel.name,
      short:
        fit.namedNotInCustody + fit.outstanding - fit.availability.available,
    });
  }
  return shortfalls;
}

/** One model reservation on a booking that the free pool can no longer fill. */
export type BookingModelShortfall = {
  assetModelId: string;
  modelName: string;
  /** Units of the reservation still unassigned. */
  outstanding: number;
  /** Units the booking can still get for its dates, after its named units. */
  available: number;
  /** Units the reservation is promised beyond what the pool holds. */
  short: number;
};

/**
 * The booking's own model reservations that its dates can no longer fill.
 *
 * A reservation is measured when the booking leaves DRAFT, but the pool can
 * shrink afterwards (an admin archiving a unit with "Archive anyway", for
 * example). This re-measures every outstanding reservation against the pool as
 * it is now, the same way {@link findModelReservationsShortAfterArchive} does,
 * so the booking page can warn its owner before check-out refuses it.
 *
 * Read-only and lock-free, for a page loader: the numbers are a warning, and
 * the reserve and check-out guards still measure under their own locks. Every
 * reservation is measured in one batched pass through the global client.
 *
 * @param args.booking - The booking, with its dates and outstanding reservations
 * @param args.organizationId - The caller's workspace
 * @returns One entry per reservation left short, empty when all fit
 */
export async function findModelRequestShortfallsForBooking(
  args: Omit<MeasureModelRequestsForBookingArgs, "viewer">
): Promise<BookingModelShortfall[]> {
  const { shortfalls } = await measureModelRequestsForBooking({
    ...args,
    // The shortfalls name no other booking, so the viewer does not matter.
    viewer: { seesAllBookings: false },
  });
  return shortfalls;
}

/**
 * One model reservation on a booking whose free pool includes units that are
 * still out on a booking whose end has passed.
 */
export type BookingModelUnitsNotReturned = AssetModelUnitsNotReturned & {
  assetModelId: string;
  /**
   * Whether the reservation cannot be filled from the shelf alone: what the
   * booking takes of the model is more than the free units that are back.
   */
  needed: boolean;
};

/** Arguments for {@link measureModelRequestsForBooking}. */
type MeasureModelRequestsForBookingArgs = {
  booking: {
    id: string;
    from: Date | null;
    to: Date | null;
    modelRequests: Array<{
      assetModelId: string;
      quantity: number;
      fulfilledQuantity: number;
      fulfilledAt: Date | string | null;
      assetModel: { name: string };
    }>;
  };
  organizationId: string;
  /** Who reads the result (see {@link unitsNotReturnedForViewer}). */
  viewer: { seesAllBookings: boolean };
};

/**
 * What the booking page says about the booking's outstanding model
 * reservations, from one measurement of their pools: the ones its dates can no
 * longer fill, and the ones whose free units are partly not back yet.
 *
 * Read-only and lock-free, like {@link findModelRequestShortfallsForBooking}:
 * both lists are warnings, and the guards measure under their own locks.
 *
 * @param args.booking - The booking, with its dates and outstanding reservations
 * @param args.organizationId - The caller's workspace
 * @param args.viewer - Decides whether the late bookings are named
 * @returns `shortfalls`, one per reservation left short, and `notReturned`,
 *   one per reservation with late units among its free ones
 */
export async function measureModelRequestsForBooking({
  booking,
  organizationId,
  viewer,
}: MeasureModelRequestsForBookingArgs): Promise<{
  shortfalls: BookingModelShortfall[];
  notReturned: BookingModelUnitsNotReturned[];
}> {
  const outstandingRequests = booking.modelRequests.flatMap((request) => {
    if (request.fulfilledAt) return [];
    const outstanding = request.quantity - request.fulfilledQuantity;
    return outstanding > 0 ? [{ request, outstanding }] : [];
  });

  // One batched measurement for every reservation: they share the booking's
  // window, and a booking holds at most one reservation per model.
  const fits = await measureModelPoolFits({
    bookingId: booking.id,
    organizationId,
    from: booking.from,
    to: booking.to,
    outstandingByModel: new Map(
      outstandingRequests.map(({ request, outstanding }) => [
        request.assetModelId,
        outstanding,
      ])
    ),
    tx: db,
  });

  const shortfalls: BookingModelShortfall[] = [];
  const notReturned: BookingModelUnitsNotReturned[] = [];
  for (const { request, outstanding } of outstandingRequests) {
    // Every outstanding reservation was measured above.
    const fit = fits.get(request.assetModelId)!;
    const late = fit.availability.notReturned;
    if (late.count > 0) {
      notReturned.push({
        ...unitsNotReturnedForViewer(late, viewer),
        assetModelId: request.assetModelId,
        needed:
          fit.namedNotInCustody + outstanding >
          fit.availability.available - late.count,
      });
    }
    if (fit.fits) continue;
    const available = Math.max(
      0,
      fit.availability.available - fit.namedNotInCustody
    );
    shortfalls.push({
      assetModelId: request.assetModelId,
      modelName: request.assetModel.name,
      outstanding,
      available,
      short: outstanding - available,
    });
  }
  return { shortfalls, notReturned };
}

/**
 * Locks every `AssetModel` a booking still owes units for.
 *
 * Locks on these rows are taken in one order everywhere: the booking row, then
 * `AssetModel`, then `BookingModelRequest`. The reservation writers take the
 * model before the request row, so a transaction that wants a booking's request
 * rows held for its whole duration has to take the models FIRST. Taking the
 * request rows first inverts that pair, and the two transactions deadlock
 * against each other with no booking lock between them to serialise the pair.
 *
 * One statement, in plain code-unit order (the order every writer of these
 * rows uses, see {@link lockAssetModelsForReservation}), over the same set
 * {@link assertOutstandingModelRequestsFit} goes on to lock downstream.
 * Re-locking a row the transaction already holds costs nothing.
 *
 * @param tx - Transaction client, already holding the booking row.
 * @param args.bookingId - Booking whose outstanding reservations to lock.
 * @param args.organizationId - Workspace the booking must belong to.
 * @param args.alsoLockAssetModelIds - Other models the transaction measures
 *   later, locked in the same sorted pass, as
 *   {@link assertOutstandingModelRequestsFit} takes them. Read off assets
 *   before their lock, so one may have been deleted since: it is skipped,
 *   not refused (see {@link lockExistingAssetModelsForReservation}).
 * @returns Every model locked, for the caller to check the models it reads
 *   under its asset lock against
 */
export async function lockModelsForOutstandingRequests(
  tx: ModelReservationGuardClient,
  {
    bookingId,
    organizationId,
    alsoLockAssetModelIds = [],
  }: {
    bookingId: string;
    organizationId: string;
    alsoLockAssetModelIds?: string[];
  }
): Promise<Set<string>> {
  // Workspace-scoped as well as booking-scoped: `bookingId` reaches this from
  // request input, same rule as the guard's own read.
  // The select matches `ModelReservationGuardClient`, which pins this read's
  // shape for every caller's transaction client. Only `assetModelId` is used
  // here; the quantities come along with the shape.
  const requests = await tx.bookingModelRequest.findMany({
    where: { bookingId, booking: { organizationId }, fulfilledAt: null },
    select: { assetModelId: true, quantity: true, fulfilledQuantity: true },
  });

  return lockExistingAssetModelsForReservation(
    tx,
    [
      ...requests.map((request) => request.assetModelId),
      ...alsoLockAssetModelIds,
    ],
    organizationId
  );
}

/**
 * The models the given assets belong to, for a transaction that has to lock
 * them before it locks the asset rows. Read without the asset rows' lock, so
 * an asset can move to another model in between: return the models locked as
 * the `lockModels` cover of `lockAndAssertBookingStartIsInService`, which
 * reruns the transaction rather than let a later guard lock that model after
 * the asset.
 *
 * @param client - The transaction client
 * @param args.assetIds - The assets; an empty list reads nothing
 * @param args.organizationId - The caller's workspace
 * @returns Unique model ids, in no particular order
 */
export async function findAssetModelIdsOfAssets(
  client: Pick<ExtendedPrismaClient, "assetModel">,
  { assetIds, organizationId }: { assetIds: string[]; organizationId: string }
): Promise<string[]> {
  if (assetIds.length === 0) return [];
  const models = await client.assetModel.findMany({
    where: {
      organizationId,
      assets: { some: { id: { in: [...new Set(assetIds)] }, organizationId } },
    },
    select: { id: true },
  });
  return models.map((model) => model.id);
}

/* -------------------------------------------------------------------------- */
/*                     assertOutstandingModelRequestsFit                      */
/* -------------------------------------------------------------------------- */

/** One model whose outstanding units do not fit, with the numbers to say so. */
type OutstandingModelShortfall = ModelPoolFit & { assetModelId: string };

/**
 * Refuses a booking's claim on a window when the units it still owes by model
 * do not fit their pools over it.
 *
 * A DRAFT's reservations claim nothing: `ACTIVE_BOOKING_STATUSES` covers
 * RESERVED, ONGOING and OVERDUE, so no other booking's availability is reduced
 * by a draft's promises, and two drafts may each promise the whole pool. The
 * transition out of DRAFT is where those promises start to compete, and it is
 * the only point at which they can be measured against each other, so every
 * outstanding request on the booking is checked here.
 *
 * Call it over time the booking has not been measured over: a DRAFT exit's
 * whole window, or the span an active booking newly claims when its window
 * grows (an early check-out that moves the start to now). An active booking's
 * reservations are already on the pool for the window it holds and were
 * measured when it got there; measuring that window again at check-out would
 * refuse an operator holding the physical units, over a pool that shrank for
 * reasons the booking did not cause.
 *
 * **No model may be skipped.** The by-name guard in
 * {@link assertModelUnitsNotReservedElsewhere} measures only models another
 * booking is owed unnamed units of, because one physical unit cannot sit on two
 * overlapping bookings and named units therefore cannot collide. Unnamed units
 * have no such protection: they compete with custody and with units other
 * bookings hold BY NAME, neither of which involves a foreign reservation. A
 * model whose whole pool is booked by name elsewhere is exactly the case that
 * skip would wave through.
 *
 * @param args.action - Completes "Cannot …" in the refusal, e.g.
 *   "reserve booking".
 * @param args.alsoLockAssetModelIds - Models this transaction measures AFTER
 *   this guard, so one sorted pass covers every `AssetModel` row it locks. Two
 *   passes in one transaction can each hold what the other waits for: a
 *   transaction holding the higher id from the first pass and wanting the lower
 *   in the second deadlocks against one that split the same pair the other way.
 *   Locking a row already held by the transaction is a no-op, so the later
 *   pass adds nothing.
 * @param args.from - The window the booking is taking into RESERVED or ONGOING.
 *   Absent dates mean nothing to overlap, so there is nothing to measure.
 * @param args.to - The other end of that window.
 * @param args.tx - The transaction that flips the status. Required, for the
 *   reason {@link measureModelPoolFits} gives.
 * @throws {ShelfError} 400 (`shouldBeCaptured: false`) naming every model whose
 *   outstanding units do not fit, and by how much, in one message.
 * @throws {ShelfError} 404 when a model is not in the caller's workspace.
 */
export async function assertOutstandingModelRequestsFit({
  bookingId,
  organizationId,
  from,
  to,
  action,
  alsoLockAssetModelIds = [],
  tx,
  hints,
  userId,
  revealOtherBookings = false,
}: {
  bookingId: string;
  organizationId: string;
  from: Date | null | undefined;
  to: Date | null | undefined;
  action: string;
  alsoLockAssetModelIds?: string[];
  tx: ModelReservationGuardClient;
  /** Acting user's locale and time zone, for the day a refusal names. */
  hints?: ClientHint;
  /**
   * The acting user. When given, a refusal names its day in that user's own
   * date preferences, read only once the guard knows it will refuse. Without
   * it the day follows `hints`, else UTC.
   */
  userId?: string;
  /**
   * Whether the acting user may see other members' bookings (callers pass
   * `access.bookings.seeAll`). Only then does a refusal name the other
   * bookings holding the model; otherwise it calls them "other bookings".
   * Defaults to `false`.
   */
  revealOtherBookings?: boolean;
}): Promise<void> {
  if (!from || !to) return;

  // Scoped to the workspace as well as the booking: `bookingId` reaches this
  // from request input, and a booking in another workspace has no reservations
  // to offer this one. Same rule as the batch writer's own read.
  const requests = await tx.bookingModelRequest.findMany({
    where: { bookingId, booking: { organizationId }, fulfilledAt: null },
    select: { assetModelId: true, quantity: true, fulfilledQuantity: true },
  });

  const outstandingByModel = new Map<string, number>();
  for (const request of requests) {
    const outstanding = Math.max(
      0,
      request.quantity - request.fulfilledQuantity
    );
    if (outstanding === 0) continue;
    outstandingByModel.set(
      request.assetModelId,
      (outstandingByModel.get(request.assetModelId) ?? 0) + outstanding
    );
  }
  // Nothing outstanding means no pass at all, which leaves the by-name guard's
  // own pass the only one in the transaction. Either way there is one order.
  if (outstandingByModel.size === 0) return;

  const orderedModelIds = [...outstandingByModel.keys()].sort();

  // One statement locks the union, in the plain code-unit order every other
  // writer of these rows uses, before any pool is measured.
  await lockAssetModelsForReservation(
    tx,
    [...orderedModelIds, ...alsoLockAssetModelIds],
    organizationId
  );

  // One batched measurement for every model, under the locks above.
  const fits = await measureModelPoolFits({
    bookingId,
    organizationId,
    from,
    to,
    outstandingByModel,
    tx,
  });

  const shortfalls: OutstandingModelShortfall[] = [];
  for (const assetModelId of orderedModelIds) {
    // Every model in `outstandingByModel` was measured above.
    const fit = fits.get(assetModelId)!;
    if (!fit.fits) shortfalls.push({ assetModelId, ...fit });
  }
  if (shortfalls.length === 0) return;

  const models = await tx.assetModel.findMany({
    where: {
      id: { in: shortfalls.map((shortfall) => shortfall.assetModelId) },
      organizationId,
    },
    select: { id: true, name: true },
  });
  const nameById = new Map(models.map((model) => [model.id, model.name]));
  const formatDay = await poolDayFormatter({ userId, hints, tx });

  const lines = shortfalls.map((shortfall) => {
    const { availability } = shortfall;
    const heldNote =
      shortfall.namedNotInCustody > 0
        ? ` This booking also holds ${units(
            shortfall.namedNotInCustody
          )} of it by name.`
        : "";
    // Everything the pool already owes someone else at the instant it runs
    // out, so whoever has to act on it can see where the units are.
    const day = availability.peak.at ? formatDay(availability.peak.at) : null;
    return `"${
      nameById.get(shortfall.assetModelId) ?? shortfall.assetModelId
    }": ${units(
      shortfall.outstanding
    )} still to assign, but${describePoolAtPeak(
      availability,
      day,
      revealOtherBookings
    )}.${heldNote}`;
  });

  throw new ShelfError({
    cause: null,
    label,
    status: 400,
    shouldBeCaptured: false,
    title: "Booking conflict",
    message: `Cannot ${action}. Some model reservations no longer fit:\n${lines.join(
      "\n"
    )}\nReduce them, or change the dates.`,
    additionalData: {
      bookingId,
      shortfalls: shortfalls.map(({ availability, ...fit }) => ({
        ...fit,
        availability: availabilityForErrorData(availability),
      })),
    },
  });
}

/* -------------------------------------------------------------------------- */
/*                          getBookingModelTabData                            */
/* -------------------------------------------------------------------------- */

/** Default page size of the Models tab's model list. */
const MODEL_PICKER_LIMIT = 50;

/**
 * Shape of the booking record `getBookingModelTabData` needs. Callers pass
 * their already-fetched `booking` through untouched — this is a projection,
 * not a re-fetch. Deliberately excludes `bookingAssets`: the manage-assets
 * route pre-filters those to standalone (non-kit) rows for its own picker,
 * and coupling this shared helper to that filter would silently break the
 * manage-kits route, which has no such pre-filter.
 */
type BookingForModelTab = {
  id: string;
  from: Date | null;
  to: Date | null;
  modelRequests: Array<{
    assetModelId: string;
    quantity: number;
    fulfilledQuantity: number;
    fulfilledAt: Date | null;
    assetModel: { name: string };
  }>;
};

/** Per-model row shown in the Models tab's picker + summary list. */
type BookingModelTabAssetModel = {
  id: string;
  name: string;
  /** Public URL of the model's cover image, or null when it has none. */
  image: string | null;
  /** Public URL of the list-size thumbnail generated alongside `image`. */
  thumbnailImage: string | null;
  /** Category new assets of this model start in, when the model sets one. */
  defaultCategory: { id: string; name: string; color: string } | null;
  /**
   * Units of this model the booking holds by name (standalone or kit-driven)
   * that no custodian holds. `upsertBookingModelRequest` charges them against
   * the pool alongside the reservation, so the client needs them to show the
   * same ceiling the server enforces.
   */
  namedNotInCustody: number;
  total: number;
  available: number;
  reservedConcrete: number;
  reservedViaRequest: number;
  inCustody: number;
  /**
   * The part of `available` still out on a booking whose end has passed,
   * already reduced to what the viewer may see.
   */
  notReturned: AssetModelUnitsNotReturned;
};

/** Payload the "Book-by-Model / Models tab" UI needs from the loader. */
export type BookingModelTabData = {
  /** Whether the org has any `AssetModel` at all — hides the tab when false. */
  showModelsTab: boolean;
  /** Per-model availability for the current booking's window. */
  assetModels: BookingModelTabAssetModel[];
  /** Full-org model count, regardless of search or page. */
  totalAssetModels: number;
  /**
   * How many models the list can show: those matching the `search` and, when
   * `showModelsWithoutAssets` is off, the asset filter. Equals
   * `totalAssetModels` only with neither. This is the pagination denominator:
   * a client paging the list needs the count of LISTABLE rows, not the
   * full-org count, to know when it has reached the end.
   */
  matchedAssetModels: number;
  /**
   * 1-based page `assetModels` was read from. Named apart from `page` because
   * the loaders spread this payload beside their own asset/kit list paging.
   */
  modelsPage: number;
  /** Page size `assetModels` was read with; pairs with `matchedAssetModels`. */
  modelsPerPage: number;
  /** This booking's existing model-level requests, outstanding + fulfilled. */
  modelRequests: Array<{
    assetModelId: string;
    assetModelName: string;
    quantity: number;
    fulfilledQuantity: number;
    fulfilledAt: string | null;
  }>;
};

/**
 * Build the "Book-by-Model / Models tab" payload for a booking's
 * manage-assets / manage-kits loaders.
 *
 * Always counts the org's `AssetModel`s so the UI knows whether to render
 * the Models tab at all (hidden when the org has none). When there is at
 * least one model, also fetches one page of models (sorted by name, with
 * image and default category) plus each one's availability in the booking's
 * window, and projects
 * the booking's existing model-level requests for the tab's "active /
 * fulfilled" split.
 *
 * Does not mutate. Org-scoped: both the count and the model list are
 * filtered to `organizationId`, and `organizationId` is forwarded into
 * {@link getAssetModelAvailability}.
 *
 * @param organizationId - The caller's active organization. Required —
 * scopes both the model count and list, preventing cross-org leakage.
 * @param booking - The booking these models are being reserved against.
 * Only `id`, `from`, `to`, and `modelRequests` are read.
 * @param search - Optional case-insensitive name filter. A page holds at most
 * `perPage` models, so search and `page` are how a caller reaches the rest.
 * `totalAssetModels` stays the full-org count so "showing N of M" is honest.
 * @returns The Models tab payload; see {@link BookingModelTabData}.
 */
export async function getBookingModelTabData({
  organizationId,
  booking,
  viewer,
  search,
  page,
  perPage,
  showModelsWithoutAssets = true,
  clampPageToResults = false,
  pinReservedModels = false,
}: {
  organizationId: string;
  booking: BookingForModelTab;
  /**
   * Who reads the payload. Decides whether the bookings still holding late
   * units are named (see {@link unitsNotReturnedForViewer}). Required, so no
   * caller names other members' bookings by leaving it out.
   */
  viewer: { seesAllBookings: boolean };
  search?: string;
  /** 1-based page of the model list. Defaults to the first page. */
  page?: number;
  /** Page size, capped at 100. Defaults to `MODEL_PICKER_LIMIT`. */
  perPage?: number;
  /**
   * List models that have no bookable asset. Defaults to true. When false, the
   * list and `matchedAssetModels` keep only models with at least one active
   * INDIVIDUAL asset (the units `total` counts), plus any model this booking
   * already reserves, so a reservation never drops out of view.
   */
  showModelsWithoutAssets?: boolean;
  /**
   * Clamp a page past the end of the list to the last page. The web tab sets
   * it, so a stale URL lands on rows instead of an empty page with no way
   * back. Paginating clients that stop on an empty page (the mobile picker)
   * leave it off, because clamping would hand them the last page again.
   */
  clampPageToResults?: boolean;
  /**
   * List the models this booking reserves first, so a reservation is never
   * stranded on a later page. The web tab sets it. Off by default: the order
   * then depends on the booking's reservations, which can change between two
   * page fetches, and a client that appends pages (the mobile picker) would
   * repeat or skip a model.
   */
  pinReservedModels?: boolean;
}): Promise<BookingModelTabData> {
  try {
    // Case-insensitive name filter (trimmed; blank = no filter). It narrows
    // the listed page and `matchedAssetModels`; `totalAssetModels` and
    // `showModelsTab` stay full-org counts.
    // Escape the LIKE metacharacters (`%` `_` and the escape char `\`) so a
    // literal search like "model_1" matches literally instead of treating `_`
    // as a single-char wildcard (Prisma `contains` compiles to ILIKE).
    const trimmedSearch = search?.trim();
    const searchWhere = trimmedSearch
      ? {
          name: {
            contains: trimmedSearch.replace(/[\\%_]/g, "\\$&"),
            mode: "insensitive" as const,
          },
        }
      : {};

    // Models with something to book, plus those this booking already
    // reserves. The same pool unit `total` counts in
    // `getAssetModelAvailabilities`, so a listed model never shows "No assets".
    const withAssetsWhere: Prisma.AssetModelWhereInput = showModelsWithoutAssets
      ? {}
      : {
          OR: [
            {
              assets: { some: MODEL_POOL_UNIT },
            },
            {
              id: { in: booking.modelRequests.map((r) => r.assetModelId) },
            },
          ],
        };
    const listWhere: Prisma.AssetModelWhereInput = {
      organizationId,
      ...searchWhere,
      ...withAssetsWhere,
    };

    let assetModels: BookingModelTabAssetModel[] = [];

    /**
     * The full-org count (whether the tab shows at all) and the count of
     * models the list can show, read together. With no search and no filter
     * the two are the same query, so the second is not issued.
     */
    const needsListCount = Boolean(trimmedSearch) || !showModelsWithoutAssets;
    const [assetModelsCount, listCount] = await Promise.all([
      db.assetModel.count({ where: { organizationId } }),
      needsListCount
        ? db.assetModel.count({ where: listWhere })
        : Promise.resolve(null),
    ]);
    const showModelsTab = assetModelsCount > 0;
    const matchedAssetModels = listCount ?? assetModelsCount;

    // perPage is capped at 100 and defaults to MODEL_PICKER_LIMIT; page is
    // 1-based. With `clampPageToResults`, a page past the end reads the last.
    const effectivePerPage =
      perPage && perPage > 0 ? Math.min(perPage, 100) : MODEL_PICKER_LIMIT;
    const requestedPage = page && page > 1 ? page : 1;
    const lastPage = Math.max(
      1,
      Math.ceil(matchedAssetModels / effectivePerPage)
    );
    const effectivePage = clampPageToResults
      ? Math.min(requestedPage, lastPage)
      : requestedPage;

    if (showModelsTab) {
      const select = {
        id: true,
        name: true,
        image: true,
        thumbnailImage: true,
        defaultCategory: { select: { id: true, name: true, color: true } },
      } satisfies Prisma.AssetModelSelect;
      /**
       * `AssetModel.name` is NOT unique, so name alone is not a stable sort:
       * tied rows can repeat on one page and vanish from the next, leaving
       * models unreachable. `id` breaks the tie deterministically.
       */
      const orderBy: Prisma.AssetModelOrderByWithRelationInput[] = [
        { name: "asc" },
        { id: "asc" },
      ];

      /**
       * With `pinReservedModels`, the models this booking reserves lead the
       * list. It reads as one sequence: reserved models matching the filters
       * (by name), then the rest (by name), and a page is a window onto that
       * sequence. A booking reserves few models, so the reserved half is read
       * whole and sliced here. Without it the reserved half is empty and the
       * list is purely by name.
       */
      const reservedIds = pinReservedModels
        ? [...new Set(booking.modelRequests.map((r) => r.assetModelId))]
        : [];
      const windowStart = (effectivePage - 1) * effectivePerPage;
      const reserved =
        reservedIds.length > 0
          ? await db.assetModel.findMany({
              where: { AND: [listWhere, { id: { in: reservedIds } }] },
              select,
              orderBy,
            })
          : [];
      const pinned = reserved.slice(
        windowStart,
        windowStart + effectivePerPage
      );
      const room = effectivePerPage - pinned.length;
      const rest =
        room > 0
          ? await db.assetModel.findMany({
              where:
                reservedIds.length > 0
                  ? { AND: [listWhere, { id: { notIn: reservedIds } }] }
                  : listWhere,
              select,
              orderBy,
              skip: Math.max(0, windowStart - reserved.length),
              take: room,
            })
          : [];
      const rawModels = [...pinned, ...rest];
      const pageIds = rawModels.map((m) => m.id);

      // One batched pool read and one named-units read for the whole page.
      const [availabilities, heldByModel] = await Promise.all([
        getAssetModelAvailabilities({
          assetModelIds: pageIds,
          organizationId,
          bookingId: booking.id,
          from: booking.from,
          to: booking.to,
        }),
        pageIds.length > 0
          ? readOwnNamedUnits({
              bookingId: booking.id,
              assetModelIds: pageIds,
              organizationId,
              tx: db,
            })
          : Promise.resolve(new Map<string, OwnNamedUnits>()),
      ]);

      assetModels = rawModels.map((m) => {
        // The batch returns an entry for every id it is asked about.
        const availability = availabilities.get(m.id)!;
        const held = heldByModel.get(m.id);
        return {
          id: m.id,
          name: m.name,
          image: m.image,
          thumbnailImage: m.thumbnailImage,
          defaultCategory: m.defaultCategory,
          namedNotInCustody: (held?.unitIds.size ?? 0) - (held?.inCustody ?? 0),
          total: availability.total,
          available: availability.available,
          reservedConcrete: availability.reservedConcrete,
          reservedViaRequest: availability.reservedViaRequest,
          inCustody: availability.inCustody,
          notReturned: unitsNotReturnedForViewer(
            availability.notReturned,
            viewer
          ),
        };
      });
    }

    // Ship all requests (outstanding + fulfilled). The Models tab shows an
    // outstanding one with its edit controls and a fulfilled one read-only:
    // the record that this booking started as "3 x Dell" on an ONGOING one.
    const modelRequests = booking.modelRequests.map((req) => ({
      assetModelId: req.assetModelId,
      assetModelName: req.assetModel.name,
      quantity: req.quantity,
      fulfilledQuantity: req.fulfilledQuantity,
      fulfilledAt:
        req.fulfilledAt instanceof Date
          ? req.fulfilledAt.toISOString()
          : req.fulfilledAt,
    }));

    return {
      showModelsTab,
      assetModels,
      totalAssetModels: assetModelsCount,
      matchedAssetModels,
      modelsPage: effectivePage,
      modelsPerPage: effectivePerPage,
      modelRequests,
    };
  } catch (cause) {
    // Don't re-wrap a ShelfError already thrown by the availability read:
    // that would bury its original status/message under a generic one.
    if (cause instanceof ShelfError) throw cause;
    throw new ShelfError({
      cause,
      label,
      message: "Failed to build the Models tab payload for this booking.",
      additionalData: { organizationId, bookingId: booking.id },
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                         upsertBookingModelRequest                          */
/* -------------------------------------------------------------------------- */

type UpsertBookingModelRequestArgs = {
  bookingId: string;
  assetModelId: string;
  /** New target quantity. Must be ≥ 1. Use `removeBookingModelRequest` to delete. */
  quantity: number;
  organizationId: string;
  userId: string;
  /**
   * The acting user's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: Pick<RoleAccess, "bookings">;
};

/**
 * Validates and writes one model reservation inside a caller's transaction.
 *
 * Separate from {@link upsertBookingModelRequest} so a caller that already owns
 * a transaction — creating a booking, or reserving several models at once —
 * commits the reservation together with its own writes, all or nothing.
 *
 * **The caller's `tx` is what makes concurrent reservations serialise.**
 * {@link getAssetModelAvailability} measures the free pool through the client
 * it is handed, and the model lock only holds writers back for the transaction
 * that goes on to write. Handed the global client instead, two concurrent
 * reservations measure the same free pool and both commit.
 *
 * Emits the structured `ActivityEvent`s here, inside the transaction, so a
 * rollback cannot leave an event describing a reservation that never
 * committed. The human-readable booking note belongs to the caller, outside
 * the transaction, because it is best-effort and must not be able to roll the
 * reservation back.
 *
 * @param tx - The caller's interactive transaction client.
 * @param args.quantity - The NEW TARGET quantity, not a delta, and never a
 *   value the caller has not already checked is an integer ≥ 1.
 * @param args.actor - The actor in both the forms this write needs:
 *   `.snapshot` for the activity events below, `.link` for the caller's note.
 *   Loaded outside the transaction so its window covers only the rows that
 *   matter.
 * @returns The written request plus the context the caller's note needs.
 * @throws {ShelfError} 404 when the booking or the model is not in the
 *   workspace; 400 when the booking no longer accepts reservation changes,
 *   when the new quantity is below what is already assigned to it, or when the
 *   pool cannot cover it.
 */
export async function writeBookingModelRequestInTx(
  tx: Omit<ExtendedPrismaClient, ITXClientDenyList>,
  {
    bookingId,
    assetModelId,
    quantity,
    organizationId,
    userId,
    actor,
  }: {
    bookingId: string;
    assetModelId: string;
    /** New target quantity. Must be ≥ 1. */
    quantity: number;
    organizationId: string;
    userId: string;
    actor: Awaited<ReturnType<typeof loadActorBestEffort>>;
  }
) {
  const booking = await tx.booking.findUnique({
    where: { id: bookingId, organizationId },
    select: {
      id: true,
      name: true,
      status: true,
      from: true,
      to: true,
    },
  });
  if (!booking) {
    throw new ShelfError({
      cause: null,
      label,
      status: 404,
      message: "Booking not found in current workspace.",
      shouldBeCaptured: false,
    });
  }
  if (!canEditModelReservations(booking.status)) {
    throw new ShelfError({
      cause: null,
      label,
      status: 400,
      message:
        "This booking is finished, cancelled or archived. Its reservations are a record of what was promised and can no longer be changed.",
      shouldBeCaptured: false,
    });
  }

  const assetModel = await tx.assetModel.findUnique({
    where: { id: assetModelId, organizationId },
    select: { id: true, name: true },
  });
  if (!assetModel) {
    throw new ShelfError({
      cause: null,
      label,
      status: 404,
      message: "Asset model not found in current workspace.",
      shouldBeCaptured: false,
    });
  }

  // Both locks before the read, because every decision below is made in
  // application code against the row this read returns: the floor, whether
  // this write is a reduction, and the completion stamp. Taken without the
  // row lock that is a pre-write snapshot, and an assignment committing
  // between the read and the upsert lands `fulfilledQuantity` above
  // `quantity` — an invariant nothing in the database enforces.
  //
  // Pool first, then the row: assignment takes them in that order, and
  // the reverse is a deadlock rather than a wrong answer.
  await lockAssetModelForReservation(tx, assetModelId, organizationId);
  await lockModelRequestRow(tx, bookingId, assetModelId);

  const existing = await tx.bookingModelRequest.findUnique({
    where: {
      bookingId_assetModelId: { bookingId, assetModelId },
    },
    // `fulfilledAt` is selected purely for the audit trail: it is the
    // second field this upsert can change, and the payload-shapes rule
    // wants its own event rather than one umbrella row.
    select: {
      quantity: true,
      fulfilledQuantity: true,
      fulfilledAt: true,
    },
  });
  const previousQuantity = existing?.quantity ?? null;
  const existingFulfilled = existing?.fulfilledQuantity ?? 0;
  const previousFulfilledAt = existing?.fulfilledAt ?? null;

  if (quantity < existingFulfilled) {
    throw new ShelfError({
      cause: null,
      label,
      status: 400,
      message: `Cannot reduce this reservation below ${existingFulfilled} — that many units are already assigned to this booking. Set it to ${existingFulfilled} to release the rest, or remove those assets from the booking first.`,
      shouldBeCaptured: false,
    });
  }

  /**
   * A reduction takes nothing from the pool, so nothing about the pool can
   * refuse it — and measuring anyway would, in the one case that matters
   * most. A booking holding more units than the pool now contains (an
   * asset retired or moved into custody mid-booking) fails the comparison
   * below at EVERY quantity, which would leave the operator unable to give
   * back the units they are trying to give back.
   *
   * Sound only because `previousQuantity` is read under the row lock
   * above. Off an unlocked read it is a guess, and a concurrent write can
   * make a genuine INCREASE look like a reduction — which would skip the
   * pool measurement on the one path that actually needs it.
   */
  const isReduction = previousQuantity != null && quantity <= previousQuantity;

  if (!isReduction) {
    /**
     * What this booking would take from the pool once the upsert lands, as
     * {@link measureModelPoolFit} defines it: the units it holds by name plus
     * the units of this request that stay unassigned, both charged against a
     * pool measured with this booking excluded.
     *
     * Both halves matter here. Without the named ones a booking holding two of
     * three units could still reserve three more by model, which is the
     * over-commit this module's by-name guard refuses from the other
     * direction. The two guards share this measurement so they cannot disagree.
     */
    const { availability, namedNotInCustody, fits } = await measureModelPoolFit(
      {
        bookingId,
        assetModelId,
        organizationId,
        from: booking.from,
        to: booking.to,
        // Already-fulfilled units are named units, counted in the other half,
        // so the outstanding half nets them out.
        outstanding: quantity - existingFulfilled,
        tx,
      }
    );

    if (!fits) {
      // The same ceiling the Models tab shows, so the two cannot disagree.
      const headroom = Math.max(
        0,
        getReservationCeiling(
          { available: availability.available, namedNotInCustody },
          existingFulfilled
        )
      );
      const heldNote =
        namedNotInCustody > 0
          ? ` This booking already holds ${namedNotInCustody} ${
              namedNotInCustody === 1 ? "unit" : "units"
            } of it by name.`
          : "";
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        // Titled, because the generic fallback ("Oops! Something went wrong")
        // reads as a fault in Shelf next to a message that is really a fact
        // about the pool the user is asking from.
        title: "Not enough units",
        message: `Cannot reserve ${quantity} × ${assetModel.name}. Only ${headroom} can be reserved in this window.${heldNote}`,
        shouldBeCaptured: false,
      });
    }
  }

  // `fulfilledAt` transitions:
  //   - create: always null (nothing fulfilled yet)
  //   - update with newQuantity === fulfilledQuantity: mark complete
  //   - update with newQuantity > fulfilledQuantity: re-open (null)
  //   - update with newQuantity < fulfilledQuantity: rejected above
  const isComplete = quantity === existingFulfilled && quantity > 0;
  // Keep the ORIGINAL stamp when the request was already complete. Saving
  // an unchanged quantity is not a new fulfilment, and stamping `now()`
  // again silently rewrites when the reservation actually completed — the
  // one timestamp the audit trail has for it.
  const fulfilledAt = isComplete ? previousFulfilledAt ?? new Date() : null;

  const request = await tx.bookingModelRequest.upsert({
    where: {
      bookingId_assetModelId: { bookingId, assetModelId },
    },
    create: {
      bookingId,
      assetModelId,
      quantity,
    },
    update: {
      quantity,
      fulfilledAt,
    },
  });

  /**
   * Activity events — inside the tx, so a later failure can't leave an
   * event describing a reservation that never committed.
   *
   * One event per field that actually changed (see the
   * record-event-payload-shapes rule), never one umbrella "request
   * updated" row: `quantity` and `fulfilledAt` move independently and
   * reports need to count them independently.
   *
   * `assetModelId` goes in `meta` because `ActivityEvent` has no
   * assetModelId cross-ref column; `assetModelName` rides along as a
   * point-in-time snapshot so a later model rename doesn't rewrite
   * history (same reasoning as `actorSnapshot`).
   */
  const modelMeta = {
    assetModelId: assetModel.id,
    assetModelName: assetModel.name,
  };
  const eventBase = {
    organizationId,
    actorUserId: userId,
    actorSnapshot: actor?.snapshot ?? null,
    entityType: "BOOKING" as const,
    entityId: bookingId,
    bookingId,
  };

  // `previousQuantity` comes from the pre-upsert read, so a concurrent
  // create can make it stale: the second transaction serializes on the
  // unique constraint, sees `existing === null`, but its upsert runs the
  // UPDATE branch. The returned row settles which branch actually ran —
  // Prisma stamps createdAt === updatedAt only on the create path.
  const wasCreated =
    request.createdAt.getTime() === request.updatedAt.getTime();
  if (wasCreated) {
    await recordEvent(
      {
        ...eventBase,
        action: "BOOKING_MODEL_REQUESTED",
        meta: { ...modelMeta, quantity },
      },
      tx
    );
  } else if (quantity !== previousQuantity) {
    await recordEvent(
      {
        ...eventBase,
        action: "BOOKING_MODEL_REQUEST_CHANGED",
        field: "quantity",
        fromValue: previousQuantity,
        toValue: quantity,
        meta: modelMeta,
      },
      tx
    );
  }

  /**
   * `fulfilledAt` gets its own event, and only when it genuinely flips
   * set ⇄ unset. Comparing timestamps instead would fire on a no-op
   * re-save of an already-complete request, which rewrites the stored
   * `fulfilledAt` to `now()` without any real state change.
   */
  const wasFulfilled = previousFulfilledAt != null;
  const isFulfilled = fulfilledAt != null;
  if (existing && wasFulfilled !== isFulfilled) {
    await recordEvent(
      {
        ...eventBase,
        action: "BOOKING_MODEL_REQUEST_CHANGED",
        field: "fulfilledAt",
        fromValue: previousFulfilledAt?.toISOString() ?? null,
        toValue: fulfilledAt?.toISOString() ?? null,
        meta: modelMeta,
      },
      tx
    );
  }

  // A model reservation added or raised asks for more than an approval
  // covered.
  // Decided on the quantity read under the row lock: none before, or less.
  if (previousQuantity == null || quantity > previousQuantity) {
    await applyRequestGrowthRule(tx, {
      bookingId,
      organizationId,
      actorUserId: userId,
    });
  }

  return { request, booking, assetModel, previousQuantity, wasCreated };
}

/**
 * Upsert a model-level request row. Validates the new `quantity` against
 * current availability inside a transaction so two concurrent upserts
 * can't both pass the guard and oversubscribe the pool.
 *
 * Writes a system booking note on success, plus a structured
 * `ActivityEvent` per field that actually changed — `BOOKING_MODEL_REQUESTED`
 * on create, `BOOKING_MODEL_REQUEST_CHANGED` for `quantity` and (separately)
 * for `fulfilledAt`. Events go inside the transaction so a rollback can't
 * leave a phantom entry in the audit trail; the note stays outside it,
 * matching the concrete-asset add path in `updateBookingAssets`.
 *
 * Editable for as long as the booking is live — DRAFT, RESERVED, ONGOING or
 * OVERDUE (see `canEditModelReservations`). The floor is `fulfilledQuantity`:
 * units already assigned to the booking cannot be reserved away, so the
 * lowest a reservation can go is "exactly what went out", which closes it.
 */
export async function upsertBookingModelRequest({
  bookingId,
  assetModelId,
  quantity,
  organizationId,
  userId,
  access,
}: UpsertBookingModelRequestArgs) {
  try {
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        message: "Quantity must be a positive integer.",
        shouldBeCaptured: false,
      });
    }

    // Loaded before the transaction opens: the actor read is a plain User
    // lookup with nothing to serialise against the reservation write, and
    // hoisting it keeps the interactive-tx window to the rows that matter.
    // Serves both the in-tx event and the post-tx note.
    const actor = await loadActorBestEffort(userId);

    const result = await db.$transaction(async (tx) => {
      await touchBookingVersion(tx, { bookingId, organizationId });
      // The write rule, decided under the lock just taken.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId,
        organizationId,
        userId,
        access,
      });
      return writeBookingModelRequestInTx(tx, {
        bookingId,
        assetModelId,
        quantity,
        organizationId,
        userId,
        actor,
      });
    });

    // Activity note — best-effort, outside the tx so a markdoc hiccup
    // can't roll back the upsert. Phrasing depends on whether this was
    // a create, an increase, a decrease, or a no-op:
    //   - create   : "reserved **N ×** {Model} for this booking."
    //   - increase : "increased the {Model} reservation from **M** to **N**."
    //   - decrease : "decreased the {Model} reservation from **M** to **N**."
    // where {Model} is the model name inside a `name` tag.
    //   - no-op    : skip the note entirely (nothing actually changed)
    const { assetModel, previousQuantity, wasCreated } = result;
    // Model names are user-supplied, so the name goes inside a `name` tag.
    const modelName = wrapNameForNote(assetModel.name);
    let content: string | null = null;
    // Same race-safe discriminator the write core's events use: the upsert
    // result, not the stale pre-read. In the lost-race case (wasCreated false but
    // previousQuantity null) the quantity comparisons are unknowable, so
    // the note is skipped — the event trail still records the change.
    if (wasCreated) {
      content = `{actor} reserved **${quantity} ×** ${modelName} for this booking.`;
    } else if (previousQuantity != null && quantity > previousQuantity) {
      content = `{actor} increased the ${modelName} reservation from **${previousQuantity}** to **${quantity}**.`;
    } else if (previousQuantity != null && quantity < previousQuantity) {
      content = `{actor} decreased the ${modelName} reservation from **${previousQuantity}** to **${quantity}**.`;
    }

    // `actor.link` is null only when the actor lookup failed, in which case
    // there is no name to attribute the note to — the event already carries
    // `actorUserId`, so nothing about who acted is lost.
    if (content != null && actor.link) {
      try {
        await createSystemBookingNote({
          bookingId,
          organizationId,
          content: content.replace("{actor}", actor.link),
        });
      } catch {
        // note failure is non-fatal — the reservation itself committed
      }
    }

    return result.request;
  } catch (cause) {
    if (cause instanceof ShelfError) throw cause;
    throw new ShelfError({
      cause,
      label,
      message: "Failed to reserve asset-model units on this booking.",
      additionalData: { bookingId, assetModelId, quantity, organizationId },
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                         upsertBookingModelRequests                         */
/* -------------------------------------------------------------------------- */

/** Units to add to one booking's reservation of one asset model. */
type BookingModelRequestAddition = {
  assetModelId: string;
  /** Units to ADD, summed onto whatever the booking already reserves. */
  quantity: number;
};

type UpsertBookingModelRequestsArgs = {
  bookingId: string;
  organizationId: string;
  userId: string;
  /**
   * The acting user's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: Pick<RoleAccess, "bookings">;
  /** One entry per model. Repeated models are summed into a single write. */
  additions: BookingModelRequestAddition[];
};

/**
 * Reserves units of several asset models on one booking, in one transaction.
 *
 * **Additive.** Each `quantity` is added to what the booking already reserves
 * for that model. {@link writeBookingModelRequestInTx} takes an absolute
 * target, so this reads the current quantities and sums: passing an addition
 * straight through would cut an existing reservation instead of growing it,
 * and the write would still succeed, so nothing anywhere would report it.
 *
 * **All or nothing.** One model that does not fit aborts the batch, leaving
 * the booking exactly as it was — a user never lands on a booking holding
 * some of what they asked for with no indication of the rest. Every
 * availability read happens through the same transaction as the writes, which
 * is what stops two concurrent batches measuring the same free pool and both
 * committing.
 *
 * The 4xx a failing model raises reaches the caller unchanged: it names which
 * model was short, or which one is not in this workspace, and that is what the
 * user has to act on.
 *
 * Writes no booking note. {@link upsertBookingModelRequest} narrates a single
 * reservation change; the per-model `ActivityEvent`s the write core emits
 * cover the batch.
 *
 * **Bounded twice.** At most {@link MAX_MODELS_PER_RESERVATION_BATCH} distinct
 * models per call, and the transaction runs on
 * {@link RESERVATION_BATCH_TX_TIMEOUT_MS} rather than Prisma's single-write
 * default. Both are needed: the limit caps what a caller can ask for and how
 * much of the workspace the batch locks, while the timeout is what bounds the
 * duration, because per-model cost scales with each model's fan-out rather
 * than with anything the caller passes.
 *
 * @param args.additions - Units to ADD per model, each a positive integer.
 *   Never a target.
 * @returns `{ requests }` — the written reservation rows, one per distinct
 *   model.
 * @throws {ShelfError} 400 when `additions` is empty, when any quantity is not
 *   a positive integer, or when it names more distinct models than
 *   {@link MAX_MODELS_PER_RESERVATION_BATCH}; whatever the write core raises
 *   for the first model that fails.
 */
export async function upsertBookingModelRequests({
  bookingId,
  organizationId,
  userId,
  access,
  additions,
}: UpsertBookingModelRequestsArgs) {
  if (additions.length === 0) {
    throw new ShelfError({
      cause: null,
      label,
      status: 400,
      message: "Select at least one model to reserve.",
      shouldBeCaptured: false,
    });
  }

  /**
   * Units to add, one entry per model.
   *
   * A model repeated across entries is summed here rather than written twice:
   * every write takes an absolute target computed from the quantity read at
   * the top of the transaction, so a second write for the same model would be
   * computed from the pre-batch quantity and would overwrite the first
   * instead of adding to it.
   *
   * The quantity guard lives here because the write core is documented to
   * take a value the caller has already checked is an integer ≥ 1 — it has no
   * guard of its own, and a fractional or negative target would reach the
   * database.
   */
  const additionsByModel = new Map<string, number>();
  for (const addition of additions) {
    if (!Number.isInteger(addition.quantity) || addition.quantity < 1) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        message: "Quantity must be a positive integer.",
        shouldBeCaptured: false,
      });
    }
    additionsByModel.set(
      addition.assetModelId,
      (additionsByModel.get(addition.assetModelId) ?? 0) + addition.quantity
    );
  }

  // After the fold, so a selection that repeats a model is measured by what it
  // actually costs the transaction rather than by how it was submitted.
  assertReservationBatchWithinLimit([...additionsByModel.keys()]);

  // Loaded before the transaction opens, for the reason
  // `upsertBookingModelRequest` gives: the actor read is a plain User lookup
  // with nothing to serialise against the reservation writes, and hoisting it
  // keeps the interactive-tx window to the rows that matter. One actor serves
  // every write in the batch.
  const actor = await loadActorBestEffort(userId);

  try {
    return await db.$transaction(
      async (tx) => {
        await touchBookingVersion(tx, { bookingId, organizationId });
        // The write rule, decided under the lock just taken.
        await assertCanWriteBookingUnderLock(tx, {
          bookingId,
          organizationId,
          userId,
          access,
        });
        /**
         * Locks first, then the read they protect.
         *
         * The read below is the operand of every absolute target, so it has to
         * be taken under the same locks as the writes. A plain read commits to
         * nothing: Postgres runs READ COMMITTED here (no client sets an
         * isolation level), so it returns a snapshot another transaction is free
         * to supersede before these writes land. Two callers each adding 3 to a
         * booking holding 5 would both read 5, both target 8, and the booking
         * would end at 8 instead of 11. The loss is silent, because the second
         * write sees its target equal to what the first committed, takes the
         * reduction path, skips the pool check and emits no event.
         *
         * Both locks, not just the pool lock: `removeBookingModelRequest` takes
         * only the reservation row lock, so the pool lock alone leaves a
         * concurrent cancellation free to move the operand.
         *
         * Sorted by model id, NOT by the order the caller selected. Each lock is
         * `SELECT … FOR UPDATE` and holds to commit, so two batches covering the
         * same models in opposite orders would each hold what the other waits
         * for, and Postgres would break the cycle by aborting one. Plain
         * code-unit order, matching every other writer of these rows. Taking the
         * locks here rather than inside the write core does not widen the set
         * the batch holds at commit; it only acquires them sooner.
         */
        const orderedModelIds = [...additionsByModel.keys()].sort();
        for (const assetModelId of orderedModelIds) {
          await lockAssetModelForReservation(tx, assetModelId, organizationId);
          await lockModelRequestRow(tx, bookingId, assetModelId);
        }

        // Scoped to the workspace even though every write re-proves it: this
        // read takes a caller-supplied `bookingId`, and an id that belongs to
        // another workspace has no quantities to offer this one.
        const existing = await tx.bookingModelRequest.findMany({
          where: {
            bookingId,
            booking: { organizationId },
            assetModelId: { in: orderedModelIds },
          },
          select: { assetModelId: true, quantity: true },
        });
        const reservedByModel = new Map(
          existing.map((row) => [row.assetModelId, row.quantity])
        );

        const requests: BookingModelRequest[] = [];

        for (const assetModelId of orderedModelIds) {
          const addition = additionsByModel.get(assetModelId)!;
          const { request } = await writeBookingModelRequestInTx(tx, {
            bookingId,
            assetModelId,
            // The absolute target: what this booking already reserves of the
            // model, plus what was asked for.
            quantity: (reservedByModel.get(assetModelId) ?? 0) + addition,
            organizationId,
            userId,
            actor,
          });
          requests.push(request);
        }

        return { requests };
      },
      { timeout: RESERVATION_BATCH_TX_TIMEOUT_MS }
    );
  } catch (cause) {
    if (cause instanceof ShelfError) throw cause;
    throw new ShelfError({
      cause,
      label,
      message:
        "Failed to reserve these asset models on this booking. Nothing was reserved.",
      additionalData: { bookingId, organizationId, additions },
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                      reserveModelsUpToAvailability                         */
/* -------------------------------------------------------------------------- */

/** A model that {@link reserveModelsUpToAvailability} reserved less of than asked. */
export type ReducedModelReservation = {
  assetModelId: string;
  assetModelName: string;
  /** Units asked for. */
  requested: number;
  /** Units actually reserved, `0` when none could be. */
  reserved: number;
  /**
   * The reservation could not be written (the write errored), as opposed to
   * the pool being short. Absent for a real shortfall.
   */
  failed?: true;
};

/**
 * Reserves units of several models on a booking, each capped at what its pool
 * can still give the booking's dates, and reports the models that came out
 * short instead of refusing.
 *
 * For writers that copy a plan rather than take a user's explicit ask, such as
 * duplicating a booking: the copy is still worth having when a few models have
 * fewer units free in the new window, so the shortfall is reported back to the
 * user rather than failing the whole copy.
 *
 * Models are written in batches of {@link MAX_MODELS_PER_RESERVATION_BATCH},
 * one transaction each, sorted by id like every other writer of these rows. A
 * plan can name more models than one transaction may carry. Each batch measures
 * its pools under the model locks and writes through
 * {@link writeBookingModelRequestInTx}, so the cap and the write's own pool
 * check agree. A batch that fails is logged and its models are reported as
 * reserved `0` and `failed`; the batches already written stay.
 *
 * Expects a booking that holds no reservation for these models yet: each
 * quantity is written as the absolute target.
 *
 * @param args.bookingId - The booking to reserve on, in `organizationId`
 * @param args.organizationId - The caller's workspace. Models outside it are
 *   skipped.
 * @param args.userId - The acting user, recorded on the activity events
 * @param args.requested - Units wanted per model; repeated models are summed and
 *   entries below 1 are ignored
 * @returns One entry per model reserved below what was asked, in model-id order
 */
export async function reserveModelsUpToAvailability({
  bookingId,
  organizationId,
  userId,
  access,
  requested,
}: {
  bookingId: string;
  organizationId: string;
  userId: string;
  /**
   * The acting user's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: Pick<RoleAccess, "bookings">;
  requested: BookingModelRequestAddition[];
}): Promise<ReducedModelReservation[]> {
  const wantedByModel = new Map<string, number>();
  for (const { assetModelId, quantity } of requested) {
    if (!Number.isInteger(quantity) || quantity < 1) continue;
    wantedByModel.set(
      assetModelId,
      (wantedByModel.get(assetModelId) ?? 0) + quantity
    );
  }
  if (wantedByModel.size === 0) return [];

  // Names for the report, and the workspace scope: a model that is not in this
  // workspace is left out here rather than failing the batch it lands in.
  const models = await db.assetModel.findMany({
    where: { id: { in: [...wantedByModel.keys()] }, organizationId },
    select: { id: true, name: true },
  });
  const nameById = new Map(models.map((m) => [m.id, m.name]));
  const orderedModelIds = [...nameById.keys()].sort();

  const actor = await loadActorBestEffort(userId);
  const reduced: ReducedModelReservation[] = [];

  for (
    let start = 0;
    start < orderedModelIds.length;
    start += MAX_MODELS_PER_RESERVATION_BATCH
  ) {
    const batchIds = orderedModelIds.slice(
      start,
      start + MAX_MODELS_PER_RESERVATION_BATCH
    );
    const reportFor = (assetModelId: string, reserved: number) => ({
      assetModelId,
      assetModelName: nameById.get(assetModelId)!,
      requested: wantedByModel.get(assetModelId)!,
      reserved,
    });

    try {
      const batchReduced = await db.$transaction(
        async (tx) => {
          await touchBookingVersion(tx, { bookingId, organizationId });
          // The write rule, decided under the lock just taken.
          await assertCanWriteBookingUnderLock(tx, {
            bookingId,
            organizationId,
            userId,
            access,
          });
          const booking = await tx.booking.findUnique({
            where: { id: bookingId, organizationId },
            select: { from: true, to: true },
          });
          if (!booking) {
            throw new ShelfError({
              cause: null,
              label,
              status: 404,
              message: "Booking not found in current workspace.",
              shouldBeCaptured: false,
            });
          }

          // Pool first, then the row, the order every writer takes them in.
          await lockAssetModelsForReservation(tx, batchIds, organizationId);
          for (const assetModelId of batchIds) {
            await lockModelRequestRow(tx, bookingId, assetModelId);
          }

          const fits = await measureModelPoolFits({
            bookingId,
            organizationId,
            from: booking.from,
            to: booking.to,
            outstandingByModel: new Map(
              batchIds.map((id) => [id, wantedByModel.get(id)!])
            ),
            tx,
          });

          const short: ReducedModelReservation[] = [];
          for (const assetModelId of batchIds) {
            const { availability, namedNotInCustody, outstanding } =
              fits.get(assetModelId)!;
            // What the pool can still give this booking once the units it
            // holds by name are counted, the headroom the write core checks.
            const headroom = Math.max(
              0,
              getReservationCeiling(
                { available: availability.available, namedNotInCustody },
                0
              )
            );
            const reserved = Math.min(outstanding, headroom);
            if (reserved > 0) {
              await writeBookingModelRequestInTx(tx, {
                bookingId,
                assetModelId,
                quantity: reserved,
                organizationId,
                userId,
                actor,
              });
            }
            if (reserved < outstanding) {
              short.push(reportFor(assetModelId, reserved));
            }
          }
          return short;
        },
        { timeout: RESERVATION_BATCH_TX_TIMEOUT_MS }
      );
      reduced.push(...batchReduced);
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          label,
          message: "Failed to reserve a batch of models on a booking.",
          additionalData: { bookingId, organizationId, batchIds },
        })
      );
      reduced.push(
        ...batchIds.map((id) => ({
          ...reportFor(id, 0),
          failed: true as const,
        }))
      );
    }
  }

  return reduced;
}

/* -------------------------------------------------------------------------- */
/*                         removeBookingModelRequest                          */
/* -------------------------------------------------------------------------- */

type RemoveBookingModelRequestArgs = {
  bookingId: string;
  assetModelId: string;
  organizationId: string;
  userId: string;
  /**
   * The acting user's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: Pick<RoleAccess, "bookings">;
};

/**
 * Delete a model-level request. Allowed for as long as the booking is live
 * (see `canEditModelReservations`) and nothing has been assigned to it yet.
 * A reservation that already has units on the booking is reduced to
 * `fulfilledQuantity` via {@link upsertBookingModelRequest} instead, so the
 * concrete rows keep the record of how they got there.
 *
 * Emits `BOOKING_MODEL_REQUEST_REMOVED` inside the deleting transaction. The
 * cancelled `quantity` rides in `meta` because the row itself is gone — after
 * the delete this event is the only record that the commitment ever existed.
 */
export async function removeBookingModelRequest({
  bookingId,
  assetModelId,
  organizationId,
  userId,
  access,
}: RemoveBookingModelRequestArgs) {
  try {
    // Hoisted out of the tx for the same reason as in the upsert path, and
    // reused by both the in-tx event and the post-tx note.
    const actor = await loadActorBestEffort(userId);

    /**
     * The cancelled reservation, or `null` on the idempotent no-op path.
     *
     * Returns the `quantity` alongside the name because the note is written
     * after the tx and the row is gone by then. Every note in this file
     * states the count ("reserved **3 × Model**", "decreased … from **5** to
     * **2**"), and the cancellation note does too.
     */
    const cancelled = await db.$transaction(async (tx) => {
      await touchBookingVersion(tx, { bookingId, organizationId });
      // The write rule, decided under the lock just taken.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId,
        organizationId,
        userId,
        access,
      });
      const booking = await tx.booking.findUnique({
        where: { id: bookingId, organizationId },
        select: { id: true, status: true },
      });
      if (!booking) {
        throw new ShelfError({
          cause: null,
          label,
          status: 404,
          message: "Booking not found in current workspace.",
          shouldBeCaptured: false,
        });
      }
      if (!canEditModelReservations(booking.status)) {
        throw new ShelfError({
          cause: null,
          label,
          status: 400,
          message:
            "This booking is finished, cancelled or archived. Its reservations are a record of what was promised and can no longer be cancelled.",
          shouldBeCaptured: false,
        });
      }

      // The "nothing assigned yet" guard below is evaluated in application
      // code, so it is only as good as the read behind it. Locked, an
      // assignment either commits first and this read refuses the
      // cancellation, or waits and then finds no row to claim.
      await lockModelRequestRow(tx, bookingId, assetModelId);

      const existing = await tx.bookingModelRequest.findUnique({
        where: { bookingId_assetModelId: { bookingId, assetModelId } },
        include: { assetModel: { select: { name: true } } },
      });
      if (!existing) {
        // Idempotent: already gone.
        return null;
      }

      // Assigned units mean concrete `BookingAsset` rows are on the booking,
      // and this row is the record of how they got there — deleting it cuts
      // them loose from it.
      //
      // Both ways out that the message below offers really do work:
      // reducing the quantity to `fulfilledQuantity` closes the reservation
      // and releases everything still unassigned, and removing the assets
      // returns their units too — `removeAssets` decrements
      // `fulfilledQuantity` for every removed row carrying this request's
      // `bookingModelRequestId`, reopening the request. Take all of them out
      // and the count reaches zero, which lets this cancellation through.
      if (existing.fulfilledQuantity > 0) {
        const assigned = existing.fulfilledQuantity;
        throw new ShelfError({
          cause: null,
          label,
          status: 400,
          message: `Cannot cancel — ${assigned} ${
            assigned === 1 ? "unit is" : "units are"
          } already assigned to this booking. Set the reserved quantity to ${assigned} to release the rest, or remove those assets from the booking first.`,
          shouldBeCaptured: false,
        });
      }

      // `fulfilledQuantity: 0` restates the guard above as part of the write.
      // The row lock already makes the guard sound, so this can only ever
      // match — which is the point: the invariant travels with the statement
      // rather than depending on a lock a later edit might move or drop.
      const { count } = await tx.bookingModelRequest.deleteMany({
        where: { bookingId, assetModelId, fulfilledQuantity: 0 },
      });

      if (count === 0) {
        throw new ShelfError({
          cause: null,
          label,
          status: 400,
          message:
            "Units were assigned to this reservation while it was being cancelled. Reload the booking and reduce the quantity instead.",
          shouldBeCaptured: false,
        });
      }

      // In the same tx as the delete — a rolled-back cancellation must not
      // leave an event claiming the reservation was cancelled.
      await recordEvent(
        {
          organizationId,
          actorUserId: userId,
          actorSnapshot: actor?.snapshot ?? null,
          action: "BOOKING_MODEL_REQUEST_REMOVED",
          entityType: "BOOKING",
          entityId: bookingId,
          bookingId,
          meta: {
            assetModelId,
            assetModelName: existing.assetModel.name,
            // The commitment being withdrawn. `fulfilledQuantity` is always 0
            // here (the guard above rejects anything else), so the whole
            // reservation is what's lost.
            quantity: existing.quantity,
          },
        },
        tx
      );

      return {
        assetModelName: existing.assetModel.name,
        quantity: existing.quantity,
      };
    });

    if (cancelled && actor.link) {
      try {
        // Mirrors the create path's shape ("reserved **3 ×** {Model} for this
        // booking") so the pair reads symmetrically in the activity feed.
        // Model names are user-supplied, so the name goes inside a `name` tag.
        await createSystemBookingNote({
          bookingId,
          organizationId,
          content: `${actor.link} cancelled the **${
            cancelled.quantity
          } ×** ${wrapNameForNote(
            cancelled.assetModelName
          )} reservation for this booking.`,
        });
      } catch {
        // non-fatal
      }
    }
  } catch (cause) {
    if (cause instanceof ShelfError) throw cause;
    throw new ShelfError({
      cause,
      label,
      message: "Failed to cancel model-level reservation.",
      additionalData: { bookingId, assetModelId, organizationId },
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                       materializeModelRequestForAsset                      */
/* -------------------------------------------------------------------------- */

type MaterializeArgs = {
  bookingId: string;
  /**
   * The scanned asset. Must include `id` + `assetModelId` + `title` so
   * we can match against outstanding requests and write a
   * human-readable activity note.
   */
  asset: Pick<Asset, "id" | "title" | "assetModelId" | "type">;
  organizationId: string;
  /**
   * Actor for the activity note. Optional because not every add-assets path
   * threads one through (`api/assets.add-to-booking` writes its own
   * user-attributed note instead, so passing a user here would duplicate it).
   * Fulfilment itself must not depend on attribution — a reservation must not
   * stay open just because the caller had no `userId`. Without an actor the
   * note is written in the system voice.
   */
  userId?: string;
  /**
   * Interactive Prisma transaction client. Required — this function
   * must run in the same tx as the caller's `BookingAsset.create`
   * (typically `addScannedAssetsToBooking`) so a failure anywhere in
   * the scan flow rolls the request-decrement back.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any;
  /**
   * Shared state for a caller assigning many assets in one transaction. With
   * it, the actor and each model's reservation row are read once for the
   * whole batch, and the note and events are collected for the caller to
   * write in one statement each, instead of costing round trips per asset.
   * Without it, everything is read and written here, as for a single asset.
   */
  batch?: MaterializeBatch;
};

/** A reservation row as the claim needs it: its id and its model's name. */
type ReservationForClaim = { id: string; assetModel: { name: string } };

/**
 * Per-call state {@link fulfilModelRequestsForAssets} threads through
 * {@link materializeModelRequestForAsset}. See `MaterializeArgs.batch`.
 *
 * The cached reservation row only supplies the row's id and its model's name,
 * neither of which a claim changes. Every claim still reads the live
 * `fulfilledQuantity` inside its own conditional `UPDATE`, so caching the row
 * cannot let two units claim one slot.
 */
type MaterializeBatch = {
  /** Loads the acting user at most once for the whole batch. */
  loadActor: () => Promise<NoteActor | null>;
  /** Reservation rows read so far, by model id; `null` means none exists. */
  reservationByModelId: Map<string, ReservationForClaim | null>;
  /** Note contents to write, in claim order. */
  notes: string[];
  /** Activity events to write, in claim order. */
  events: ActivityEventInput[];
};

/**
 * Called from the scan-to-assign flow when a scanned asset matches an
 * outstanding model request. Increments the request's `fulfilledQuantity`
 * by 1 and — when fulfilment catches up to the reserved `quantity` —
 * stamps `fulfilledAt`. The row is **never deleted**: keeping it
 * preserves the audit trail ("this booking originally reserved 3 ×
 * Dell, now shows as fulfilled") and lets the Models tab on ONGOING
 * bookings render a historical readout instead of an empty state.
 *
 * Returns:
 *   - `{ matched: true, requestId, remaining }` — the scan consumed a request
 *     unit. The caller MUST stamp `requestId` onto the `BookingAsset` row it
 *     creates for this asset (`bookingModelRequestId`), or the link between
 *     promise and delivery survives only in the activity note written below.
 *   - `{ matched: false }` — no outstanding request matches this asset's
 *     model (no row exists, or the row is already fully fulfilled);
 *     the caller should fall through to its existing "add as direct
 *     BookingAsset" path.
 *
 * Throws `ShelfError` only on internal errors (tx failure). Missing /
 * fully-fulfilled request is NOT an error — it's a normal case for
 * model-free bookings or scans beyond the reserved count.
 */
export async function materializeModelRequestForAsset({
  bookingId,
  asset,
  organizationId,
  userId,
  tx,
  batch,
}: MaterializeArgs): Promise<
  | { matched: true; requestId: string; remaining: number; modelName: string }
  | { matched: false }
> {
  try {
    if (!asset.assetModelId) {
      // Asset without a model — no model request can possibly match.
      // Caller handles via the direct-booking path.
      return { matched: false };
    }

    /**
     * Only INDIVIDUAL assets are model units.
     *
     * `getAssetModelAvailability` counts the pool as INDIVIDUAL-only, so
     * accepting anything with a matching `assetModelId` here made the two
     * halves disagree about what a unit is: a QUANTITY_TRACKED asset could
     * discharge a reservation whose availability math never counted it,
     * over-stating what the booking actually holds.
     *
     * The UI producers are closed today (the asset form hides the model
     * selector for QT, and `bulkUpdateAssetModel` skips them), but CSV import,
     * direct API writes and an INDIVIDUAL → QT conversion are not. One clause
     * makes both halves agree regardless of how the row got its model.
     */
    if (asset.type !== AssetType.INDIVIDUAL) {
      return { matched: false };
    }

    const cached = batch?.reservationByModelId.get(asset.assetModelId);
    const existing: ReservationForClaim | null =
      cached !== undefined
        ? cached
        : await tx.bookingModelRequest.findUnique({
            where: {
              bookingId_assetModelId: {
                bookingId,
                assetModelId: asset.assetModelId,
              },
            },
            include: { assetModel: { select: { name: true } } },
          });
    batch?.reservationByModelId.set(asset.assetModelId, existing);

    if (!existing) {
      return { matched: false };
    }

    /**
     * Claim one unit ATOMICALLY: capacity check, increment and completion
     * stamp in a single statement.
     *
     * All three have to move together. A relative `{ increment: 1 }` alone
     * fixes the lost update on the column but leaves the guard and the stamp
     * reading a PRE-write snapshot, which is strictly worse than the absolute
     * write it replaced:
     *
     *   T1 reads 0, T2 reads 0. Both compute `justCompleted = (1 === 2)` =
     *   false. Both increment. The row lands on `2/2` with `fulfilledAt` still
     *   NULL — invisible to `getOutstandingModelRequests` (`2 < 2` is false)
     *   yet never stamped complete, and un-removable
     *   (`removeBookingModelRequest` refuses while `fulfilledQuantity > 0`).
     *   No visible row to fix.
     *
     * The stale capacity check had the mirror problem: on a 1-unit request two
     * concurrent fulfilments both read 0, both passed, both incremented, and
     * the row over-filled to `2/1`.
     *
     * `WHERE "fulfilledQuantity" < "quantity"` makes the capacity check part of
     * the write, so the second transaction claims nothing and its asset lands
     * as an ordinary add. The `CASE` computes completion from the POST-write
     * value, so whichever transaction takes the last unit stamps it.
     * `COALESCE` keeps an existing stamp rather than moving it.
     *
     * Column names are literal — `BookingModelRequest` declares no `@map`.
     * @see {@link file://./../../../../../.claude/rules/raw-sql-respects-prisma-map.md}
     */
    const claimed = await tx.$queryRaw<
      Array<{
        fulfilledQuantity: number;
        quantity: number;
        fulfilledAt: Date | null;
      }>
    >`
      UPDATE "BookingModelRequest"
      SET "fulfilledQuantity" = "fulfilledQuantity" + 1,
          "fulfilledAt" = CASE
            WHEN "fulfilledQuantity" + 1 >= "quantity"
              THEN COALESCE("fulfilledAt", NOW())
            ELSE "fulfilledAt"
          END
      WHERE "id" = ${existing.id}
        AND "fulfilledQuantity" < "quantity"
      RETURNING "fulfilledQuantity", "quantity", "fulfilledAt"
    `;

    if (claimed.length === 0) {
      // Either it was already full when we read it, or a concurrent
      // transaction took the last unit between our read and this write. Both
      // mean the same thing to the caller: this asset is "over the count" and
      // lands as an ordinary `BookingAsset`.
      return { matched: false };
    }

    // Everything below reports what the database actually committed, not the
    // pre-write snapshot, so a concurrent claim is reflected in the note and
    // in the events.
    const committed = claimed[0];
    const remaining = Math.max(
      0,
      committed.quantity - committed.fulfilledQuantity
    );

    /**
     * This claim is what completed the request, so its stamp is a genuine
     * null → set transition: the `WHERE "fulfilledQuantity" < "quantity"`
     * guard means the row was still outstanding when we claimed, and the
     * invariant (`fulfilledAt` non-null IFF fully fulfilled) means it carried
     * no stamp to preserve. Read from the row rather than a local `new Date()`
     * so the column and the event reporting it cannot disagree.
     */
    const completedNow =
      committed.fulfilledQuantity >= committed.quantity
        ? committed.fulfilledAt
        : null;

    // Activity note — IN the tx so the note rolls back with the
    // materialization if anything later in the pipeline fails. A batch writes
    // it with the others once its loop ends, still inside the same tx.
    const actor = batch
      ? await batch.loadActor()
      : userId
      ? await loadActor(userId)
      : null;
    const assetLink = wrapLinkForNote(
      `/assets/${asset.id}`,
      stripMarkdocDelimiters(asset.title)
    );
    const modelNameForNote = wrapNameForNote(existing.assetModel.name);
    // Same sentence either way; only the subject changes, so the feed reads
    // consistently whether or not the caller threaded an actor through.
    const content = actor?.link
      ? `${actor.link} assigned ${assetLink} (${modelNameForNote}) to this booking — ${remaining} × ${modelNameForNote} remaining.`
      : `${assetLink} (${modelNameForNote}) was assigned to this booking — ${remaining} × ${modelNameForNote} remaining.`;
    if (batch) {
      batch.notes.push(content);
    } else {
      await tx.bookingNote.create({
        data: {
          type: "UPDATE",
          content,
          booking: { connect: { id: bookingId } },
        },
      });
    }

    /**
     * One `BOOKING_MODEL_REQUEST_FULFILLED` per UNIT, carrying the concrete
     * `assetId` — that is the join from "3 × Dell were promised" back to the
     * specific serial numbers that satisfied the promise. Emitting one event
     * per completed reservation instead would lose it.
     *
     * Same tx as the decrement above, and the actor snapshot is passed
     * explicitly so `recordEvent` doesn't issue its own user lookup on every
     * iteration of the caller's per-scanned-asset loop.
     */
    const modelMeta = {
      assetModelId: asset.assetModelId,
      assetModelName: existing.assetModel.name,
    };
    const eventBase = {
      organizationId,
      actorUserId: userId,
      actorSnapshot: actor?.snapshot ?? null,
      entityType: "BOOKING" as const,
      entityId: bookingId,
      bookingId,
    };

    const events: ActivityEventInput[] = [
      {
        ...eventBase,
        action: "BOOKING_MODEL_REQUEST_FULFILLED",
        assetId: asset.id,
        meta: {
          ...modelMeta,
          quantity: committed.quantity,
          fulfilledQuantity: committed.fulfilledQuantity,
          remaining,
        },
      },
    ];

    // `fulfilledAt` flipping null → set is its own field change, and it gets
    // the same event here as it does when an operator closes a request out by
    // editing the quantity down — the field's history reads the same whichever
    // path caused it.
    if (completedNow) {
      events.push({
        ...eventBase,
        action: "BOOKING_MODEL_REQUEST_CHANGED",
        field: "fulfilledAt",
        fromValue: null,
        toValue: completedNow.toISOString(),
        meta: modelMeta,
      });
    }

    if (batch) {
      batch.events.push(...events);
    } else {
      for (const event of events) {
        await recordEvent(event, tx);
      }
    }

    return {
      matched: true,
      requestId: existing.id,
      remaining,
      modelName: existing.assetModel.name,
    };
  } catch (cause) {
    if (cause instanceof ShelfError) throw cause;
    throw new ShelfError({
      cause,
      label,
      message: "Failed to assign scanned asset to a model-level reservation.",
      additionalData: {
        bookingId,
        assetId: asset.id,
        assetModelId: asset.assetModelId,
      },
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                       fulfilModelRequestsForAssets                         */
/* -------------------------------------------------------------------------- */

/**
 * Discharge a booking's outstanding model reservations using assets that are
 * being added to it, whatever surface they arrived from.
 *
 * ## Why this is shared rather than scanner-local
 *
 * A `BookingModelRequest` means "this booking needs N units of model M, any
 * units". Naming a concrete unit of M and putting it on the booking ANSWERS
 * that — the promise and the delivery describe the same physical thing. If the
 * reservation survives, the booking demands N unnamed units PLUS the named one,
 * which is not what the operator asked for: the booking shows units still to
 * pull that are already on it, and holds pool availability it doesn't need.
 *
 * Routing every add-assets path through here makes fulfilment a property of an
 * asset landing on the booking, not of the device it was added with. Web
 * scanner, "Manage assets", asset-index bulk add, the mobile
 * `api/mobile/bookings.add-scanned-assets` endpoint and the companion app all
 * inherit identical behaviour, and a future surface gets it by construction
 * rather than by remembering to call this.
 *
 * How the asset arrived is likewise not a property of the unit: one inside a
 * kit is the same camera as a loose one, so it answers the same promise. The
 * limit is per PHYSICAL unit, not per row — an asset claims at most once per
 * booking, enforced here against the stamps already on the booking so no
 * caller can opt out of it.
 *
 * Callers MUST persist the returned provenance — see
 * {@link file://./../../../../../packages/database/prisma/schema.prisma}
 * `BookingAsset.bookingModelRequestId`.
 *
 * @param args.bookingId - Booking being fulfilled.
 * @param args.assets - The assets being added, deduplicated by the caller:
 *   one entry is one claim. Pre-fetched by every caller already, so it is
 *   taken as data rather than re-queried here.
 * @param args.organizationId - Caller's org, for the error payload.
 * @param args.userId - Actor, for the per-assignment activity note.
 * @param args.tx - Interactive transaction client. Required: the decrements,
 *   the notes and the caller's `BookingAsset` writes must commit or roll back
 *   as one.
 * @returns `assetId → BookingModelRequest.id` for every asset that discharged
 *   a reservation. Assets with no model, or whose model has no outstanding
 *   request, are absent — that is the normal case, not an error.
 * @throws {ShelfError} Only on internal failure.
 */
export async function fulfilModelRequestsForAssets({
  bookingId,
  assets,
  organizationId,
  userId,
  tx,
}: {
  bookingId: string;
  assets: Array<Pick<Asset, "id" | "title" | "assetModelId" | "type">>;
  organizationId: string;
  /** Optional actor for the notes — see {@link materializeModelRequestForAsset}. */
  userId?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any;
}): Promise<Map<string, string>> {
  const fulfilledRequestIdByAssetId = new Map<string, string>();

  /**
   * Short-circuit the overwhelmingly common case: the booking has no
   * outstanding reservations, so no asset can discharge one.
   *
   * The loop below costs one sequential `findUnique` per model-tagged asset
   * INSIDE the caller's interactive transaction. An assets-index select-all
   * through `api/assets.add-to-booking` can carry hundreds of them, and
   * Prisma's default interactive-transaction timeout is 5s, so without this
   * check a bulk add fails with P2028 and rolls the whole thing back. One
   * indexed count up front is the difference between one round-trip and N.
   */
  if (assets.length === 0) return fulfilledRequestIdByAssetId;

  const outstandingCount = await tx.bookingModelRequest.count({
    where: { bookingId, fulfilledAt: null },
  });
  if (outstandingCount === 0) return fulfilledRequestIdByAssetId;

  /**
   * Assets that already answered a promise on this booking.
   *
   * One physical unit discharges at most one reserved unit per booking,
   * however it got there: loose, inside a kit, or one of each. The stamp on
   * `BookingAsset.bookingModelRequestId` is the record of that, so a stamped
   * row anywhere on the booking means this asset has already claimed and must
   * not claim again — otherwise a 2-unit reservation reads as satisfied with
   * one camera behind it.
   *
   * Keyed on the stamp rather than on "does a row exist", so the rule also
   * holds for a row that arrived before it could carry one: the asset is on
   * the booking, nothing was claimed for it, and claiming now is correct.
   *
   * One indexed read for the whole call, not one per asset — the
   * interactive-transaction budget noted above is why.
   */
  const assetIds = assets.map((asset) => asset.id);
  const alreadyClaimedRows: Array<{ assetId: string }> =
    await tx.bookingAsset.findMany({
      where: {
        bookingId,
        assetId: { in: assetIds },
        bookingModelRequestId: { not: null },
      },
      select: { assetId: true },
    });
  const alreadyClaimedAssetIds = new Set(
    alreadyClaimedRows.map((row) => row.assetId)
  );

  /**
   * One batch for the whole call, so the loop below spends only the claim
   * itself per asset. The actor is read on the first claim (none for a call
   * that matches nothing), each model's reservation row on its first asset,
   * and every note and event is written in one statement after the loop.
   */
  let actorLoad: Promise<NoteActor | null> | undefined;
  const batch: MaterializeBatch = {
    loadActor: () => {
      actorLoad ??= userId ? loadActor(userId) : Promise.resolve(null);
      return actorLoad;
    },
    reservationByModelId: new Map(),
    notes: [],
    events: [],
  };

  for (const asset of assets) {
    if (alreadyClaimedAssetIds.has(asset.id)) continue;
    // Sequential, not `Promise.all`: several assets of the SAME model compete
    // for one request row, and each call reads `fulfilledQuantity` then writes
    // back. Running them concurrently inside one transaction would let two
    // reads see the same value and the second write clobber the first, so
    // three scanned units would decrement a 3-unit reservation by one.
    const result = await materializeModelRequestForAsset({
      bookingId,
      asset,
      organizationId,
      userId,
      tx,
      batch,
    });

    if (result.matched) {
      fulfilledRequestIdByAssetId.set(asset.id, result.requestId);
    }
  }

  if (batch.notes.length > 0) {
    // The booking feed orders notes by `createdAt`, so one shared default
    // stamp would shuffle them. Each later claim gets a later millisecond,
    // which keeps the feed in scan order, and the range ENDS at now: notes the
    // caller writes after this batch (its "added assets" note) take the
    // database default stamp, and must not sort below these.
    const firstStamp = Date.now() - (batch.notes.length - 1);
    await tx.bookingNote.createMany({
      data: batch.notes.map((content, index) => ({
        type: "UPDATE",
        content,
        bookingId,
        createdAt: new Date(firstStamp + index),
      })),
    });
  }
  await recordEvents(batch.events, tx);

  return fulfilledRequestIdByAssetId;
}

/**
 * Lets units ALREADY on a booking answer its outstanding reservations.
 *
 * A `BookingAsset` row carries a stamp only when it was inserted while a
 * matching reservation was outstanding. Rows arrive without one all the time:
 * added before the reservation existed, re-saved through manage-assets, or
 * added when the asset's model did not yet match. Such a unit sits on the
 * booking answering nothing, and scanning it reported only that it was already
 * there.
 *
 * {@link fulfilModelRequestsForAssets} has always been willing to claim these,
 * because its once-per-booking guard keys on the STAMP rather than on whether a
 * row exists. What kept them away from it is that its scanning callers decide
 * "is this asset new to the booking" and use that one answer for two questions:
 * whether to insert a row, and whether to offer the asset for fulfilment. The
 * first answer is right, the second is not. This function is the second
 * question asked on its own.
 *
 * Only STANDALONE rows are eligible. A reservation promises loose units, and a
 * kit-driven row is answered by scanning its kit.
 *
 * Safe to call with assets that are not on the booking, hold a stamp already,
 * or match nothing: each is filtered out, here or by the helper.
 *
 * @param args.bookingId - Booking whose reservations may be answered.
 * @param args.assetIds - Scanned assets to consider. Rows are looked up here
 *   rather than taken as data, because the caller knows the scan, not which of
 *   it is already on the booking and unstamped.
 * @param args.organizationId - Caller's org, for the error payload.
 * @param args.userId - Actor, for the per-assignment activity note.
 * @param tx - Interactive transaction client. Required: the decrements and the
 *   stamps written here must commit or roll back as one.
 * @returns `assetId -> BookingModelRequest.id` for every row that answered a
 *   reservation. Empty is the ordinary outcome, not an error.
 * @throws {ShelfError} Only on internal failure.
 */
export async function claimUnstampedBookingRows(
  {
    bookingId,
    assetIds,
    organizationId,
    userId,
  }: {
    bookingId: string;
    assetIds: string[];
    organizationId: string;
    userId?: string;
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any
): Promise<Map<string, string>> {
  const uniqueAssetIds = [...new Set(assetIds)];
  if (uniqueAssetIds.length === 0) return new Map();

  try {
    /**
     * The eligible rows, locked before anything is discharged. Scoped through
     * the booking's own organization because `assetIds` is request input.
     *
     * The lock is what makes the claim safe to run twice at once. The stamp
     * and the decrement are two statements here, unlike every other caller,
     * which stamps while INSERTing and so collides on
     * `BookingAsset_manual_unique`. Without it two scanners both read the row
     * as unstamped, both discharge a unit, and only one stamp lands: one
     * physical asset answers two reserved units, and the reservation then
     * reads as fulfilled and refuses to be removed.
     *
     * Under READ COMMITTED the loser blocks here, re-evaluates the predicate
     * once the winner commits, sees the stamp and comes back empty, so the
     * early return below leaves the reservation alone. Prisma cannot express
     * `FOR UPDATE`, hence the raw read; `OF ba` keeps the lock off `Booking`,
     * which callers may already hold.
     *
     * `BookingAsset` and `Booking` declare no `@map` on these fields, so the
     * Prisma names ARE the column names.
     * @see {@link file://./../../../../../.claude/rules/raw-sql-respects-prisma-map.md}
     */
    const lockedRows: Array<{ assetId: string }> = await tx.$queryRaw`
      SELECT ba."assetId"
      FROM "BookingAsset" ba
      JOIN "Booking" b ON b."id" = ba."bookingId"
      WHERE ba."bookingId" = ${bookingId}
        AND ba."assetId" = ANY(${uniqueAssetIds}::text[])
        AND ba."assetKitId" IS NULL
        AND ba."bookingModelRequestId" IS NULL
        AND b."organizationId" = ${organizationId}
      FOR UPDATE OF ba
    `;

    const lockedAssetIds = lockedRows.map((locked) => locked.assetId);
    if (lockedAssetIds.length === 0) return new Map();

    /**
     * The asset fields the helper matches on, for the rows just locked. A
     * second read rather than a wider raw select, so the asset shape stays
     * typed and the model match keeps reading from one place.
     */
    const rows: Array<{
      asset: Pick<Asset, "id" | "title" | "assetModelId" | "type">;
    }> = await tx.bookingAsset.findMany({
      where: {
        bookingId,
        assetId: { in: lockedAssetIds },
        assetKitId: null,
        bookingModelRequestId: null,
        booking: { organizationId },
      },
      select: {
        asset: {
          select: { id: true, title: true, assetModelId: true, type: true },
        },
      },
    });

    if (rows.length === 0) return new Map();

    const fulfilledRequestIdByAssetId = await fulfilModelRequestsForAssets({
      bookingId,
      assets: rows.map((row) => row.asset),
      organizationId,
      userId,
      tx,
    });

    /**
     * Persist the provenance onto the rows that already exist. Every other
     * caller stamps while INSERTing, so this is the only path that writes the
     * column on its own. The `where` repeats `bookingModelRequestId: null` so a
     * row claimed concurrently keeps the stamp it was given rather than having
     * this one written over it.
     */
    for (const [assetId, requestId] of fulfilledRequestIdByAssetId) {
      await tx.bookingAsset.updateMany({
        where: {
          bookingId,
          assetId,
          assetKitId: null,
          bookingModelRequestId: null,
        },
        data: { bookingModelRequestId: requestId },
      });
    }

    return fulfilledRequestIdByAssetId;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while counting scanned items toward this booking's reservations.",
      additionalData: { bookingId, assetIds: uniqueAssetIds, organizationId },
      label,
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                                  helpers                                   */
/* -------------------------------------------------------------------------- */

/**
 * The actor, in both forms this module needs: a markdoc link for the
 * human-readable note and a snapshot for the structured activity event.
 */
type NoteActor = {
  /** Markdoc user link spliced into note content. */
  link: string;
  /**
   * Pre-computed snapshot handed to `recordEvent`. Without it `recordEvent`
   * issues its own `user.findUnique` — inside a transaction, and once per
   * event. `materializeModelRequestForAsset` runs in a per-scanned-asset loop
   * inside the caller's tx, so that adds up against the interactive-tx budget
   * (see the P2028 note on `recordEvents`). One read here serves both writes.
   */
  snapshot: ActorSnapshot;
};

/**
 * Best-effort {@link loadActor}, for the paths that annotate a mutation which
 * has to succeed regardless.
 *
 * `getUserByID` uses `findUniqueOrThrow`, so before the actor load was hoisted
 * out of the note's own try/catch a vanished user only cost the note. Keep
 * that: on failure the note is skipped and the event still records WHO acted
 * via `actorUserId` — only the display snapshot is lost. Passing an explicit
 * `null` snapshot also stops `recordEvent` retrying the same doomed lookup.
 */
export async function loadActorBestEffort(
  userId: string
): Promise<{ link: string | null; snapshot: ActorSnapshot | null }> {
  try {
    return await loadActor(userId);
  } catch {
    return { link: null, snapshot: null };
  }
}

/** Load the actor once, for both the activity note and the activity event. */
async function loadActor(userId: string): Promise<NoteActor> {
  const user = await getUserByID(userId, {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
    } satisfies Prisma.UserSelect,
  });
  return {
    link: wrapUserLinkForNote({ ...user, id: userId }),
    snapshot: {
      firstName: user?.firstName ?? null,
      lastName: user?.lastName ?? null,
      displayName: user?.displayName ?? null,
    },
  };
}
