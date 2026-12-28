/**
 * Booking Slice Attribution
 *
 * Who checked each booked slice out and in, and when, read from the slice's
 * own markers (`BookingAsset.checkedOutAt`/`checkedOutById` and
 * `checkedInAt`/`checkedInById`). Every path that moves an asset writes them:
 * the header Check out and Check in buttons, quick check-in, a scan that
 * covers the whole booking, and the progressive scan batches. The session
 * rows (`PartialBookingCheckout` / `PartialBookingCheckin`) exist only for the
 * progressive batches, so they cannot attribute the other paths.
 *
 * A marker counts as a move only when it names who made it. The migration that
 * added the markers filled them for older bookings from `Booking.updatedAt`
 * with no user, so a marker without a user is a placeholder, not a recorded
 * move; such a slice falls back to the session records.
 *
 * Progressive check-out keeps a slice's first departure marker when it sends
 * the slice out again, and its `PartialBookingCheckout` session dates the new
 * trip. The check-out cell therefore takes the later of the marker and the
 * newest session naming the slice.
 *
 * The payload names each user once in `users` and each slice's moves by user
 * id, so a large booking does not repeat a name and avatar on every slice.
 * This module stays pure so the booking page's rows and their tests share it.
 *
 * @see {@link file://./slice-attribution.server.ts} the loader-side reader
 * @see {@link file://./../../components/booking/list-asset-content.tsx} the row that renders it
 */
import type { UserNameFields } from "~/utils/user";
import { isSliceOutByMarker } from "./slice-return";

/** The person named in an attribution cell, as the user badge renders them. */
export type SliceAttributionUser = UserNameFields & {
  id: string;
  profilePicture: string | null;
};

/** One recorded move of a slice: when it happened and the id of who did it. */
export type SliceMove = {
  /** A `Date` on the server, an ISO string once serialized to the client. */
  at: Date | string;
  byId: string | null;
};

/** The current check-out and check-in of one slice, each absent until it happens. */
export type SliceMoves = {
  checkedOut: SliceMove | null;
  checkedIn: SliceMove | null;
  /**
   * Set when the slice's check-out marker has a time but names no one (a
   * backfilled placeholder) and no session dates it: it went out, though no
   * move says who or when. Only on slices that have an entry.
   */
  unrecordedCheckout?: true;
};

/** Who moved a booking's slices, and the users they name. */
export type BookingSliceAttribution = {
  /**
   * Keyed by `BookingAsset.id`. A slice has an entry when its own markers
   * answer for it: it carries a marker, or its asset fills more than one
   * slice of the booking, where the asset-keyed session records cannot say
   * which slice they mean. A slice without an entry falls back to them.
   */
  slices: Record<string, SliceMoves>;
  /** Every user a marker names, keyed by id. */
  users: Record<string, SliceAttributionUser>;
};

/** The marker columns of one `BookingAsset` row, and the asset it books. */
export type SliceMarkers = {
  id: string;
  assetId: string;
  checkedOutAt: Date | null;
  checkedOutById: string | null;
  checkedInAt: Date | null;
  checkedInById: string | null;
};

/** One progressive check-out session, as the attribution reads it. */
export type CheckoutSessionMove = {
  /**
   * The slice each entry of `assetIds` went out on, by position. An entry
   * that named no slice holds `""`; sessions that predate the column hold
   * none at all.
   */
  bookingAssetIds: string[];
  /** The assets the session sent out. */
  assetIds: string[];
  at: Date;
  byId: string;
};

/** A move ready to render: the user resolved, `null` when they no longer exist. */
export type SliceMoment = {
  at: Date | string;
  by: SliceAttributionUser | null;
};

/** One row's attribution cells, resolved from its slice's markers. */
export type SliceRowAttribution = {
  checkedOut: SliceMoment | null;
  checkedIn: SliceMoment | null;
  /** See {@link SliceMoves.unrecordedCheckout}. */
  unrecordedCheckout?: true;
};

/**
 * The distinct user ids the slices' markers and the check-out sessions name,
 * for the caller's user query.
 *
 * @param slices - The booking's slices with their marker columns
 * @param checkoutSessions - The booking's progressive check-out sessions
 * @returns Every non-null `checkedOutById` / `checkedInById` and session user, once each
 */
export function sliceAttributionUserIds(
  slices: SliceMarkers[],
  checkoutSessions: CheckoutSessionMove[] = []
): string[] {
  return [
    ...new Set(
      [
        ...slices.flatMap((slice) => [
          slice.checkedOutById,
          slice.checkedInById,
        ]),
        ...checkoutSessions.map((session) => session.byId),
      ].filter((id): id is string => id !== null)
    ),
  ];
}

