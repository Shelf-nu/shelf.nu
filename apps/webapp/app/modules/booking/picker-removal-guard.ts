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
 * The picker selection with every attached item that is out ticked again.
 *
 * Manage assets keeps such items ticked whatever clears the selection (the
 * header checkbox, the "N selected" clear): unticking one would take it off
 * the booking while it is out.
 *
 * @param selected - The selection as it stands
 * @param outItems - Attached items that are out on the booking
 * @returns `selected` itself when nothing is missing, else it plus the missing items
 */
export function withOutItemsTicked<T extends { id: string }>(
  selected: T[],
  outItems: T[]
): T[] {
  const selectedIds = new Set(selected.map((item) => item.id));
  const missing = outItems.filter((item) => !selectedIds.has(item.id));
  return missing.length > 0 ? [...selected, ...missing] : selected;
}

/** A booked quantity-tracked row: its slice markers and the units it books. */
export type PickerQuantityRow = SliceMarkerDates & {
  assetId: string;
  quantity: number;
};

/**
 * The picker's quantities, with the booked quantity shown for every row that
 * is out and has no entry of its own.
 *
 * The picker drops a row's quantity when the row is unticked. A row that is
 * out is ticked again (see {@link withOutItemsTicked}), and without its
 * quantity the input would read 1 for a row that books more. An entry the
 * picker already holds always wins, so an unsaved edit is kept.
 *
 * For display only. Submit the picker's own quantities: a row with no entry
 * of its own must send nothing, so it cannot overwrite a quantity someone
 * else changed. Detect edits with {@link hasPickerQuantityEdits}.
 *
 * @param quantities - The picker's quantities, keyed by asset id
 * @param rows - The booking's quantity-tracked rows, as last loaded
 * @returns `quantities` itself when nothing is missing, else a copy with the
 *   missing out rows filled in
 */
export function withOutQuantitiesShown(
  quantities: Record<string, number>,
  rows: PickerQuantityRow[]
): Record<string, number> {
  const missing = rows.filter(
    (row) => isSliceOutByMarker(row) && quantities[row.assetId] === undefined
  );
  if (missing.length === 0) return quantities;
  return {
    ...quantities,
    ...Object.fromEntries(missing.map((row) => [row.assetId, row.quantity])),
  };
}

/**
 * Whether the picker holds a quantity the user changed.
 *
 * Compares what each row booked when the picker opened with what it shows
 * now, a row with no quantity on either side counting as 1. A quantity shown
 * only because the row is out ({@link withOutQuantitiesShown}) is the
 * booking's own, as last loaded, and is never an edit, whatever the row
 * booked when the picker opened: someone else may have changed it since.
 *
 * @param args.initial - The booked quantities when the picker opened
 * @param args.quantities - The picker's own quantities
 * @param args.shown - `quantities` with the out rows filled in
 * @returns true when a row's quantity differs from the one it opened with
 */
export function hasPickerQuantityEdits({
  initial,
  quantities,
  shown,
}: {
  initial: Record<string, number>;
  quantities: Record<string, number>;
  shown: Record<string, number>;
}): boolean {
  const assetIds = new Set([...Object.keys(initial), ...Object.keys(shown)]);
  for (const assetId of assetIds) {
    const isFilledIn =
      quantities[assetId] === undefined && shown[assetId] !== undefined;
    if (isFilledIn) continue;
    if ((initial[assetId] ?? 1) !== (shown[assetId] ?? 1)) return true;
  }
  return false;
}
