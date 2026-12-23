/**
 * Pure helpers over kit list rows.
 *
 * These operate on rows as the kits index loader supplies them, where kit
 * membership arrives as `AssetKit` pivot rows rather than a flat asset array.
 * They live here rather than inline in a component because the rows reach the
 * UI through `selectedBulkItemsAtom`, whose `ListItemData` is
 * `{ id: string; [x: string]: any }` — an index signature that types every
 * field access as `any`. Reading the payload through a declared parameter type
 * is the only way the compiler can check these field names at all.
 *
 * @see {@link file://./../routes/_layout+/kits._index.tsx} — supplies `assetKits`
 * @see {@link file://./../components/kits/bulk-actions-dropdown.tsx} — consumer
 */

import type { AssetStatus, AssetType } from "@prisma/client";
import { isQuantityTracked } from "~/modules/asset/utils";
import {
  outOfServiceKitMembers,
  type KitMemberOutOfServiceRow,
} from "~/modules/kit/out-of-service-members";
import { ALL_SELECTED_KEY } from "./list";

/** Statuses that make a kit member ineligible for a custody assignment. */
const CUSTODY_BLOCKING_ASSET_STATUSES: AssetStatus[] = [
  "CHECKED_OUT",
  "IN_CUSTODY",
];

/**
 * A kit list row, narrowed to the membership the custody guard reads.
 *
 * `assetKits` is optional because "select all across pages" selects rows the
 * client never loaded; see {@link someKitMemberBlocksCustodyAssignment}.
 */
export type KitRowWithMemberStatuses = {
  id: string;
  assetKits?: { asset: { status: AssetStatus; type: AssetType } }[];
};

/**
 * Whether any individually tracked member of the given kits is checked out or
 * in custody.
 *
 * Assigning custody of a kit assigns custody of its members, so a member that
 * is already checked out or held by someone else has to be resolved first. The
 * UI uses this to disable "Assign custody" with an explanation instead of
 * letting the request fail server-side.
 *
 * A quantity-tracked member never blocks: its status can read in custody or
 * checked out because some of its units are, and the kit takes the units still
 * free. The kit page's menu and the server (`bulkAssignKitCustody`) leave it
 * out the same way.
 *
 * A row with no `assetKits` contributes `false`. That is correct only because
 * the server re-validates: under "select all", the client holds rows it never
 * fetched, so this can only ever be an affordance, never the enforcement.
 *
 * @param kits - The selected kit rows, as the kits index loader supplies them
 * @returns `true` if at least one member asset blocks a custody assignment
 */
export function someKitMemberBlocksCustodyAssignment(
  kits: KitRowWithMemberStatuses[]
): boolean {
  return kits.some(
    (kit) =>
      kit.assetKits?.some(
        ({ asset }) =>
          !isQuantityTracked(asset) &&
          CUSTODY_BLOCKING_ASSET_STATUSES.includes(asset.status)
      )
  );
}

/**
 * A kit list row, narrowed to the members the custody dialog's wording reads.
 * `assetKits` is optional for the same reason as on
 * {@link KitRowWithMemberStatuses}.
 */
export type KitRowWithMemberServiceState = {
  id: string;
  assetKits?: { asset: KitMemberOutOfServiceRow }[];
};

/**
 * Whether the custody dialog may call the selected kits available: every
 * selected kit carries its members and none of them is out of service. A kit
 * row that carries no `assetKits` is unknown, never available. The select-all
 * marker is not a kit and is skipped; the server names any kit of the full
 * selection that holds an out-of-service member.
 *
 * @param kits - The selected kit rows, the select-all marker included
 * @returns True when every selected kit is known to be in service
 */
export function selectedKitsKnownInService(
  kits: KitRowWithMemberServiceState[]
): boolean {
  return kits.every(
    (kit) =>
      kit.id === ALL_SELECTED_KEY ||
      (kit.assetKits !== undefined &&
        outOfServiceKitMembers(kit.assetKits.map((assetKit) => assetKit.asset))
          .length === 0)
  );
}