/**
 * Pairs the slices' markers with the users they name.
 *
 * A move is set only when its marker has both a timestamp and a user: a
 * timestamp without a user is a backfilled placeholder. A check-in marker
 * older than the slice's check-out marker answers an earlier trip, so the
 * slice is still out ({@link isSliceOutByMarker}) and has no check-in. A
 * check-out session newer than the check-out marker names the slice's current
 * trip and replaces it; with only a placeholder marker, the latest session
 * naming the slice is the check-out. A slice with an entry whose placeholder
 * has no session is marked `unrecordedCheckout`: it went out, with no move to
 * show. A slice with no entry (its asset's only slice, no recorded move)
 * leaves both cells and the Returned badge to the session records.
 *
 * @param slices - The booking's slices with their marker columns
 * @param users - The users named by {@link sliceAttributionUserIds}
 * @param checkoutSessions - The booking's progressive check-out sessions
 * @returns The booking's attribution, see {@link BookingSliceAttribution}
 */
export function buildSliceAttribution(
  slices: SliceMarkers[],
  users: SliceAttributionUser[],
  checkoutSessions: CheckoutSessionMove[] = []
): BookingSliceAttribution {
  const sliceCountByAssetId = new Map<string, number>();
  for (const slice of slices) {
    sliceCountByAssetId.set(
      slice.assetId,
      (sliceCountByAssetId.get(slice.assetId) ?? 0) + 1
    );
  }
  const move = (at: Date | null, byId: string | null): SliceMove | null =>
    at && byId ? { at, byId } : null;

  /**
   * The newest session that sent this slice out. An entry tagged with a slice
   * answers by slice id; an entry with no tag (`""`, or a session that
   * predates the column) names only the asset, which says which slice it
   * means only when the asset has one slice on the booking, and only when
   * that slice has left: every slice a session sent out carries a departure
   * marker.
   */
  const latestSessionFor = (slice: SliceMarkers): SliceMove | null => {
    const isSoleSlice = (sliceCountByAssetId.get(slice.assetId) ?? 0) === 1;
    // A slice that never left has no trip for an asset-keyed entry to date:
    // such an entry describes an earlier slice of the asset, removed since.
    const takesUntaggedEntries = isSoleSlice && slice.checkedOutAt !== null;
    let latest: CheckoutSessionMove | null = null;
    for (const session of checkoutSessions) {
      const namesSlice =
        session.bookingAssetIds.includes(slice.id) ||
        session.assetIds.some(
          (assetId, index) =>
            assetId === slice.assetId &&
            !session.bookingAssetIds[index] &&
            takesUntaggedEntries
        );
      if (namesSlice && (!latest || session.at > latest.at)) {
        latest = session;
      }
    }
    return latest ? { at: latest.at, byId: latest.byId } : null;
  };

  const entries: Record<string, SliceMoves> = {};
  for (const slice of slices) {
    const markedOut = move(slice.checkedOutAt, slice.checkedOutById);
    // A session dates a trip the marker does not: a later one replaces the
    // marker, and one is the only move a placeholder marker leaves.
    const session = latestSessionFor(slice);
    const checkedOut = markedOut
      ? session && session.at > markedOut.at
        ? session
        : markedOut
      : session;
    const unrecordedCheckout =
      slice.checkedOutAt !== null && !markedOut && !session;
    // A check-in older than the departure the row shows answers an earlier
    // trip, whether that departure is the marker or a later session.
    const recordedIn = isSliceOutByMarker(slice)
      ? null
      : move(slice.checkedInAt, slice.checkedInById);
    const checkedIn =
      recordedIn && (!checkedOut || recordedIn.at >= checkedOut.at)
        ? recordedIn
        : null;
    const sharesItsAsset = (sliceCountByAssetId.get(slice.assetId) ?? 0) > 1;
    if (checkedOut || checkedIn || sharesItsAsset) {
      entries[slice.id] = {
        checkedOut,
        checkedIn,
        ...(unrecordedCheckout ? { unrecordedCheckout: true as const } : {}),
      };
    }
  }
  return {
    slices: entries,
    users: Object.fromEntries(users.map((user) => [user.id, user])),
  };
}

/**
 * The attribution cells of one row, or `undefined` when its slice has no
 * entry and the row falls back to the session records.
 *
 * @param attribution - The booking's attribution, absent on surfaces that don't load it
 * @param bookingAssetId - The slice the row renders, absent on surfaces that don't project it
 */
export function resolveSliceRowAttribution(
  attribution: BookingSliceAttribution | undefined,
  bookingAssetId: string | null | undefined
): SliceRowAttribution | undefined {
  const moves = bookingAssetId ? attribution?.slices[bookingAssetId] : null;
  if (!attribution || !moves) {
    return undefined;
  }
  const moment = (recorded: SliceMove | null): SliceMoment | null =>
    recorded
      ? {
          at: recorded.at,
          by: (recorded.byId && attribution.users[recorded.byId]) || null,
        }
      : null;
  return {
    checkedOut: moment(moves.checkedOut),
    checkedIn: moment(moves.checkedIn),
    ...(moves.unrecordedCheckout ? { unrecordedCheckout: true as const } : {}),
  };
}

/**
 * Whether any slice of the booking has gone out, which is when the
 * "Checked out on / by" columns have something to show.
 *
 * @param attribution - The booking's slice attribution
 */
export function hasCheckedOutSlice(
  attribution: BookingSliceAttribution
): boolean {
  return Object.values(attribution.slices).some(
    (slice) => slice.checkedOut !== null
  );
}

