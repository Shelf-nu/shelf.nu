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
 * - an item still in the Booked bucket (nothing of it has left yet), or
 * - on an underway booking, anything "Check out remaining" would send, as
 *   `getBookingIdsWithItemsToCheckOut` answers it for the bookings list and
 *   the action. A partial check-out moves a pool to the Partial bucket while
 *   units are still to go, so the Booked count alone misses it; and a pool
 *   with a partial check-in has nothing left to send, whatever its counts
 *   say.
 *
 * @param args.bookedCount - The lifecycle Booked bucket count
 * @param args.itemsLeftToCheckOut - The loader's answer from
 *   `getBookingIdsWithItemsToCheckOut`; false for a booking not underway
 * @returns Whether a check-out action has anything to send
 */
export function hasItemsToCheckOut({
  bookedCount,
  itemsLeftToCheckOut,
}: {
  bookedCount: number;
  itemsLeftToCheckOut: boolean | undefined;
}): boolean {
  return bookedCount > 0 || itemsLeftToCheckOut === true;
}
