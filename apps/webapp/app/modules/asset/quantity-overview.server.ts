/**
 * Asset Quantity Overview: display mapper
 *
 * Maps the shared `getAssetAvailability` primitive
 * (`~/modules/asset/availability.server`) and the asset's placement rows into
 * the `QuantityData` shape the asset overview sidebar's
 * `<QuantityOverviewCard>` renders.
 *
 * It lives apart from the asset overview loader so it can be tested without
 * the loader's many unrelated collaborators (auth, custom fields, reminders,
 * QR/scan lookups).
 *
 * @see {@link file://./availability.server.ts} - The primitive this module maps from
 * @see {@link file://./../../routes/_layout+/assets.$assetId.overview.tsx} - The loader that calls this
 * @see {@link file://./../../components/assets/quantity-overview-card.tsx} - The component this feeds
 * @see {@link file://./placed-units.ts} - How the two placement axes are counted once
 */

import type { AssetAvailability } from "~/modules/asset/availability.server";
import { unitsPlacedOnce } from "~/modules/asset/placed-units";

/**
 * The quantity breakdown surfaced on the asset overview sidebar's Quantity
 * Overview card, for QUANTITY_TRACKED assets only. Every numeric field maps
 * 1:1 onto a `<QuantityOverviewCard>` prop — see {@link buildQuantityData}.
 */
export type QuantityData = {
  /** `Asset.quantity` — total units owned. */
  total: number;
  /**
   * Operator-only custody — sum of `Custody.quantity` where
   * `kitCustodyId IS NULL`. Kit-allocated custody rows mirror
   * `AssetKit.quantity` and are already counted via `inKits`; including
   * them here would double-count.
   */
  inCustody: number;
  /**
   * Sum of `AssetKit.quantity` across every kit this asset participates
   * in. Surfaced on the sidebar so users can see how many units are
   * earmarked for kit use.
   */
  inKits: number;
  /**
   * Units placed at any location, manual and kit-driven, with the units both
   * axes claim counted once (see `unitsPlacedOnce`). Never more than the
   * total unless the manual placements alone exceed it, which the card shows
   * as over-placed. Surfaced so users see the placed / unplaced split at a
   * glance. Does not subtract from `available`: placements are orthogonal to
   * custody and bookings.
   */
  inLocations: number;
  /**
   * Sum of MANUAL `AssetLocation.quantity` only (`assetKitId IS NULL`).
   *
   * This is the sum `enforce_asset_location_sum_within_total` actually
   * bounds: since `20260602100000_assetlocation_sum_exclude_kit_driven` the
   * trigger ignores kit-driven rows, which are bounded separately by
   * `enforce_asset_kit_sum_within_total`.
   *
   * Used for the OVER-PLACED figure specifically. "Have placements outrun the
   * total?" can only be asked of the bounded axis — measuring it against
   * {@link inLocations} would report a valid asset (80 manual + 50 kit-driven
   * of 100) as over-allocated. "Unplaced" is a different question ("is
   * anything sitting nowhere?") and correctly spans both axes, so it keeps
   * using {@link inLocations}.
   */
  inLocationsManual: number;
  /**
   * Window-agnostic sum of every active (non-kit-driven) reservation's
   * remaining quantity — `AssetAvailability.reservedTotal`. Surfaced on
   * the "Reserved (bookings)" row alongside an explanatory tooltip (these
   * units are committed to future dates but still physically on the
   * shelf, so they do NOT subtract from `available` below — see #2724).
   */
  reserved: number;
  /** Count of distinct bookings contributing to `reserved`, for the tooltip copy. */
  reservingBookingCount: number;
  /**
   * Units actively off the shelf via ONGOING/OVERDUE bookings
   * (`AssetAvailability.checkedOut`).
   */
  checkedOut: number;
  /**
   * Headline "Available" figure: **current physical stock**
   * (`AssetAvailability.physicalAvailable` = total − inCustody − inKits −
   * checkedOut). Deliberately window-agnostic and never reduced by future
   * reservations — that's the #2724 fix: the old formula also subtracted
   * every all-time reservation here, which could (and did) go negative.
   */
  available: number;
  /**
   * Cap used for custody assignment / total-quantity adjustments. Now
   * equal to `available` — both source from `physicalAvailable` — kept as
   * a distinct field only to avoid touching every existing card/dialog
   * call site that reads `custodyAvailable` specifically.
   */
  custodyAvailable: number;
};

/** One `AssetLocation` row of the asset, as {@link buildQuantityData} reads it. */
export type QuantityPlacement = {
  /** Set on a kit-driven row (the kit's slice at the kit's location), null on a manual one. */
  assetKitId: string | null;
  quantity: number | null;
};

/** Arguments for {@link buildQuantityData}. */
type BuildQuantityDataArgs = {
  /** Result of `getAssetAvailability({ assetId, organizationId })`, called with NO window (current-state mode). */
  availability: AssetAvailability;
  /** Every `AssetLocation` row of the asset, manual and kit-driven. */
  placements: ReadonlyArray<QuantityPlacement>;
};

/**
 * Maps the shared {@link AssetAvailability} primitive's current-state
 * (unwindowed) result, plus the asset's placement rows, into the
 * {@link QuantityData} shape the asset overview sidebar renders.
 *
 * @param args - See {@link BuildQuantityDataArgs}.
 * @returns The `QuantityData` shape consumed by `<QuantityOverviewCard>`.
 */
export function buildQuantityData({
  availability,
  placements,
}: BuildQuantityDataArgs): QuantityData {
  let inLocationsManual = 0;
  let inLocationsKit = 0;
  for (const placement of placements) {
    const units = placement.quantity ?? 0;
    if (placement.assetKitId === null) inLocationsManual += units;
    else inLocationsKit += units;
  }
  const inLocations = unitsPlacedOnce({
    manualHere: inLocationsManual,
    kitHere: inLocationsKit,
    manualTotal: inLocationsManual,
    kitTotal: inLocationsKit,
    pool: availability.total,
  });
  return {
    total: availability.total,
    inCustody: availability.inCustody,
    inKits: availability.inKits,
    inLocations,
    inLocationsManual,
    reserved: availability.reservedTotal,
    reservingBookingCount: availability.reservingBookingCount,
    checkedOut: availability.checkedOut,
    // Current-state headline, never dragged negative by all-time
    // reservations. See `QuantityData.available`.
    available: availability.physicalAvailable,
    custodyAvailable: availability.physicalAvailable,
  };
}
