/**
 * Asset Status Badge — public surface
 *
 * Barrel that keeps consumers importing from
 * `~/components/assets/asset-status-badge` stable while the internals
 * are organised across focused files. Add new internal modules below
 * if they need to be consumed outside this folder; don't widen the
 * surface needlessly.
 */

export { AssetStatusBadge } from "./asset-status-badge";
export {
  ASSET_STATUS_FILTER_LABELS,
  assetStatusColorMap,
  userFriendlyAssetStatus,
} from "./status-labels";
export {
  outOfServiceFieldsOf,
  type OutOfServiceColumns,
  type OutOfServiceFields,
} from "./out-of-service-fields";
