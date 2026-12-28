/**
 * Pools on the partial check-in drawer
 *
 * A quantity-tracked asset (a pool) can sit on one booking as several
 * `BookingAsset` slices: one loose, one per kit that holds it. Each slice
 * goes out and comes back on its own, so every question the drawer asks
 * about a pool is answered by a slice, never by the pool as a whole:
 *
 * - which slice a scan of the pool lands on,
 * - whether a scanned kit still has anything of the pool to check in,
 * - whether the pool's id belongs in the check-in batch.
 *
 * A slice can be checked in only while it has units out (`out`, checked out
 * minus logged): the server refuses any claim above that. A slice with units
 * still to reconcile but nothing out holds booked units that never left.
 *
 * Individual assets have one slice, so the whole-asset answers still hold for
 * them.
 *
 * @see {@link file://./partial-checkin-drawer.tsx}
 */

import type { BookingExpectedAsset } from "~/atoms/qr-scanner";

/** A quantity-tracked slice from the drawer's expected list. */
type PoolSlice = Extract<BookingExpectedAsset, { kind: "QUANTITY_TRACKED" }>;

/** Units out per slice, keyed by `BookingAsset.id`, as the loader sends it. */
export type OutByBookingAssetId = Readonly<
  Record<string, { out: number } | undefined>
>;

/**
 * The quantity-tracked slices of one asset on the booking.
 *
 * @param expectedAssets - The drawer's expected list, one entry per slice
 * @param assetId - The asset
 * @returns Its slices, empty for an individual asset
 */
function poolSlicesOf(
  expectedAssets: ReadonlyArray<BookingExpectedAsset>,
  assetId: string
): PoolSlice[] {
  return expectedAssets.filter(
    (a): a is PoolSlice => a.kind === "QUANTITY_TRACKED" && a.id === assetId
  );
}

/** Units a slice has out, 0 when the loader sent none for it. */
function outOf(slice: PoolSlice, outByBookingAssetId: OutByBookingAssetId) {
  return outByBookingAssetId[slice.bookingAssetId]?.out ?? 0;
}

/**
 * The slice a scan of a pool's own code lands on.
 *
 * A slice with units out first, the loose one ahead of a kit's, since the
 * pool's own code names its loose units. Failing that, the first slice still
 * to reconcile, so the drawer can say why nothing can be checked in.
 *
 * @param args.assetId - The scanned pool
 * @param args.expectedAssets - The drawer's expected list, one entry per slice
 * @param args.outByBookingAssetId - Units out per slice
 * @returns The slice's `BookingAsset` id, or `undefined` when nothing is left
 */
export function resolveScannedPoolSlice({
  assetId,
  expectedAssets,
  outByBookingAssetId,
}: {
  assetId: string;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
  outByBookingAssetId: OutByBookingAssetId;
}): string | undefined {
  const slices = poolSlicesOf(expectedAssets, assetId);
  const withUnitsOut = slices.filter(
    (slice) => outOf(slice, outByBookingAssetId) > 0
  );
  const slice =
    withUnitsOut.find((s) => !s.kitId) ??
    withUnitsOut[0] ??
    slices.find((s) => s.remaining > 0);
  return slice?.bookingAssetId;
}

/**
 * Whether a kit member counts as checked in for that kit.
 *
 * A pool member is done for the kit when no slice the kit holds of it has
 * anything to check in: each is reconciled, or has nothing out. Its loose
 * slice does not count. Any other member, or a pool the kit holds no slice
 * of, falls back to the booking's whole-asset list.
 *
 * @param args.assetId - The member asset
 * @param args.kitId - The scanned kit
 * @param args.checkedInAssetIds - Assets fully checked in on the booking
 * @param args.expectedAssets - The drawer's expected list, one entry per slice
 * @param args.outByBookingAssetId - Units out per slice
 * @returns True when scanning the kit has nothing of this member to check in
 */
export function isKitMemberCheckedIn({
  assetId,
  kitId,
  checkedInAssetIds,
  expectedAssets,
  outByBookingAssetId,
}: {
  assetId: string;
  kitId: string;
  checkedInAssetIds: ReadonlySet<string>;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
  outByBookingAssetId: OutByBookingAssetId;
}): boolean {
  const kitSlices = poolSlicesOf(expectedAssets, assetId).filter(
    (slice) => slice.kitId === kitId
  );
  if (kitSlices.length === 0) return checkedInAssetIds.has(assetId);
  return kitSlices.every(
    (slice) => slice.remaining <= 0 || outOf(slice, outByBookingAssetId) <= 0
  );
}

