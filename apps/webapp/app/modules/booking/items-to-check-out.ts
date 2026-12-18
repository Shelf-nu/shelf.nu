/**
 * Items Still To Check Out
 *
 * Whether a booking still has something to send out: the question behind
 * the booking page's "Check out remaining" and "Scan to check out" header
 * actions. Pure, so the page decides it from loader data it already holds.
 *
 * @see {@link file://./list-flags.server.ts} `getBookingIdsWithItemsToCheckOut`, the same question for the bookings list
 * @see {@link file://../../components/booking/forms/edit-booking-form.tsx} the header that asks it
 */
import { AssetType } from "@prisma/client";

/**
 * True while any item on the booking still has something to go out:
 *
 * - an item still in the Booked bucket (nothing of it has left yet), or
 * - a quantity-tracked pool with units left to check out. A partial
 *   check-out moves a pool to the Partial bucket while units are still to
 *   go, so the Booked count alone misses it.
 *
 * Only quantity-tracked rows are read from `remainingToCheckOutByAsset`: an
 * individual asset that came back reads as "1 remaining" there, and the
 * Booked count already covers individual assets that never left.
 *
 * @param args.bookedCount - The lifecycle Booked bucket count
 * @param args.bookingAssets - The booking's rows, with each asset's type
 * @param args.remainingToCheckOutByAsset - Units still to check out, per asset
 * @returns Whether a check-out action has anything to send
 */
export function hasItemsToCheckOut({
  bookedCount,
  bookingAssets,
  remainingToCheckOutByAsset,
}: {
  bookedCount: number;
  bookingAssets: ReadonlyArray<{ asset: { id: string; type: AssetType } }>;
  remainingToCheckOutByAsset: Record<string, number> | undefined;
}): boolean {
  if (bookedCount > 0) return true;
  if (!remainingToCheckOutByAsset) return false;
  return bookingAssets.some(
    ({ asset }) =>
      asset.type === AssetType.QUANTITY_TRACKED &&
      (remainingToCheckOutByAsset[asset.id] ?? 0) > 0
  );
}
