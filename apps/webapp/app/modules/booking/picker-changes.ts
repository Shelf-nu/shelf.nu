/**
 * What the user changed in a manage picker (booking assets first of all).
 *
 * The picker's rows reload while it is open (a search, a page change, a
 * refused save), and each reload can bring in what someone else did to the
 * booking meanwhile. The picker therefore never reads "booked but not ticked"
 * as a removal, and holds a quantity only for a row the user set one on:
 * every other booked row shows the booking's own quantity and submits none.
 *
 * Pure, with no server or React imports, so the route and its tests share it.
 *
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-assets.tsx}
 * @see {@link file://./picker-removal-guard.ts} the rule for rows that are out
 */

/**
 * The booked items the picker has not shown as ticked yet.
 *
 * Someone else added them while the picker was open. The picker ticks them
 * and from then on knows them, so the user can still untick one on purpose.
 *
 * @param booked - The booking's rows, as last loaded
 * @param knownIds - Ids the picker opened with or has ticked since
 * @returns The rows of `booked` whose id is not in `knownIds`
 */
export function newlyBookedItems<T extends { id: string }>(
  booked: T[],
  knownIds: ReadonlySet<string>
): T[] {
  return booked.filter((item) => !knownIds.has(item.id));
}

/**
 * The booked items the user unticked.
 *
 * An item counts only when the picker has shown it as ticked: a row someone
 * else added a moment ago is not ticked yet, and that is not a request to
 * take it off the booking.
 *
 * @param args.booked - The booking's rows, as last loaded
 * @param args.knownIds - Ids the picker opened with or has ticked since
 * @param args.selectedIds - Ids ticked now
 * @returns The rows of `booked` to submit as removed
 */
export function itemsRemovedByUser<T extends { id: string }>({
  booked,
  knownIds,
  selectedIds,
}: {
  booked: T[];
  knownIds: ReadonlySet<string>;
  selectedIds: ReadonlySet<string>;
}): T[] {
  return booked.filter(
    (item) => knownIds.has(item.id) && !selectedIds.has(item.id)
  );
}

/**
 * The picker's quantities, with the booked quantity shown for every booked
 * row that has no entry of its own.
 *
 * The picker holds an entry only for a row the user set a quantity on, so
 * every other booked row reads the booking's quantity as last loaded, and
 * follows it when someone else changes it. An entry the picker holds always
 * wins, so an unsaved edit is kept.
 *
 * For display only. The form submits the picker's own entries, plus
 * {@link bookedQuantitiesOfTickedRows} for the action to fall back on.
 *
 * @param quantities - The picker's quantities, keyed by asset id
 * @param booked - The booking's quantity-tracked rows, as last loaded, plus
 *   any ticked row that left the booking, at its last quantity
 * @returns `quantities` itself when nothing is missing, else a filled-in copy
 */
export function withBookedQuantitiesShown(
  quantities: Record<string, number>,
  booked: { assetId: string; quantity: number }[]
): Record<string, number> {
  const missing = booked.filter((row) => quantities[row.assetId] === undefined);
  if (missing.length === 0) return quantities;
  return {
    ...quantities,
    ...Object.fromEntries(missing.map((row) => [row.assetId, row.quantity])),
  };
}

/**
 * The booked quantities of the ticked rows the user set no quantity on.
 *
 * Sent beside the picker's own quantities. The action reads it only for a
 * row it has to add: a row someone else took off the booking while the picker
 * was open is still ticked, and it goes back with the quantity the picker
 * showed, not with 1. A row still on the booking ignores it, so it can never
 * write an old quantity over a newer one.
 *
 * @param args.quantities - The picker's own quantities
 * @param args.booked - The booking's quantity-tracked rows, as last loaded,
 *   plus any ticked row that left the booking, at its last quantity
 * @param args.selectedIds - Ids ticked now
 * @returns Booked quantity by asset id, for ticked rows with no own entry
 */
export function bookedQuantitiesOfTickedRows({
  quantities,
  booked,
  selectedIds,
}: {
  quantities: Record<string, number>;
  booked: { assetId: string; quantity: number }[];
  selectedIds: ReadonlySet<string>;
}): Record<string, number> {
  return Object.fromEntries(
    booked
      .filter(
        (row) =>
          selectedIds.has(row.assetId) && quantities[row.assetId] === undefined
      )
      .map((row) => [row.assetId, row.quantity])
  );
}

/**
 * Whether saving the picker would change the booking.
 *
 * Compared by item, never by count: swapping one item for another keeps the
 * count and is still a change. A quantity counts when the user set one that
 * differs from the booking's, as last loaded.
 *
 * @param args.removedCount - Booked rows the user unticked
 * @param args.selectedIds - Ids ticked now
 * @param args.bookedIds - Ids on the booking, as last loaded
 * @param args.quantities - The picker's own quantities
 * @param args.booked - The booking's quantity-tracked rows, as last loaded
 * @returns true when there is a removal, an addition or a changed quantity
 */
export function hasPickerChanges({
  removedCount,
  selectedIds,
  bookedIds,
  quantities,
  booked,
}: {
  removedCount: number;
  selectedIds: ReadonlySet<string>;
  bookedIds: ReadonlySet<string>;
  quantities: Record<string, number>;
  booked: { assetId: string; quantity: number }[];
}): boolean {
  if (removedCount > 0) return true;
  for (const id of selectedIds) {
    if (!bookedIds.has(id)) return true;
  }
  return booked.some(
    (row) =>
      quantities[row.assetId] !== undefined &&
      quantities[row.assetId] !== row.quantity
  );
}

/**
 * Whether a picker whose rows carry no quantity has unsaved changes: a
 * removal, or a different number of ticked rows.
 *
 * A removal counts by itself because swapping one item for another keeps the
 * count. Without a removal, a different count means an addition.
 *
 * @param args.removedCount - Attached rows the user unticked
 * @param args.selectedCount - Rows ticked now
 * @param args.attachedCount - Rows attached, as last loaded
 * @returns true when saving would change what is attached
 */
export function hasSelectionChanges({
  removedCount,
  selectedCount,
  attachedCount,
}: {
  removedCount: number;
  selectedCount: number;
  attachedCount: number;
}): boolean {
  return removedCount > 0 || selectedCount !== attachedCount;
}