/**
 * Whether a scanned asset's id belongs in the check-in batch.
 *
 * A pool goes in only through a slice in play this session: that slice's
 * entry in `checkins` says what came back. Its bare id alone would name the
 * whole pool, and the server would return units of slices nobody picked,
 * completing the booking with them when the pool is the last thing out. A
 * scanned kit puts a pool in only through the kit's own slices. Any other
 * asset goes in as before.
 *
 * @param args.assetId - The scanned asset, or a member of a scanned kit
 * @param args.kitId - The scanned kit, for a kit member; omit for a loose scan
 * @param args.expectedAssets - The drawer's expected list, one entry per slice
 * @param args.activatedBookingAssetIds - Slices put in play this session
 * @returns True when the asset's id belongs in the batch
 */
export function isInCheckinBatch({
  assetId,
  kitId,
  expectedAssets,
  activatedBookingAssetIds,
}: {
  assetId: string;
  kitId?: string;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
  activatedBookingAssetIds: ReadonlySet<string>;
}): boolean {
  const slices = poolSlicesOf(expectedAssets, assetId);
  if (slices.length === 0) return true;
  return slices.some(
    (slice) =>
      (kitId === undefined || slice.kitId === kitId) &&
      activatedBookingAssetIds.has(slice.bookingAssetId)
  );
}

/**
 * Whether a pool slice can be checked in at all: it has units out.
 *
 * A slice still to reconcile with nothing out holds booked units that never
 * left, so the drawer offers it no check-in action.
 *
 * @param slice - The slice
 * @param outByBookingAssetId - Units out per slice
 * @returns True when the slice has units out
 */
export function hasUnitsOut(
  slice: Pick<PoolSlice, "bookingAssetId">,
  outByBookingAssetId: OutByBookingAssetId
): boolean {
  return (outByBookingAssetId[slice.bookingAssetId]?.out ?? 0) > 0;
}

/**
 * Scanned pools that have nothing to check in although units are still
 * booked: every unit they sent is back, and the rest never left.
 *
 * Only pools on the booking, not already fully checked in, and not already
 * reported as never checked out: those rows have their own blockers.
 *
 * @param args.scannedAssetIds - Assets scanned this session
 * @param args.bookingAssetIds - Assets on the booking
 * @param args.checkedInAssetIds - Assets fully checked in on the booking
 * @param args.neverCheckedOutAssetIds - Assets the drawer already reports as
 *   never checked out
 * @param args.outByAssetId - Units out per asset, summed over its slices
 * @returns The pools' asset ids
 */
export function poolIdsWithNothingOut({
  scannedAssetIds,
  bookingAssetIds,
  checkedInAssetIds,
  neverCheckedOutAssetIds,
  outByAssetId,
}: {
  scannedAssetIds: ReadonlyArray<string>;
  bookingAssetIds: ReadonlySet<string>;
  checkedInAssetIds: ReadonlySet<string>;
  neverCheckedOutAssetIds: ReadonlySet<string>;
  outByAssetId: Readonly<Record<string, { out: number } | undefined>>;
}): string[] {
  return [
    ...new Set(
      scannedAssetIds.filter((assetId) => {
        const pool = outByAssetId[assetId];
        return (
          pool !== undefined &&
          pool.out <= 0 &&
          bookingAssetIds.has(assetId) &&
          !checkedInAssetIds.has(assetId) &&
          !neverCheckedOutAssetIds.has(assetId)
        );
      })
    ),
  ];
}

/**
 * Whether a kit member is on the booking for that kit.
 *
 * A pool member is, only through a slice the kit holds of it: a pool booked
 * loose, or through another kit, gives the scanned kit nothing to check in.
 * Any other member is on the booking when its asset is.
 *
 * @param args.assetId - The member asset
 * @param args.kitId - The scanned kit
 * @param args.bookingAssetIds - Assets on the booking
 * @param args.expectedAssets - The drawer's expected list, one entry per slice
 * @returns True when scanning the kit reaches this member on the booking
 */
export function isKitMemberOnBooking({
  assetId,
  kitId,
  bookingAssetIds,
  expectedAssets,
}: {
  assetId: string;
  kitId: string;
  bookingAssetIds: ReadonlySet<string>;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
}): boolean {
  const slices = poolSlicesOf(expectedAssets, assetId);
  if (slices.length === 0) return bookingAssetIds.has(assetId);
  return slices.some((slice) => slice.kitId === kitId);
}
