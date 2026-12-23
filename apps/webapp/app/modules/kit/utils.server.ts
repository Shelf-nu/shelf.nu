import { AssetType, KitStatus } from "@prisma/client";
import type { Kit, Prisma } from "@prisma/client";
import type { AllowedCustodianFilterIds } from "~/modules/asset/utils.server";
import { applyCustodianAllowList } from "~/modules/asset/utils.server";
import { OUT_OF_SERVICE_KIT_MEMBER } from "./out-of-service-members";
import {
  KIT_OUT_OF_SERVICE_STATUS_FILTER,
  parseKitStatusFilterValue,
} from "./status-filter";
import type { KitStatusFilterValue } from "./status-filter";

/**
 * Status fragment shared by the web kit lists and by the "select all"
 * expansion over them.
 *
 * Filters follow the display rule (`status-filter.ts`): AVAILABLE leaves out
 * kits with an out-of-service member, and `OUT_OF_SERVICE` matches every kit
 * with one, whatever its status. Archived members never mark a kit, as on its
 * badge.
 *
 * The AVAILABLE and `OUT_OF_SERVICE` forms carry an `assetKits` filter, so a
 * caller with an `assetKits` condition of its own merges the two instead of
 * assigning over this one.
 *
 * @param status - A validated status filter value
 * @returns A `Prisma.KitWhereInput` fragment to spread into the list's `where`
 */
export function buildKitStatusWhere(
  status: KitStatusFilterValue
): Prisma.KitWhereInput {
  if (status === KIT_OUT_OF_SERVICE_STATUS_FILTER) {
    return { assetKits: { some: OUT_OF_SERVICE_KIT_MEMBER } };
  }
  if (status === KitStatus.AVAILABLE) {
    return { status, assetKits: { none: OUT_OF_SERVICE_KIT_MEMBER } };
  }
  return { status };
}

export function getKitsWhereInput({
  organizationId,
  currentSearchParams,
  allowedTeamMemberIds,
}: {
  organizationId: Kit["organizationId"];
  currentSearchParams?: string | null;
  /**
   * Required, with no default, so every call site states an answer. See the
   * twin parameter on `getAssetsWhereInput` — `?teamMember=` arrives on
   * `currentSearchParams` as raw request input, and a caller who may not see
   * all custody must not be able to filter a "select all" query by someone
   * else's id.
   */
  allowedTeamMemberIds: AllowedCustodianFilterIds;
}) {
  const where: Prisma.KitWhereInput = { organizationId };

  if (!currentSearchParams) {
    return where;
  }

  const searchParams = new URLSearchParams(currentSearchParams);

  const search = searchParams.get("s");
  const status = parseKitStatusFilterValue(searchParams.get("status"));

  /**
   * `getAll`, because the custodian control is a multi-select: `DynamicDropdown`
   * defaults to `selectionMode: "append"` and seeds itself from `getAll`, so the
   * URL carries one value per chosen custodian. Reading only the first narrowed
   * the filter to one of them while the UI showed several as active.
   *
   * The allow-list is the shared one, so this answers the same way the assets
   * twin does: ids the viewer may not filter by are dropped, and a request that
   * asked ONLY for others collapses to an unmatchable id rather than to an empty
   * list, which would read as "no filter" and widen the query to every kit.
   */
  const teamMemberIds = applyCustodianAllowList(
    searchParams.getAll("teamMember"),
    allowedTeamMemberIds
  );

  // Same search and status predicates as the kits index
  // (`getPaginatedAndFilterableKits`): a "select all" must act on exactly the
  // kits the list shows, including those found by a barcode value.
  if (search) {
    const searchTerm = search.toLowerCase().trim();
    where.OR = [
      { name: { contains: searchTerm, mode: "insensitive" } },
      {
        barcodes: {
          some: { value: { contains: searchTerm, mode: "insensitive" } },
        },
      },
    ];
  }

  if (status) {
    Object.assign(where, buildKitStatusWhere(status));
  }

  if (teamMemberIds.length) {
    Object.assign(where, {
      custody: { custodianId: { in: teamMemberIds } },
    });
  }

  return where;
}

/**
 * Whether a storage path in the `kits` bucket is an image of `kitId`'s own.
 *
 * `updateKitImage` writes kit images to `<uploaderUserId>/<kitId>/<file>`, so
 * a kit's own image has exactly three non-empty segments with `kitId` in the
 * middle. Any other path names a file that belongs to a different kit, or to
 * a different workspace, and must never be signed for this kit or removed
 * with it. Callers check the same string they then sign or remove.
 *
 * @param path - A path from `extractStoragePath(url, "kits")`
 * @param kitId - The kit the image is stored on
 * @returns `true` only for a file directly inside the kit's own folder
 */
export function isOwnKitImagePath(path: string, kitId: Kit["id"]): boolean {
  const segments = path.split("/");
  return (
    segments.length === 3 &&
    segments[1] === kitId &&
    segments.every(
      (segment) => segment !== "" && segment !== "." && segment !== ".."
    )
  );
}

/**
 * The kit an asset leaves when it is added to another kit.
 *
 * An INDIVIDUAL asset belongs to one kit at a time, so joining a kit moves it
 * out of the kit it was in. A QUANTITY_TRACKED asset keeps its other kits
 * (their units can sit in several), so it leaves none. The answer names the
 * kit in the asset's "changed kit from A to B" activity note and is the
 * `fromValue` of its `ASSET_KIT_CHANGED` event.
 *
 * @param asset - The asset being added, with its current kit memberships
 * @param kitId - The kit it is being added to
 * @returns The kit it leaves, or `null` for a plain add
 */
export function getKitAnAssetLeaves(
  asset: {
    type: AssetType;
    assetKits: { kitId: string; kit: Pick<Kit, "id" | "name"> }[];
  },
  kitId: Kit["id"]
): Pick<Kit, "id" | "name"> | null {
  if (asset.type !== AssetType.INDIVIDUAL) return null;
  return asset.assetKits.find((ak) => ak.kitId !== kitId)?.kit ?? null;
}
