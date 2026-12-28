/**
 * Placement breakdown
 *
 * The body of the tooltip a location's asset list opens on a quantity-tracked
 * asset's "N units at this location": the units placed by hand, each kit's
 * units, and why the parts can add up to more than the count.
 *
 * @see {@link file://./../../routes/_layout+/locations.$locationId.assets.tsx}
 * @see {@link file://./../../modules/location/utils.ts} `getPlacementBreakdownAtLocation`
 */

/** Props for {@link PlacementBreakdown}. */
type PlacementBreakdownProps = {
  /** The headline, for example "2 units at this location". */
  countText: string;
  /** The asset's unit of measure, for example "units" or "pcs". */
  unit: string;
  /** Units placed at the location by hand. */
  placedByHand: number;
  /** Units at the location through each kit. */
  kits: { kit: { id: string; name: string }; quantity: number }[];
  /**
   * True when the parts add up to more than the count, because some kit
   * units are among the hand-placed ones and are counted once.
   */
  countsSharedUnitsOnce: boolean;
};

/**
 * Lists how an asset's units at a location break down.
 *
 * @param props - See {@link PlacementBreakdownProps}
 * @returns The breakdown, with a note on shared units when they were counted once
 */
export function PlacementBreakdown({
  countText,
  unit,
  placedByHand,
  kits,
  countsSharedUnitsOnce,
}: PlacementBreakdownProps) {
  return (
    <>
      <p className="text-xs font-semibold text-gray-700">{countText}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-gray-500">
        {placedByHand > 0 ? (
          <li>
            Placed here
            <span className="ml-1 tabular-nums">
              ({placedByHand} {unit})
            </span>
          </li>
        ) : null}
        {kits.map((entry) => (
          <li key={entry.kit.id}>
            In kit {entry.kit.name}
            <span className="ml-1 tabular-nums">
              ({entry.quantity} {unit})
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs text-gray-500">
        Kit units are here because the kit is at this location. Change the
        kit&apos;s location to move them.
      </p>
      {countsSharedUnitsOnce ? (
        <p className="mt-1 text-xs text-gray-500">
          Some kit units are among the ones placed here, so they are counted
          once.
        </p>
      ) : null}
    </>
  );
}
