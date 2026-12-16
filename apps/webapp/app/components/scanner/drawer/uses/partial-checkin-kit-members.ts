/**
 * Kit members on the partial check-in drawer
 *
 * A scanned kit stands for its own slices on the booking, never for the whole
 * of a quantity-tracked member. A pool can sit in a kit and loose on the same
 * booking, each as its own `BookingAsset` slice, so "is this member checked
 * in?" and "does this scan check it in?" are answered by the kit's own slice
 * of it.
 *
 * Individual members have one slice, so the whole-asset answer still holds for
 * them.
 *
 * @see {@link file://./partial-checkin-drawer.tsx}
 */

import type { BookingExpectedAsset } from "~/atoms/qr-scanner";

/** The fields of an expected slice these helpers read. */
type ExpectedSlice = Pick<
  Extract<BookingExpectedAsset, { kind: "QUANTITY_TRACKED" }>,
  "kind" | "id" | "bookingAssetId" | "kitId" | "remaining"
>;

/**
 * The quantity-tracked slices of one asset on the booking.
 *
 * @param expectedAssets - The drawer's expected list, one entry per slice
 * @param assetId - The member asset
 * @returns Its slices, empty for an individual asset
 */
function qtySlicesOf(
  expectedAssets: ReadonlyArray<BookingExpectedAsset>,
  assetId: string
): ExpectedSlice[] {
  return expectedAssets.filter(
    (a): a is Extract<BookingExpectedAsset, { kind: "QUANTITY_TRACKED" }> =>
      a.kind === "QUANTITY_TRACKED" && a.id === assetId
  );
}

/**
 * Whether a kit member counts as checked in for that kit.
 *
 * A quantity-tracked member is checked in for the kit when every slice the kit
 * holds of it has nothing left to reconcile, whatever its loose slice is
 * doing. Any other member, or a pool the kit holds no slice of, falls back to
 * the booking's whole-asset list.
 *
 * @param args.assetId - The member asset
 * @param args.kitId - The scanned kit
 * @param args.checkedInAssetIds - Assets fully checked in on the booking
 * @param args.expectedAssets - The drawer's expected list, one entry per slice
 * @returns True when scanning the kit has nothing of this member to check in
 */
export function isKitMemberCheckedIn({
  assetId,
  kitId,
  checkedInAssetIds,
  expectedAssets,
}: {
  assetId: string;
  kitId: string;
  checkedInAssetIds: ReadonlySet<string>;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
}): boolean {
  const kitSlices = qtySlicesOf(expectedAssets, assetId).filter(
    (slice) => slice.kitId === kitId
  );
  if (kitSlices.length === 0) return checkedInAssetIds.has(assetId);
  return kitSlices.every((slice) => slice.remaining <= 0);
}

/**
 * Whether a scanned kit puts a member's asset id in the check-in batch.
 *
 * A quantity-tracked member goes in only when one of the kit's own slices of
 * it is in play this session: that slice's entry in `checkins` says what came
 * back. Its bare id alone would name the whole pool, and when the pool is the
 * last thing out the server completes the booking with it, logging the loose
 * slice's units as returned although nobody scanned them. Any other member
 * goes in as before.
 *
 * @param args.assetId - The member asset
 * @param args.kitId - The scanned kit
 * @param args.expectedAssets - The drawer's expected list, one entry per slice
 * @param args.activatedBookingAssetIds - Slices put in play this session
 * @returns True when the member's id belongs in the batch
 */
export function kitCoversMemberForCheckin({
  assetId,
  kitId,
  expectedAssets,
  activatedBookingAssetIds,
}: {
  assetId: string;
  kitId: string;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
  activatedBookingAssetIds: ReadonlySet<string>;
}): boolean {
  const slices = qtySlicesOf(expectedAssets, assetId);
  if (slices.length === 0) return true;
  return slices.some(
    (slice) =>
      slice.kitId === kitId &&
      activatedBookingAssetIds.has(slice.bookingAssetId)
  );
}
