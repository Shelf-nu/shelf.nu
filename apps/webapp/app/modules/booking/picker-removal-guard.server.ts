/**
 * Picker Removal Guard (server)
 *
 * Reads the slices a booking picker's save would delete and refuses the save
 * when any of them is checked out on the booking.
 *
 * @see {@link file://./picker-removal-guard.ts} the rule and its message
 */
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import { describePickerRemovalBlock } from "./picker-removal-guard";

/**
 * Throws when the picker's save would remove a slice that is out.
 *
 * Manage assets removes standalone slices (`assetKitId` null) of
 * `assetIds`; Manage kits removes the slices booked under `kitIds`. Pass the
 * set the route is about to hand to `removeAssets`.
 *
 * @param args.bookingId - The booking being saved
 * @param args.organizationId - The caller's workspace; slices outside it are not read
 * @param args.assetIds - Assets whose standalone slice the save removes
 * @param args.kitIds - Kits whose slices the save removes
 * @throws {ShelfError} 400 naming the checked-out items
 */
export async function assertPickerRemovalKeepsOutSlices({
  bookingId,
  organizationId,
  assetIds = [],
  kitIds = [],
}: {
  bookingId: string;
  organizationId: string;
  assetIds?: string[];
  kitIds?: string[];
}): Promise<void> {
  if (assetIds.length === 0 && kitIds.length === 0) return;

  const slices = await db.bookingAsset.findMany({
    where: {
      bookingId,
      booking: { organizationId },
      OR: [
        ...(assetIds.length > 0
          ? [{ assetId: { in: assetIds }, assetKitId: null }]
          : []),
        ...(kitIds.length > 0 ? [{ sourceKitId: { in: kitIds } }] : []),
      ],
    },
    select: {
      checkedOutAt: true,
      checkedInAt: true,
      asset: { select: { title: true } },
    },
  });

  const message = describePickerRemovalBlock(slices);
  if (message) {
    throw new ShelfError({
      cause: null,
      status: 400,
      label: "Booking",
      message,
      additionalData: { bookingId, assetIds, kitIds },
      shouldBeCaptured: false,
    });
  }
}
