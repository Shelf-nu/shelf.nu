/**
 * Placement guard for asset location writes.
 *
 * A location write without a per-location quantity replaces every manual
 * placement of an asset with at most one. This module holds the rule that
 * keeps that replace from silently merging a quantity-tracked pool placed at
 * several locations. Kept apart from `service.server.ts` so routes that write
 * placements themselves (the mobile update-location route) can use it
 * without loading the whole asset service.
 *
 * @see {@link file://./service.server.ts} `updateAsset`
 * @see {@link file://./../../routes/api+/mobile+/asset.update-location.ts}
 */
import { AssetType } from "@prisma/client";
import { ShelfError } from "~/utils/error";

/**
 * Refuses a location change that would move every placed unit of a
 * quantity-tracked pool to one location without the caller asking for it.
 *
 * A location write without a per-location quantity deletes every manual
 * placement and creates at most one, so a pool placed at several locations
 * would be merged into one (or, when the location is cleared, unplaced).
 * Callers run it only for requests that send no explicit quantity: a request
 * that names the units to place (the asset-overview "Update location" dialog,
 * the mobile update-location call with `quantity`) asked for the merge.
 * Run it before the write and again under the asset lock, since a placement
 * can be added in between.
 *
 * @param params.assetId - The asset being edited
 * @param params.type - The asset's type; only QUANTITY_TRACKED can be refused
 * @param params.manualPlacementCount - Its placements with `assetKitId` null
 * @param params.clearsLocation - True when the request clears the location
 * @throws {ShelfError} 400 when a quantity-tracked asset has more than one
 *   manual placement
 */
export function assertLocationChangeKeepsPlacements({
  assetId,
  type,
  manualPlacementCount,
  clearsLocation,
}: {
  assetId: string;
  type: AssetType;
  manualPlacementCount: number;
  clearsLocation: boolean;
}): void {
  if (type !== AssetType.QUANTITY_TRACKED || manualPlacementCount <= 1) {
    return;
  }

  throw new ShelfError({
    cause: null,
    title: "Asset is placed at multiple locations",
    message: clearsLocation
      ? `This asset is placed at ${manualPlacementCount} locations. Clearing its location here would remove every placement. Use the manage placements dialog to move units between locations instead.`
      : `This asset is placed at ${manualPlacementCount} locations. Changing its location here would move every placed unit to the new location. Use the manage placements dialog to move units between locations instead.`,
    additionalData: { assetId, manualPlacementCount },
    label: "Assets",
    status: 400,
    shouldBeCaptured: false,
  });
}
