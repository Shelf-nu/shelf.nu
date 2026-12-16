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
 * The payload names each user once in `users` and each slice's moves by user
 * id, so a large booking does not repeat a name and avatar on every slice.
 * This module stays pure so the booking page's rows and their tests share it.
 *
 * @see {@link file://./slice-attribution.server.ts} the loader-side reader
 * @see {@link file://./../../components/booking/list-asset-content.tsx} the row that renders it
 */
import type { UserNameFields } from "~/utils/user";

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

/** A move ready to render: the user resolved, `null` when they no longer exist. */
export type SliceMoment = {
  at: Date | string;
  by: SliceAttributionUser | null;
};

/** One row's attribution cells, resolved from its slice's markers. */
export type SliceRowAttribution = {
  checkedOut: SliceMoment | null;
  checkedIn: SliceMoment | null;
};

/**
 * The distinct user ids the slices' markers name, for the caller's user query.
 *
 * @param slices - The booking's slices with their marker columns
 * @returns Every non-null `checkedOutById` / `checkedInById`, once each
 */
export function sliceAttributionUserIds(slices: SliceMarkers[]): string[] {
  return [
    ...new Set(
      slices
        .flatMap((slice) => [slice.checkedOutById, slice.checkedInById])
        .filter((id): id is string => id !== null)
    ),
  ];
}

/**
 * Pairs the slices' markers with the users they name.
 *
 * A move is set only when its timestamp is: a marker user id without a
 * timestamp does not describe a move.
 *
 * @param slices - The booking's slices with their marker columns
 * @param users - The users named by {@link sliceAttributionUserIds}
 * @returns The booking's attribution, see {@link BookingSliceAttribution}
 */
export function buildSliceAttribution(
  slices: SliceMarkers[],
  users: SliceAttributionUser[]
): BookingSliceAttribution {
  const sliceCountByAssetId = new Map<string, number>();
  for (const slice of slices) {
    sliceCountByAssetId.set(
      slice.assetId,
      (sliceCountByAssetId.get(slice.assetId) ?? 0) + 1
    );
  }
  const move = (at: Date | null, byId: string | null): SliceMove | null =>
    at ? { at, byId } : null;

  const entries: Record<string, SliceMoves> = {};
  for (const slice of slices) {
    const checkedOut = move(slice.checkedOutAt, slice.checkedOutById);
    const checkedIn = move(slice.checkedInAt, slice.checkedInById);
    const sharesItsAsset = (sliceCountByAssetId.get(slice.assetId) ?? 0) > 1;
    if (checkedOut || checkedIn || sharesItsAsset) {
      entries[slice.id] = { checkedOut, checkedIn };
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
