/**
 * Which rows the booking asset picker disables.
 *
 * A disabled row cannot be ticked or unticked: the picker's row click returns
 * before it changes the selection. Every reason here is a reason the write
 * path refuses to ADD the asset to this booking. An out-of-service asset the
 * booking already holds is not disabled, so it can still be taken off.
 *
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-assets.tsx} the picker
 * @see {@link file://./model-headroom.ts} the per-model cap passed in as `blockedByHeadroom`
 */
import type { AssetType } from "@prisma/client";
import { isOutOfService } from "@shelf/labels";
import { isQuantityTracked } from "~/modules/asset/utils";

/** The fields of a picker row the rule reads. */
export type PickerAssetRow = {
  id: string;
  type: AssetType | string;
  archivedAt: Date | string | null;
  outOfServiceAt?: Date | string | null;
  availableToBook: boolean;
  assetKits: unknown[];
  modelReservedElsewhere?: boolean;
};

/**
 * The rows to disable among `rows`.
 *
 * Quantity-tracked rows are never disabled: they support partial
 * reservations, so the quantity picker must stay reachable.
 *
 * @param args.rows - The rows rendered right now
 * @param args.alreadyOnBookingIds - Ids the booking already holds
 * @param args.blockedByHeadroom - Ids whose model has no room left, from
 *   `assetIdsBlockedByModelHeadroom`
 * @returns The rows to disable, in `rows` order
 */
export function assetPickerDisabledRows<T extends PickerAssetRow>({
  rows,
  alreadyOnBookingIds,
  blockedByHeadroom,
}: {
  rows: T[];
  alreadyOnBookingIds: ReadonlySet<string>;
  blockedByHeadroom: ReadonlySet<string>;
}): T[] {
  return rows.filter((asset) => {
    if (isQuantityTracked(asset)) return false;

    return (
      // An out-of-service row stays listed, labelled by `AvailabilityLabel`,
      // and cannot be picked: the server refuses adding it. One the booking
      // already holds stays enabled, so it can still be taken off.
      (!asset.archivedAt &&
        isOutOfService(asset) &&
        !alreadyOnBookingIds.has(asset.id)) ||
      !asset.availableToBook ||
      asset.assetKits.length > 0 ||
      Boolean(asset.modelReservedElsewhere) ||
      blockedByHeadroom.has(asset.id)
    );
  });
}
