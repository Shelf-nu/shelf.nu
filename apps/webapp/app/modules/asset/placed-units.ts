/**
 * Units of a quantity-tracked pool at some locations, each counted once.
 *
 * A pool is placed on two axes: manual placements (`AssetLocation` rows with
 * `assetKitId` null) and kit-driven ones (the kit's slice, at the kit's
 * location). Each axis is bounded by the pool on its own, so together they
 * can claim more units than exist: 10 placed by hand plus a 2-unit kit
 * slice is valid on a pool of 10. The units both axes claim are the overlap,
 * `manual + kit - pool`. Where a location holds both, its manual units and
 * the kit's units are the same units up to that overlap.
 *
 * Pure module, shared by the audit snapshot and the asset overview.
 *
 * @see {@link file://./quantity-overview.server.ts}
 * @see {@link file://../audit/service.server.ts} `snapshotExpectedQuantities`
 */

/** Manual and kit-driven units of one pool, in scope and across the workspace. */
export type PlacedUnitsInput = {
  /** Manual units at the locations being counted. */
  manualHere: number;
  /** Kit-driven units at the locations being counted. */
  kitHere: number;
  /** Manual units at every location. */
  manualTotal: number;
  /** Kit-driven units at every location. */
  kitTotal: number;
  /** `Asset.quantity`. */
  pool: number;
};

/**
 * The units at the counted locations, with units claimed by both a manual
 * placement and a kit there counted once.
 *
 * A kit's units are always counted at the kit's location: the kit is where
 * its contents are. Its units are taken out of the manual units at the same
 * place only up to the overlap, so a kit whose units no manual placement
 * covers adds to the count.
 *
 * @param input - See {@link PlacedUnitsInput}
 * @returns Units at the counted locations
 */
export function unitsPlacedOnce({
  manualHere,
  kitHere,
  manualTotal,
  kitTotal,
  pool,
}: PlacedUnitsInput): number {
  const overlap = Math.max(0, manualTotal + kitTotal - pool);
  return manualHere + kitHere - Math.min(manualHere, kitHere, overlap);
}
