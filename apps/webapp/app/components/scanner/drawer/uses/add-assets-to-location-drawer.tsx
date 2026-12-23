import type { CSSProperties } from "react";
import type { Prisma } from "@prisma/client";
import { useAtomValue, useSetAtom } from "jotai";
import { useLoaderData } from "react-router";
import { z } from "zod";
import {
  clearScannedItemsAtom,
  removeScannedItemAtom,
  scannedAssetQuantitiesAtom,
  scannedItemsAtom,
  scannedItemIdsAtom,
  removeScannedItemsByAssetIdAtom,
  removeMultipleScannedItemsAtom,
} from "~/atoms/qr-scanner";
import { Button } from "~/components/shared/button";
import { getPrimaryLocation, isQuantityTracked } from "~/modules/asset/utils";
import type { LoaderData } from "~/routes/_layout+/locations.$locationId.scan-assets-kits";
import type {
  AssetFromQr,
  KitFromQr,
} from "~/routes/api+/get-scanned-item.$qrId";
import { tw } from "~/utils/tw";
import { MAX_LIST_ITEMS } from "~/utils/zod";
import {
  createAvailabilityLabels,
  assetLabelPresets,
} from "../availability-label-factory";
import { createBlockers } from "../blockers-factory";
import ConfigurableDrawer from "../configurable-drawer";
import { GenericItemRow, DefaultLoadingState } from "../generic-item-row";
import { ScannedAssetQuantityInput } from "../scanned-asset-quantity-input";
import { buildAddToLocationBlockers } from "./location-scan-blockers";
import { isOutOfServiceNotArchived } from "./scan-blocker-helpers";

// Export the schema so it can be reused
export const addScannedAssetsOrKitsToLocationSchema = z.object({
  assetIds: z.array(z.string()).max(MAX_LIST_ITEMS).optional().default([]),
  kitIds: z.array(z.string()).max(MAX_LIST_ITEMS).optional().default([]),
  /**
   * JSON-encoded `Record<assetId, quantity>` mirroring the location
   * picker's wire format. Empty / missing entries fall back to the
   * full-pool default inside `updateLocationAssets` (legacy behaviour).
   * Validation lives server-side — the route parses this with the
   * shared `AssetQuantitiesSchema`.
   */
  assetQuantities: z.string().optional().default("{}"),
});

/**
 * A scanned asset with its placement. Location is reached through the
 * `AssetLocation` pivot, which `ASSET_INCLUDE` always selects (`id`, `name`).
 */
type AssetFromQrWithLocation = AssetFromQr & {
  assetLocations: {
    location: {
      id: string;
      name: string;
    };
  }[];
};

/**
 * Drawer component for managing scanned assets/kits to be added to bookings
 */
