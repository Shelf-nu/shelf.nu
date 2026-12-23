/**
 * The asset status filter, and status counts, under the display rule.
 *
 * An asset's status slot follows `assetDisplayState` (`@shelf/labels`): an
 * AVAILABLE asset that is out of service reads "Out of service", while an
 * asset in custody or checked out keeps its status. Filters and counts follow
 * the same rule:
 *
 * - the filter value AVAILABLE leaves out out-of-service assets;
 * - the pseudo value {@link OUT_OF_SERVICE_STATUS_FILTER} matches every
 *   out-of-service asset, whatever its status;
 * - a count by status is a partition: the "Out of service" bucket holds the
 *   AVAILABLE ones only, so the buckets still sum to the total.
 *
 * Dependency-free apart from the Prisma enum, so client components (the
 * status dropdowns) and server code read the same list.
 *
 * @see {@link file://./search.server.ts} `buildAssetStatusWhere` (simple index, pickers, mobile)
 * @see {@link file://./query.server.ts} `addEnumFilter` (advanced index)
 * @see {@link file://./enum-filter-values.ts} the values the advanced filter accepts
 */
import { AssetStatus } from "@prisma/client";

/**
 * The status filter value that lists every out-of-service asset. Not an
 * `AssetStatus`: it names the `Asset.outOfServiceAt` state, so it must never
 * reach a `status` comparison or a `::"AssetStatus"` cast.
 */
export const OUT_OF_SERVICE_STATUS_FILTER = "OUT_OF_SERVICE" as const;

/**
 * The title of a link from an "Out of service" count to the asset index. The
 * count holds the out-of-service assets nobody holds (a partition), while
 * {@link OUT_OF_SERVICE_STATUS_FILTER} lists every out-of-service asset, so
 * the link says the list can be longer than the count.
 */
export const OUT_OF_SERVICE_DRILL_DOWN_TITLE =
  "View every out-of-service asset, including those in custody or checked out";

/** A value the asset status filter accepts. */
export type AssetStatusFilterValue =
  | AssetStatus
  | typeof OUT_OF_SERVICE_STATUS_FILTER;

/** Every status filter value, in the order the dropdowns list them. */
export const ASSET_STATUS_FILTER_VALUES: readonly AssetStatusFilterValue[] = [
  ...Object.values(AssetStatus),
  OUT_OF_SERVICE_STATUS_FILTER,
];

/**
 * The status dropdown's items, value keyed by itself (the shape
 * `StatusFilter` takes in place of the bare `AssetStatus` enum).
 */
export const ASSET_STATUS_FILTER_ITEMS: Record<
  AssetStatusFilterValue,
  AssetStatusFilterValue
> = { ...AssetStatus, OUT_OF_SERVICE: OUT_OF_SERVICE_STATUS_FILTER };

/**
 * Reads a status filter param. Anything that is not a status filter value
 * (`ALL`, an empty param, advanced syntax such as `is:AVAILABLE` in a stale
 * URL) narrows nothing.
 *
 * @param raw - The `status` param as it arrived
 * @returns The value, or null when the param does not narrow the list
 */
export function parseAssetStatusFilterValue(
  raw: string | null | undefined
): AssetStatusFilterValue | null {
  return ASSET_STATUS_FILTER_VALUES.find((value) => value === raw) ?? null;
}

/** One row of a status `groupBy`, with its count read out. */
export type AssetStatusCount = { status: AssetStatus; count: number };

/**
 * Combines two status counts, one over in-service assets and one over
 * out-of-service assets, into the display-rule partition.
 * `countActiveAssetsByDisplayStatus` (`~/utils/dashboard.server`) reads both
 * sides in one query grouped by status and by `outOfServiceAt IS NOT NULL`.
 *
 * Out-of-service AVAILABLE assets count as {@link OUT_OF_SERVICE_STATUS_FILTER};
 * out-of-service assets in custody or checked out keep their status, as their
 * badge does. The four buckets sum to the two inputs' total.
 *
 * @param counts.inService - Counts per status where `outOfServiceAt` is null
 * @param counts.outOfService - Counts per status where `outOfServiceAt` is set
 * @returns A count for every status filter value, zero when none
 */
export function partitionAssetStatusCounts({
  inService,
  outOfService,
}: {
  inService: AssetStatusCount[];
  outOfService: AssetStatusCount[];
}): Record<AssetStatusFilterValue, number> {
  const counts: Record<AssetStatusFilterValue, number> = {
    AVAILABLE: 0,
    IN_CUSTODY: 0,
    CHECKED_OUT: 0,
    OUT_OF_SERVICE: 0,
  };
  for (const { status, count } of inService) counts[status] += count;
  for (const { status, count } of outOfService) {
    counts[
      status === AssetStatus.AVAILABLE ? OUT_OF_SERVICE_STATUS_FILTER : status
    ] += count;
  }
  return counts;
}
