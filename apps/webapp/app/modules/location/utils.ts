import type { Location } from "@prisma/client";
import { unitsPlacedOnce } from "~/modules/asset/placed-units";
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

/** One `AssetLocation` row of an asset, at any location. */
type AssetPlacement = {
  locationId: string;
  quantity: number | null;
  /** Set on a kit-driven row, null on a row placed by hand. */
  assetKitId: string | null;
};

/**
 * Units of one asset that a location holds, for per-location value and
 * counts.
 *
 * A pool is placed by hand and through kits, and each of the two is bounded
 * by `Asset.quantity` on its own, so a hand placement and a kit slice at one
 * location can be the same physical units. They are counted once, by the rule
 * the audit baseline and the asset overview use (`unitsPlacedOnce`): of a
 * pool of 10 with 8 by hand at Warehouse, 2 by hand at Van and a 2-unit kit
 * at Van, Van holds 2. The rule needs the asset's rows at every location,
 * because rows elsewhere decide how many units the two share here.
 *
 * `getLocationTotalValuation`, the distribution report and the location's
 * asset list all read this function; none carries its own copy of the rule.
 *
 * @param args.stock - `Asset.quantity`; null for INDIVIDUAL assets, which count as 1
 * @param args.placements - Every placement row of the asset, at any location
 * @param args.locationId - The location to count
 * @returns The units at that location, never more than the stock
 */
export function getUnitsAtLocation({
  stock,
  placements,
  locationId,
}: {
  stock: number | null;
  placements: AssetPlacement[];
  locationId: string;
}): number {
  if (stock === null) {
    const placedHere = placements
      .filter((row) => row.locationId === locationId)
      .reduce((sum, row) => sum + (row.quantity ?? 0), 0);
    return Math.min(1, placedHere);
  }
  return Math.min(
    stock,
    unitsPlacedOnce({
      placements: placements.map((row) => ({
        locationId: row.locationId,
        assetKitId: row.assetKitId,
        quantity: row.quantity ?? 0,
      })),
      pool: stock,
      locationIds: new Set([locationId]),
    })
  );
}

/**
 * Units of a quantity-tracked asset that one location holds: the "N units at
 * this location" a location page prints.
 *
 * Follows {@link getUnitsAtLocation}. A pool with no quantity recorded has
 * nothing to measure shared units against, so its rows at the location are
 * added up as they are (it is not an individual asset, which is what a null
 * stock means to `getUnitsAtLocation`).
 *
 * @param args.quantity - `Asset.quantity`, the pool's total
 * @param args.placements - Every placement row of the asset, at any location
 * @param args.locationId - The location being viewed
 * @returns The units at that location
 */
export function getPoolUnitsAtLocation({
  quantity,
  placements,
  locationId,
}: {
  quantity: number | null;
  placements: AssetPlacement[];
  locationId: string;
}): number {
  if (quantity === null) {
    return placements
      .filter((row) => row.locationId === locationId)
      .reduce((sum, row) => sum + (row.quantity ?? 0), 0);
  }
  return getUnitsAtLocation({ stock: quantity, placements, locationId });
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
 * kit's units may be among the hand-placed ones, and `total` counts those
 * once (see {@link getPoolUnitsAtLocation}). `countsSharedUnitsOnce` says
 * when that happened, so the reader of the breakdown can be told why.
 *
 * @param args.unitsAtLocation - The asset's units here, from
 *   {@link getPoolUnitsAtLocation} over its rows at every location
 * @param args.assetLocations - The asset's placement rows; rows at other
 *   locations are ignored
 * @param args.locationId - The location being viewed
 * @returns The total, the hand-placed units, one entry per kit (a kit with
 *   several rows is added up), and whether the parts add up to more than it
 */
export function getPlacementBreakdownAtLocation({
  unitsAtLocation,
  assetLocations,
  locationId,
}: {
  unitsAtLocation: number;
  assetLocations: PlacementRow[];
  locationId: string | undefined;
}): {
  total: number;
  placedByHand: number;
  kits: { kit: { id: string; name: string }; quantity: number }[];
  countsSharedUnitsOnce: boolean;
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
  const recorded =
    placedByHand + kits.reduce((sum, entry) => sum + entry.quantity, 0);
  return {
    total: unitsAtLocation,
    placedByHand,
    kits,
    countsSharedUnitsOnce: recorded > unitsAtLocation,
  };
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
