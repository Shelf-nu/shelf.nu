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
import { formatNameList } from "~/utils/format-name-list";
import { isSliceOutByMarker } from "./slice-return";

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
 * Why the picker may not remove these slices, or `null` when it may.
 *
 * A slice blocks when it is out by its own markers
 * ({@link isSliceOutByMarker}): it left and has not come back since. Session
 * records are not read here: they name assets, and an asset removed and added
 * again would carry its old trip onto a slice that never left.
 *
 * @param slices - The slices the save would delete
 * @returns The message to show, naming the first few titles as
 *   `formatNameList` does, or `null`
 */
export function describePickerRemovalBlock(
  slices: PickerRemovalSlice[]
): string | null {
  const titles = [
    ...new Set(
      slices.filter(isSliceOutByMarker).map((slice) => slice.asset.title)
    ),
  ];
  if (titles.length === 0) return null;

  const verb = titles.length === 1 ? "is" : "are";
  return `${formatNameList(
    titles.map((title) => `"${title}"`)
  )} ${verb} checked out on this booking, so ${
    titles.length === 1 ? "it" : "they"
  } cannot be removed here. Check ${
    titles.length === 1 ? "it" : "them"
  } in first, or use Remove on the booking page.`;
}

/**
 * The picker selection with the given attached items ticked.
 *
 * Manage assets uses it for items that must show as ticked whatever cleared
 * the selection: one that is out (unticking it would take it off the booking
 * while it is out), and one someone else added while the picker was open.
 *
 * @param selected - The selection as it stands
 * @param items - Attached items that must be ticked
 * @returns `selected` itself when nothing is missing, else it plus the
 *   missing items, each id once even when `items` names it twice
 */
export function withItemsTicked<T extends { id: string }>(
  selected: T[],
  items: T[]
): T[] {
  const tickedIds = new Set(selected.map((item) => item.id));
  const missing = items.filter((item) => {
    if (tickedIds.has(item.id)) return false;
    tickedIds.add(item.id);
    return true;
  });
  return missing.length > 0 ? [...selected, ...missing] : selected;
}
