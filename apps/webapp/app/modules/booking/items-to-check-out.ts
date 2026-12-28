/**
 * Items Still To Check Out
 *
 * Whether a booking still has something to send out: the question behind
 * the booking page's "Check out remaining" and "Scan to check out" header
 * actions. Pure, so the page decides it from loader data it already holds.
 *
 * @see {@link file://./list-flags.server.ts} `getBookingIdsWithItemsToCheckOut`, the rule for an underway booking
 * @see {@link file://../../components/booking/forms/edit-booking-form.tsx} the header that asks it
 */

/**
 * True while any item on the booking still has something to go out:
 *
 * - an asset, kit members included, that has not left at all
 *   (`BookingLifecycleProgress.hasItemsToCheckOut`; with kits counted as one
 *   item, the Booked bucket count misses a Partial kit's member that never
 *   left), or
 * - on an underway booking, anything "Check out remaining" would send, as
 *   `getBookingIdsWithItemsToCheckOut` answers it for the bookings list and
 *   the action. A partial check-out moves a pool to the Partial bucket while
 *   units are still to go, so the first check alone misses it; and a pool
 *   with a partial check-in has nothing left to send, whatever its counts
 *   say.
 *
 * @param args.anyAssetNotLeft - `BookingLifecycleProgress.hasItemsToCheckOut`
 * @param args.itemsLeftToCheckOut - The loader's answer from
 *   `getBookingIdsWithItemsToCheckOut`; false for a booking not underway
 * @returns Whether a check-out action has anything to send
 */
export function hasItemsToCheckOut({
  anyAssetNotLeft,
  itemsLeftToCheckOut,
}: {
  anyAssetNotLeft: boolean;
  itemsLeftToCheckOut: boolean | undefined;
}): boolean {
  return anyAssetNotLeft || itemsLeftToCheckOut === true;
}
