/**
 * Picker Removal Guard
 *
 * The booking pickers (Manage assets, Manage kits) save a selection: every
 * attached item left unticked is removed from the booking. An item that is
 * checked out on the booking must not leave that way. Removing it resets the
 * asset to Available while it is still out, and drops its check-out state from
 * the booking, all from a tick the user may never have meant. Taking an item
 * that is out off a booking stays possible where it is an explicit act: check
 * it in, or use Remove on the booking page.
 *
 * This module holds the pure rule; the server reader that applies it is in
 * {@link file://./picker-removal-guard.server.ts}.
 *
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-assets.tsx}
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-kits.tsx}
 */

/** A slice's two markers, as dates on the server or ISO strings on the client. */
export type SliceMarkerDates = {
  checkedOutAt: Date | string | null;
  checkedInAt: Date | string | null;
};

/** A booked slice the picker would remove, with the title it is shown by. */
export type PickerRemovalSlice = SliceMarkerDates & {
  asset: { title: string };
};

/**
 * Whether a slice is out on its booking by its own markers: it left and has
 * not come back since. The same rule as `isSliceOutByMarker`, for markers the
 * client receives as strings.
 *
 * @param slice - The slice's markers
 */
export function isSliceOutOnBooking(slice: SliceMarkerDates): boolean {
  if (!slice.checkedOutAt) return false;
  return (
    !slice.checkedInAt ||
    new Date(slice.checkedInAt).getTime() <
      new Date(slice.checkedOutAt).getTime()
  );
}

/** How many titles the refusal names before it counts the rest. */
const NAMED_TITLES = 3;

/**
 * Why the picker may not remove these slices, or `null` when it may.
 *
 * A slice blocks when it is out by its own markers
 * ({@link isSliceOutOnBooking}): it left and has not come back since. Session
 * records are not read here: they name assets, and an asset removed and added
 * again would carry its old trip onto a slice that never left.
 *
 * @param slices - The slices the save would delete
 * @returns The message to show, naming the first few titles, or `null`
 */
export function describePickerRemovalBlock(
  slices: PickerRemovalSlice[]
): string | null {
  const titles = [
    ...new Set(
      slices.filter(isSliceOutOnBooking).map((slice) => slice.asset.title)
    ),
  ];
  if (titles.length === 0) return null;

  const named = titles
    .slice(0, NAMED_TITLES)
    .map((title) => `"${title}"`)
    .join(", ");
  const more =
    titles.length > NAMED_TITLES
      ? ` and ${titles.length - NAMED_TITLES} more`
      : "";
  const verb = titles.length === 1 ? "is" : "are";
  return `${named}${more} ${verb} checked out on this booking, so ${
    titles.length === 1 ? "it" : "they"
  } cannot be removed here. Check ${
    titles.length === 1 ? "it" : "them"
  } in first, or use Remove on the booking page.`;
}