/**
 * Whether any slice of the booking has been checked in, which is when the
 * "Checked in on / by" columns have something to show.
 *
 * @param attribution - The booking's slice attribution
 */
export function hasCheckedInSlice(
  attribution: BookingSliceAttribution
): boolean {
  return Object.values(attribution.slices).some(
    (slice) => slice.checkedIn !== null
  );
}

/**
 * Whether a booked row went out on its booking, for the "Returned" badge.
 *
 * The slice's own markers answer first (see {@link resolveSliceRowAttribution}).
 * A row they do not answer for reads the session records: with any check-out
 * session on the booking, it went out only if a session names its asset;
 * with none, the booking checked out all at once and every row went out.
 * Never decide "all at once" from the per-asset records being empty: they
 * hold only assets whose slice left.
 *
 * @param args.sliceRow - The row's attribution, `undefined` when the markers
 *   do not answer for it
 * @param args.hasCheckoutSessions - Whether the booking has any check-out session
 * @param args.hasSessionRecord - Whether a session record names the row's asset
 * @returns true when the row went out
 */
export function rowWasCheckedOut({
  sliceRow,
  hasCheckoutSessions,
  hasSessionRecord,
}: {
  sliceRow: SliceRowAttribution | undefined;
  hasCheckoutSessions: boolean;
  hasSessionRecord: boolean;
}): boolean {
  if (sliceRow) {
    return Boolean(
      sliceRow.checkedOut || sliceRow.checkedIn || sliceRow.unrecordedCheckout
    );
  }
  return !hasCheckoutSessions || hasSessionRecord;
}

/** A booking slice's departure marker, as the session-record filters read it. */
export type SliceDeparture = {
  assetId: string;
  checkedOutAt: Date | string | null;
  checkedOutById: string | null;
};

/**
 * Assets with at least one slice on the booking that has left
 * (`checkedOutAt` set, placeholder markers included).
 *
 * The session records (`PartialBookingCheckout` / `PartialBookingCheckin`)
 * name assets, not slices, and outlive the slices they describe: an asset
 * removed from a booking and added back gets a new slice that never left,
 * while the old sessions still name it. Every slice a session sent out carries
 * a departure marker, so a session entry for an asset none of whose slices
 * left describes a slice that is gone, and is read as nothing.
 *
 * @param slices - Every slice of the booking, kit-driven ones included
 * @returns The ids of assets whose session records may describe a current slice
 */
export function assetIdsWithDepartedSlice(
  slices: Array<Pick<SliceDeparture, "assetId" | "checkedOutAt">>
): Set<string> {
  return new Set(
    slices.filter((slice) => slice.checkedOutAt).map((slice) => slice.assetId)
  );
}

/**
 * Keeps the check-out session records that may describe a slice on the
 * booking now: those of assets with a departed slice
 * ({@link assetIdsWithDepartedSlice}).
 *
 * @param slices - Every slice of the booking, with its departure marker
 * @param details - Per-asset check-out records keyed by asset id
 * @returns `details` without the assets whose current slices never left
 */
export function keepCheckoutRecordsOfCurrentSlices<T>(
  slices: Array<Pick<SliceDeparture, "assetId" | "checkedOutAt">>,
  details: Record<string, T>
): Record<string, T> {
  const departed = assetIdsWithDepartedSlice(slices);
  return Object.fromEntries(
    Object.entries(details).filter(([assetId]) => departed.has(assetId))
  );
}

/**
 * The first check-in record of each asset that may describe a slice on the
 * booking now.
 *
 * An asset's records count only when one of its slices has left. When its
 * slices carry recorded departures (a marker naming who moved it), a record
 * older than the earliest of them answers a trip of a slice since removed
 * from the booking and is skipped, so the first record from the current trip
 * is the one kept. Placeholder markers (a time with no user) date nothing, so
 * an asset with only those keeps its first record.
 *
 * @param slices - Every slice of the booking, with its departure marker
 * @param recordsByAsset - Each asset's check-in records, oldest first
 * @returns The first current record per asset; assets with none are left out
 */
export function firstCheckinRecordsOfCurrentSlices<
  T extends { checkinDate: Date | string },
>(
  slices: SliceDeparture[],
  recordsByAsset: Record<string, T[]>
): Record<string, T> {
  const departed = assetIdsWithDepartedSlice(slices);
  const earliestRecordedDeparture = new Map<string, number>();
  for (const slice of slices) {
    if (!slice.checkedOutAt || !slice.checkedOutById) continue;
    const at = new Date(slice.checkedOutAt).getTime();
    const known = earliestRecordedDeparture.get(slice.assetId);
    if (known === undefined || at < known) {
      earliestRecordedDeparture.set(slice.assetId, at);
    }
  }
  const kept: Record<string, T> = {};
  for (const [assetId, records] of Object.entries(recordsByAsset)) {
    if (!departed.has(assetId)) continue;
    const departure = earliestRecordedDeparture.get(assetId);
    const current = records.find(
      (record) =>
        departure === undefined ||
        new Date(record.checkinDate).getTime() >= departure
    );
    if (current) kept[assetId] = current;
  }
  return kept;
}
