/**
 * Asset list sort options
 *
 * The columns the asset lists (the simple index, a kit's assets, a location's
 * assets) can be sorted by, with their labels. The sort control shows them,
 * and the list services sort only by these keys.
 *
 * @see {@link file://./service.server.ts} getAssets
 * @see {@link file://./../kit/service.server.ts} getAssetsForKits
 */
export const ASSET_SORTING_OPTIONS = {
  title: "Name",
  createdAt: "Date created",
  updatedAt: "Date updated",
} as const;