export default function AddAssetsKitsToLocationDrawer({
  className,
  style,
  isLoading,
  defaultExpanded = false,
}: {
  className?: string;
  style?: CSSProperties;
  isLoading?: boolean;
  defaultExpanded?: boolean;
}) {
  const { location } = useLoaderData<LoaderData>();
  // Get the scanned items from jotai
  const items = useAtomValue(scannedItemsAtom);
  const clearList = useSetAtom(clearScannedItemsAtom);
  const removeItem = useSetAtom(removeScannedItemAtom);
  const removeAssetsFromList = useSetAtom(removeScannedItemsByAssetIdAtom);
  const removeItemsFromList = useSetAtom(removeMultipleScannedItemsAtom);

  // Get asset IDs efficiently using the atom
  const { assetIds } = useAtomValue(scannedItemIdsAtom);

  const kits = Object.values(items)
    .filter((item) => !!item && item.type === "kit")
    .map((item) => item?.data as KitFromQr);

  // List of asset IDs for the form
  const assetIdsForLocation = Array.from(new Set([...assetIds]));
  const kitIdsForLocation = Array.from(new Set([...kits.map((k) => k.id)]));

  // Per-asset qty for QUANTITY_TRACKED scans. Stringify into the
  // hidden `assetQuantities` field so the route action can parse it
  // with the same schema the manage-assets picker uses. Entries for
  // unknown / removed assets are silently ignored server-side.
  const assetQuantities = useAtomValue(scannedAssetQuantitiesAtom);
  const assetQuantitiesJson = JSON.stringify(
    Object.fromEntries(
      Object.entries(assetQuantities).filter(([assetId]) =>
        assetIdsForLocation.includes(assetId)
      )
    )
  );

  // The loader includes `asset` on each pivot row; re-narrowed here because
  // `useLoaderData` loses the precise include shape through `getLocation`'s
  // widened `LocationInclude` arg.
  const pivotRows = location.assetLocations as Array<{
    asset: { id: string };
  }>;
  const { blockerConfigs } = buildAddToLocationBlockers({
    items,
    locationAssetIds: new Set(pivotRows.map((al) => al.asset.id)),
    locationKitIds: new Set(location.kits.map((k) => k.id)),
    removeAssetsFromList,
    removeItemsFromList,
  });

  // Create blockers component
  const [hasBlockers, Blockers] = createBlockers({
    blockerConfigs,
  });

  // Render item row
  const renderItemRow = (qrId: string, item: any) => (
    <GenericItemRow
      key={qrId}
      qrId={qrId}
      item={item}
      onRemove={removeItem}
      renderLoading={(qrId, error) => (
        <DefaultLoadingState qrId={qrId} error={error} />
      )}
      renderItem={(data) => {
        if (item?.type === "asset") {
          return (
            <AssetRow
              asset={data as AssetFromQrWithLocation}
              location={location}
            />
          );
        } else if (item?.type === "kit") {
          return <KitRow kit={data as KitFromQr} location={location} />;
        }
        return null;
      }}
      // Tell the API which destination this drawer is feeding so it
      // can compute the strict-available pool and attach
      // `pickerMeta.maxAllowed` to the asset response — matches the
      // manage-assets picker's "· X available" UX.
      searchParams={{
        pickerContext: JSON.stringify({
          type: "location",
          id: location.id,
        }),
      }}
    />
  );

  return (
    <ConfigurableDrawer
      savedCheck={{
        to: `/locations/${location.id}`,
        label: "Open the location",
      }}
      schema={addScannedAssetsOrKitsToLocationSchema}
      /**
       * Add-only submission: the scanned asset ids, scanned kit ids and
       * per-asset quantities. Nothing already at the location is sent, and the
       * scan action passes empty removal lists, so a scan never takes anything
       * out of the location.
       */
      formData={{
        assetIds: assetIdsForLocation,
        kitIds: kitIdsForLocation,
        assetQuantities: assetQuantitiesJson,
      }}
      items={items}
      onClearItems={clearList}
      title="Items scanned"
      isLoading={isLoading}
      renderItem={renderItemRow}
      Blockers={Blockers}
      disableSubmit={hasBlockers}
      defaultExpanded={defaultExpanded}
      className={className}
      style={style}
      formName="AddScannedAssetsOrKitsToLocation"
    />
  );
}

