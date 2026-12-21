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
 * Pure module, shared by the audit snapshot, the asset overview and the
 * per-location counts (a location's asset list, its value, the distribution
 * report).
 *
 * @see {@link file://./quantity-overview.server.ts}
 * @see {@link file://../location/utils.ts} `getUnitsAtLocation`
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
 * The units each location's hand placements and kits both claim, as
 * {@link unitsPlacedOnce} counts them: the pool's overlap
 * (`manual + kit - pool`) spent once over every location in id order, each
 * location taking no more than the smaller of its hand-placed and kit units.
 *
 * @param placements - Every placement row of the pool
 * @param pool - `Asset.quantity`
 * @returns Per location id: its manual units, kit units and units claimed twice
 */
export function overlapByLocation(
  placements: ReadonlyArray<PlacementRow>,
  pool: number
): Map<string, { manual: number; kit: number; claimedTwice: number }> {
  let manualTotal = 0;
  let kitTotal = 0;
  const byLocation = new Map<
    string,
    { manual: number; kit: number; claimedTwice: number }
  >();
  for (const row of placements) {
    if (row.assetKitId === null) manualTotal += row.quantity;
    else kitTotal += row.quantity;
    const units = byLocation.get(row.locationId) ?? {
      manual: 0,
      kit: 0,
      claimedTwice: 0,
    };
    if (row.assetKitId === null) units.manual += row.quantity;
    else units.kit += row.quantity;
    byLocation.set(row.locationId, units);
  }

  let unspentOverlap = Math.max(0, manualTotal + kitTotal - pool);
  const inIdOrder = [...byLocation].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  for (const [, units] of inIdOrder) {
    units.claimedTwice = Math.min(unspentOverlap, units.manual, units.kit);
    unspentOverlap -= units.claimedTwice;
  }
  return new Map(inIdOrder);
}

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
 * order, before the counted locations are picked. Nothing records which
 * location's shared units are the overlap; the order keeps the choice the
 * same on every read. Counts of separate locations add up to the count of
 * those locations together whenever the overlap can be spent where both kinds
 * of units sit. When it cannot (a kit at a location with no hand placement
 * while the hand placements elsewhere already cover the pool, or more overlap
 * than shared units), each location still counts its own units and only the
 * count of several together is capped at the pool: 10 by hand at A and a kit
 * of 2 at B count 10 at A, 2 at B, and 10 together.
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
  let counted = 0;
  let manualHere = 0;
  for (const [locationId, units] of overlapByLocation(placements, pool)) {
    if (locationIds && !locationIds.has(locationId)) continue;
    counted += units.manual + units.kit - units.claimedTwice;
    manualHere += units.manual;
  }
  return Math.min(counted, Math.max(pool, manualHere));
}
