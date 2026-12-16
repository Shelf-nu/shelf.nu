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
 * The marker columns hold user ids without a Prisma relation, so the caller
 * loads the users and hands them in. This module stays pure so the booking
 * page's row component and its tests can share it.
 *
 * @see {@link file://./service.server.ts} `getBookingSliceAttribution`, the loader-side reader
 * @see {@link file://./../../components/booking/list-asset-content.tsx} the row that renders it
 */
import type { UserNameFields } from "~/utils/user";

/** The person named in an attribution cell, as the user badge renders them. */
export type SliceAttributionUser = UserNameFields & {
  id: string;
  profilePicture: string | null;
};

/** One recorded move of a slice: when it happened and who did it. */
export type SliceMoment = {
  /** A `Date` on the server, an ISO string once serialized to the client. */
  at: Date | string;
  /** `null` when the marker's user no longer resolves to a user row. */
  by: SliceAttributionUser | null;
};

/** The current check-out and check-in of one slice, each absent until it happens. */
export type SliceAttribution = {
  checkedOut: SliceMoment | null;
  checkedIn: SliceMoment | null;
};

/** Attribution keyed by `BookingAsset.id`. Slices with no marker are left out. */
export type SliceAttributionByBookingAssetId = Record<string, SliceAttribution>;

/** The marker columns of one `BookingAsset` row. */
export type SliceMarkers = {
  id: string;
  checkedOutAt: Date | null;
  checkedOutById: string | null;
  checkedInAt: Date | null;
  checkedInById: string | null;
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
 * Pairs each slice's markers with the users they name.
 *
 * A side is set only when its timestamp is: a marker user id without a
 * timestamp does not describe a move.
 *
 * @param slices - The booking's slices with their marker columns
 * @param users - The users named by {@link sliceAttributionUserIds}
 * @returns Attribution for every slice that carries at least one marker
 */
export function buildSliceAttribution(
  slices: SliceMarkers[],
  users: SliceAttributionUser[]
): SliceAttributionByBookingAssetId {
  const userById = new Map(users.map((user) => [user.id, user]));
  const moment = (at: Date | null, byId: string | null): SliceMoment | null =>
    at ? { at, by: (byId && userById.get(byId)) || null } : null;

  const attribution: SliceAttributionByBookingAssetId = {};
  for (const slice of slices) {
    const checkedOut = moment(slice.checkedOutAt, slice.checkedOutById);
    const checkedIn = moment(slice.checkedInAt, slice.checkedInById);
    if (checkedOut || checkedIn) {
      attribution[slice.id] = { checkedOut, checkedIn };
    }
  }
  return attribution;
}

/**
 * Whether any slice of the booking has gone out, which is when the
 * "Checked out on / by" columns have something to show.
 *
 * @param attribution - The booking's slice attribution
 */
export function hasCheckedOutSlice(
  attribution: SliceAttributionByBookingAssetId
): boolean {
  return Object.values(attribution).some((slice) => slice.checkedOut !== null);
}
