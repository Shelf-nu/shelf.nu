/**
 * What the user changed in a booking's Manage assets picker.
 *
 * The picker's rows reload while it is open (a search, a page change, a
 * refused save), and each reload can bring in what someone else did to the
 * booking meanwhile. The picker therefore never reads "booked but not ticked"
 * as a removal, nor "the quantity I hold" as an edit. It remembers what it
 * opened with and reports only what differs from that because of the user.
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
 * The quantities to submit: those that differ from the ones the picker
 * opened with.
 *
 * A row the user did not edit sends nothing, so a save cannot write an old
 * quantity over one someone else changed meanwhile. A row added in the picker
 * has no opening quantity and is always sent.
 *
 * @param opened - The booked quantities when the picker opened
 * @param quantities - The picker's quantities now, ticked rows only
 * @returns The entries of `quantities` that are not in `opened` unchanged
 */
export function quantitiesChangedByUser(
  opened: Record<string, number>,
  quantities: Record<string, number>
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(quantities).filter(
      ([assetId, quantity]) => opened[assetId] !== quantity
    )
  );
}

/**
 * The picker's quantities, with the booked quantity shown for every booked
 * row that has no entry of its own.
 *
 * A row has no entry when someone else booked it while the picker was open,
 * or when it is out and was ticked again after an untick dropped its entry.
 * Without this its input would read 1 for a row that books more. An entry the
 * picker holds always wins, so an unsaved edit is kept.
 *
 * For display only: submit {@link quantitiesChangedByUser}.
 *
 * @param quantities - The picker's quantities, keyed by asset id
 * @param booked - The booking's quantity-tracked rows, as last loaded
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
