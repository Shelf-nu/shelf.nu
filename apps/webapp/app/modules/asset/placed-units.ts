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

/** One `AssetLocation` row of a pool, manual or kit-driven. */
export type PlacementRow = {
  locationId: string;
  /** Set on a kit-driven row (the kit's slice at the kit's location), null on a manual one. */
  assetKitId: string | null;
  quantity: number;
};

/** Arguments for {@link unitsPlacedOnce}. */
export type PlacedUnitsInput = {
  /** Every placement row of the pool, in and out of the counted locations. */
  placements: ReadonlyArray<PlacementRow>;
  /** `Asset.quantity`. */
  pool: number;
  /** The locations to count; every location when omitted. */
  locationIds?: ReadonlySet<string>;
};

/**
 * The units at the counted locations, with units claimed by both a manual
 * placement and a kit at the same location counted once.
 *
 * A kit's units are always counted at the kit's location: the kit is where
 * its contents are. At each location the manual and kit units are the same
 * units up to the smaller of the two, and no more than the pool's overlap is
 * taken off in all, so a kit whose units no manual placement covers adds to
 * the count. Manual and kit units at different locations are never taken as
 * the same units: no data says which manual placement a kit's units came
 * from.
 *
 * The overlap is spent once over every location of the pool, in location id
 * order, before the counted locations are picked. Counts of separate
 * locations then add up to the count of those locations together, so audits
 * of each location expect every placed unit between them. Nothing records
 * which location's shared units are the overlap; the order keeps the choice
 * the same on every read.
 *
 * The result never exceeds the pool, except when the manual placements
 * alone exceed it, which callers show as over-placed.
 *
 * @param input - See {@link PlacedUnitsInput}
 * @returns Units at the counted locations
 */
export function unitsPlacedOnce({
  placements,
  pool,
  locationIds,
}: PlacedUnitsInput): number {
  let manualTotal = 0;
  let kitTotal = 0;
  const byLocation = new Map<string, { manual: number; kit: number }>();
  for (const row of placements) {
    if (row.assetKitId === null) manualTotal += row.quantity;
    else kitTotal += row.quantity;
    const units = byLocation.get(row.locationId) ?? { manual: 0, kit: 0 };
    if (row.assetKitId === null) units.manual += row.quantity;
    else units.kit += row.quantity;
    byLocation.set(row.locationId, units);
  }

  let unspentOverlap = Math.max(0, manualTotal + kitTotal - pool);
  let counted = 0;
  let manualHere = 0;
  const inIdOrder = [...byLocation].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  for (const [locationId, units] of inIdOrder) {
    const claimedTwice = Math.min(unspentOverlap, units.manual, units.kit);
    unspentOverlap -= claimedTwice;
    if (locationIds && !locationIds.has(locationId)) continue;
    counted += units.manual + units.kit - claimedTwice;
    manualHere += units.manual;
  }
  return Math.min(counted, Math.max(pool, manualHere));
}
