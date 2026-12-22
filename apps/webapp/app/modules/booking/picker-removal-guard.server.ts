/**
 * Picker Removal Guard (server)
 *
 * Reads the slices a booking picker's save would delete and refuses the save
 * when any of them is checked out on the booking.
 *
 * The pickers call it before their first write, so a refused save adds
 * nothing either. `removeAssets` applies the same rule again under the booking
 * lock (`refuseOutSlices`), so a check-out that lands between this read and
 * the delete is refused too.
 *
 * @see {@link file://./picker-removal-guard.ts} the rule and its message
 */
import { db } from "~/database/db.server";
import type { AdditionalData } from "~/utils/error";
import { isLikeShelfError, ShelfError } from "~/utils/error";
import type { PickerRemovalSlice } from "./picker-removal-guard";
import { describePickerRemovalBlock } from "./picker-removal-guard";

/**
 * Throws a 400 naming the slices that are out, when any is.
 *
 * @param slices - The slices a save would delete
 * @param additionalData - Context for the error
 * @throws {ShelfError} 400 naming the checked-out items
 */
export function assertNoOutSlice(
  slices: PickerRemovalSlice[],
  additionalData: AdditionalData
): void {
  const message = describePickerRemovalBlock(slices);
  if (message) {
    throw new ShelfError({
      cause: null,
      status: 400,
      label: "Booking",
      message,
      additionalData,
      shouldBeCaptured: false,
    });
  }
}

/**
 * Throws when the picker's save would remove a slice that is out.
 *
 * Reads the rows `removeAssets` deletes for each picker. Manage assets lists
 * and removes standalone rows only (it passes `standaloneAssetIds`), so the
 * standalone slice (`assetKitId` null) of each of `assetIds` goes and a
 * kit-driven slice of the same asset stays. Manage kits passes `kitIds`, so
 * the slices booked through the kits' current memberships (`assetKitId`) go.
 *
 * @param args.bookingId - The booking being saved
 * @param args.organizationId - The caller's workspace; rows outside it are not read
 * @param args.assetIds - Assets whose standalone slice the save removes
 * @param args.kitIds - Kits the save removes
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

  const kitMembershipIds =
    kitIds.length > 0
      ? (
          await db.assetKit.findMany({
            where: { kitId: { in: kitIds }, organizationId },
            select: { id: true },
          })
        ).map((membership) => membership.id)
      : [];
  if (assetIds.length === 0 && kitMembershipIds.length === 0) return;

  const slices = await db.bookingAsset.findMany({
    where: {
      bookingId,
      booking: { organizationId },
      OR: [
        ...(assetIds.length > 0
          ? [{ assetId: { in: assetIds }, assetKitId: null }]
          : []),
        ...(kitMembershipIds.length > 0
          ? [{ assetKitId: { in: kitMembershipIds } }]
          : []),
      ],
    },
    select: {
      checkedOutAt: true,
      checkedInAt: true,
      asset: { select: { title: true } },
    },
  });

  assertNoOutSlice(slices, { bookingId, assetIds, kitIds });
}

/**
 * The error a picker save throws when its removal is refused after its other
 * changes were written.
 *
 * The pickers write additions and quantity changes before the removal, which
 * re-checks under the booking lock (`refuseOutSlices`). A check-out landing in
 * between makes the removal refuse while the rest of the save stays. The
 * refusal then says so, so the footer does not read as if nothing happened.
 *
 * @param cause - What the removal threw
 * @param savedChanges - Whether the save wrote anything before the removal
 * @returns `cause` unchanged, or for a refusal (a 400) after saved changes, the
 *   same refusal whose message adds that the other changes were saved
 */
export function refusalAfterSavedChanges(
  cause: unknown,
  savedChanges: boolean
): unknown {
  if (!savedChanges || !isLikeShelfError(cause) || cause.status !== 400) {
    return cause;
  }
  return new ShelfError({
    cause,
    status: 400,
    label: cause.label,
    title: cause.title,
    message: `${cause.message} The other changes in this save were saved.`,
    additionalData: cause.additionalData,
    shouldBeCaptured: false,
  });
}
