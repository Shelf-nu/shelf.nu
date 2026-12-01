import type { Location } from "@prisma/client";
import {
  wrapKitsWithDataForNote,
  wrapLinkForNote,
} from "~/utils/markdoc-wrappers";

/**
 * Sort options exposed by the locations index <SortBy> dropdown.
 * Keys are valid sort fields; "assets" sorts by related-asset count.
 * Order here is the display order; "createdAt" is the default.
 *
 * Lives in this client-safe module (not service.server.ts) so the route's
 * client component can import it without pulling server-only code into the
 * browser bundle. The service imports it from here for its sort-field guard.
 */
export const LOCATION_SORTING_OPTIONS = {
  createdAt: "Date created",
  name: "Name",
  assets: "Number of assets",
} as const;

/**
 * Units of one asset that a location holds, for per-location value and
 * counts.
 *
 * An asset can have several `AssetLocation` rows at one location: at most one
 * manual row plus one kit-driven row per kit slice. The Location and Kit
 * axes describe the same physical units (each is capped at `Asset.quantity`
 * on its own), so a pool of 100 placed by hand here that also has a 50-unit
 * kit slice here still holds 100 units, not 150. The rows are summed and
 * capped at the stock.
 *
 * `getLocationTotalValuation` applies the same rule in SQL
 * (`LEAST(COALESCE(a.quantity, 1), SUM(al.quantity))`); keep the two in step.
 *
 * @param stock - `Asset.quantity`; null for INDIVIDUAL assets, which count as 1
 * @param placedQuantities - `AssetLocation.quantity` of every row for this asset at this location
 * @returns The units at this location, never more than the stock
 */
export function getUnitsAtLocation({
  stock,
  placedQuantities,
}: {
  stock: number | null;
  placedQuantities: number[];
}): number {
  const placed = placedQuantities.reduce((sum, quantity) => sum + quantity, 0);
  return Math.min(stock ?? 1, placed);
}

/**
 * Units of a quantity-tracked asset that one location holds, from the asset's
 * placement rows: the "N units at this location" a location page prints.
 *
 * Only the rows at `locationId` count, and they follow
 * {@link getUnitsAtLocation}: summed, never more than the pool. A pool with no
 * quantity recorded has nothing to cap against, so its placed units are shown
 * as they are (it is not an individual asset, which is what a null stock
 * means to `getUnitsAtLocation`).
 *
 * @param args.quantity - `Asset.quantity`, the pool's total
 * @param args.assetLocations - The asset's placement rows, at any location
 * @param args.locationId - The location being viewed
 * @returns The units at that location
 */
export function getPoolUnitsAtLocation({
  quantity,
  assetLocations,
  locationId,
}: {
  quantity: number | null;
  assetLocations: { locationId: string; quantity: number | null }[];
  locationId: string | undefined;
}): number {
  const placedQuantities = assetLocations
    .filter((row) => row.locationId === locationId)
    .map((row) => row.quantity ?? 0);
  if (quantity == null) {
    return placedQuantities.reduce((sum, placed) => sum + placed, 0);
  }
  return getUnitsAtLocation({ stock: quantity, placedQuantities });
}

/** One placement row of an asset, as a location page loads it. */
type PlacementRow = {
  locationId: string;
  quantity: number | null;
  /** The kit whose location put the units here; null for a row placed by hand. */
  assetKit?: { kit: { id: string; name: string } } | null;
};

/**
 * How a quantity-tracked asset's units at one location break down: the units
 * placed there by hand, and the units there through each kit.
 *
 * The parts are what is recorded, so they can add up to more than `total`: a
 * kit's units may be among the hand-placed ones, and `total` is capped at the
 * pool (see {@link getPoolUnitsAtLocation}). `exceedsPool` says when that
 * happened, so the reader of the breakdown can be told why.
 *
 * @param args.quantity - `Asset.quantity`, the pool's total
 * @param args.assetLocations - The asset's placement rows, at any location
 * @param args.locationId - The location being viewed
 * @returns The capped total, the hand-placed units, one entry per kit (a
 *   kit with several rows is added up), and whether the parts pass the pool
 */
export function getPlacementBreakdownAtLocation({
  quantity,
  assetLocations,
  locationId,
}: {
  quantity: number | null;
  assetLocations: PlacementRow[];
  locationId: string | undefined;
}): {
  total: number;
  placedByHand: number;
  kits: { kit: { id: string; name: string }; quantity: number }[];
  exceedsPool: boolean;
} {
  let placedByHand = 0;
  const kitsById = new Map<
    string,
    { kit: { id: string; name: string }; quantity: number }
  >();
  for (const row of assetLocations) {
    if (row.locationId !== locationId) continue;
    const units = row.quantity ?? 0;
    const kit = row.assetKit?.kit;
    if (!kit) {
      placedByHand += units;
      continue;
    }
    const existing = kitsById.get(kit.id);
    kitsById.set(kit.id, {
      kit,
      quantity: (existing?.quantity ?? 0) + units,
    });
  }
  const kits = Array.from(kitsById.values());
  const total = getPoolUnitsAtLocation({
    quantity,
    assetLocations,
    locationId,
  });
  const recorded =
    placedByHand + kits.reduce((sum, entry) => sum + entry.quantity, 0);
  return { total, placedByHand, kits, exceedsPool: recorded > total };
}

/** Helper to safely display a value, showing a dash if empty */
export function safeDisplay(value?: string | null) {
  return value?.trim() || "—";
}

/** Formats a location as a markdoc link for activity notes */
export function formatLocationLink(location: Pick<Location, "id" | "name">) {
  const name = safeDisplay(location.name);
  return wrapLinkForNote(`/locations/${location.id}`, name);
}

/** Builds a formatted list of kits for activity notes */
export function buildKitListMarkup(
  kits: Array<{ id: string; name: string }>,
  action: "added" | "removed"
) {
  const sanitized = kits.map((k) => ({
    id: k.id,
    name: safeDisplay(k.name),
  }));
  return wrapKitsWithDataForNote(sanitized, action);
}