// Implement item renderers
export function AssetRow({
  asset,
  location,
}: {
  asset: AssetFromQrWithLocation;
  // Use a structural shape rather than `Pick<LocationGetPayload<...>>` so
  // the drawer accepts any caller whose `location` carries the required
  // fields, regardless of whatever extra relations the caller includes.
  location: {
    id: string;
    assetLocations: { asset: { id: string } }[];
  };
}) {
  const primaryLocation = getPrimaryLocation(asset);

  // Use a combination of standard presets and custom configurations
  const availabilityConfigs = [
    assetLabelPresets.archived(!!asset.archivedAt),
    // Moving stays open: the label informs and blocks nothing.
    assetLabelPresets.outOfService(isOutOfServiceNotArchived(asset), "moving"),
    // Custom preset for "already in this kit"
    {
      condition: location.assetLocations.some(
        (al) => al?.asset?.id === asset.id
      ),
      badgeText: "Already added to this location",
      tooltipTitle: "Asset is part of location",
      tooltipContent: "This asset is already added to the current location.",
      priority: 70,
    },
    {
      condition: !!primaryLocation && primaryLocation.id !== location.id,
      badgeText: "Part of another location",
      tooltipTitle: "Asset is part of another location",
      tooltipContent: (
        <>
          This asset is currently part of another kit
          {primaryLocation ? (
            <>
              :{" "}
              <Button
                to={`/locations/${primaryLocation.id}`}
                target="_blank"
                variant="link-gray"
                className={"text-xs"}
              >
                {primaryLocation.name}
              </Button>
              <br />
            </>
          ) : undefined}
          You will still be able to add this asset to replace it's current
          location.
        </>
      ),
      priority: 70,
    },
  ];

  // Create the availability labels component
  const [, AssetAvailabilityLabels] = createAvailabilityLabels(
    availabilityConfigs,
    { maxLabels: 5 }
  );

  const qtyTracked = isQuantityTracked(asset) && asset.quantity != null;
  // `pickerMeta` is attached server-side when the drawer passes
  // `pickerContext` to the scanner API. Fall back to the asset's
  // total quantity when missing (e.g. a barcode scan against an
  // older asset payload).
  const pickerMeta = qtyTracked ? asset.pickerMeta ?? null : null;
  const totalQty = qtyTracked ? (asset.quantity as number) : 0;
  const maxAllowed = pickerMeta?.maxAllowed ?? totalQty;

  return (
    <div className="flex w-full items-start justify-between gap-3">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="word-break whitespace-break-spaces font-medium">
          {asset.title}
          {qtyTracked ? (
            <span className="ml-2 text-xs font-normal text-gray-500">
              · {totalQty} {asset.unitOfMeasure || "units"}
              {/* Surface the strict-available pool when smaller than
                  the total — mirrors the manage-assets picker. */}
              {pickerMeta && pickerMeta.maxAllowed < totalQty ? (
                <span className="ml-1 text-warning-700">
                  · {pickerMeta.maxAllowed} available
                </span>
              ) : null}
            </span>
          ) : null}
        </p>

        <div className="flex flex-wrap items-center gap-1">
          <span
            className={tw(
              "inline-block bg-gray-50 px-[6px] py-[2px]",
              "rounded-md border border-gray-200",
              "text-xs text-gray-700"
            )}
          >
            asset
          </span>
          <AssetAvailabilityLabels />
        </div>
      </div>

      {qtyTracked && maxAllowed > 0 ? (
        <ScannedAssetQuantityInput
          assetId={asset.id}
          max={maxAllowed}
          unit={asset.unitOfMeasure || "units"}
        />
      ) : null}
    </div>
  );
}

export function KitRow({
  kit,
  location,
}: {
  kit: KitFromQr;
  location: Pick<
    Prisma.LocationGetPayload<{
      include: {
        kits: { select: { id: true } };
      };
    }>,
    "id" | "kits"
  >;
}) {
  // Use a combination of standard presets and custom configurations
  const availabilityConfigs = [
    // Custom preset for "already in this kit"
    {
      condition: location.kits.some((a: any) => a?.id === kit.id),
      badgeText: "Already added to this location",
      tooltipTitle: "Kit is part of location",
      tooltipContent: "This kit is already added to the current location.",
      priority: 70,
    },
    {
      condition: !!kit.locationId && kit.locationId !== location.id,
      badgeText: "Part of another location",
      tooltipTitle: "Kit is part of another location",
      tooltipContent: (
        <>
          This kit is currently part of another location
          {kit?.location ? (
            <>
              :{" "}
              <Button
                to={`/locations/${kit.location.id}`}
                target="_blank"
                variant="link-gray"
                className={"text-xs"}
              >
                {kit.location.name}
              </Button>
              <br />
            </>
          ) : undefined}
          You will still be able to add this kit to replace it's current
          location.
        </>
      ),
      priority: 70,
    },
  ];

  // Create the availability labels component
  const [, KitAvailabilityLabels] = createAvailabilityLabels(
    availabilityConfigs,
    { maxLabels: 5 }
  );

  return (
    <div className="flex flex-col gap-1">
      <p className="word-break whitespace-break-spaces font-medium">
        {kit.name}{" "}
        <span className="text-[12px] font-normal text-gray-700">
          ({kit._count.assetKits} assets)
        </span>
      </p>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className={tw(
            "inline-block bg-gray-50 px-[6px] py-[2px]",
            "rounded-md border border-gray-200",
            "text-xs text-gray-700"
          )}
        >
          kit
        </span>
        <KitAvailabilityLabels />
      </div>
    </div>
  );
}
