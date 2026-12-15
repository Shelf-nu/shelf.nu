/**
 * Blocker list for the "Fulfil reservations & check out" scanner drawer.
 *
 * Derived here, as a pure function of the scanned rows, so
 * `fulfil-reservations-blockers.test.tsx` can pin every blocker by its `id`.
 * The drawer is impractical to mount for this, and a blocker that never fires
 * lets a row through that the server then refuses, taking the whole check-out
 * with it.
 *
 * @see {@link file://./fulfil-reservations-drawer.tsx}
 * @see {@link file://./../blockers-factory.tsx} renders what this returns
 */

import type { ScanListItems } from "~/atoms/qr-scanner";
import type { BlockerConfig } from "../blockers-factory";
import {
  assetsOf,
  errorQrIdsOf,
  invalidCodesBlocker,
  kitIdsWithOutOfServiceAssetsOf,
  kitsOf,
  kitsWithOutOfServiceAssetsBlocker,
  outOfServiceAssetIdsOf,
  outOfServiceAssetsBlocker,
  qrIdsForKitIds,
} from "./scan-blocker-helpers";
import type { ScanBlockerRemovers, ScanBlockers } from "./scan-blocker-helpers";

/** What the fulfil drawer hands its builder. */
export type FulfilReservationsBlockerArgs = ScanBlockerRemovers & {
  /** The scanned rows, keyed by the code that resolved them. */
  items: ScanListItems;
  /**
   * INDIVIDUAL kit members scanned without their kit and not already on the
   * booking. The drawer resolves them from its matched rows; sending one out
   * alone would split its kit, which the server refuses.
   */
  kitMemberScanIds: string[];
  /**
   * Kit memberships (`AssetKit` ids) this booking has sent out as kit slices,
   * whether they came back or not (the slice carries `checkedOutAt` and names
   * the membership). Such a member went out with that kit before it went out
   * of service, so it does not hold the kit back. A member the booking sent
   * out only on its own still has its slice of the kit to go out, and the
   * check-out refuses that slice.
   */
  sentOutAssetKitIds: ReadonlySet<string>;
};

/**
 * The kit memberships a booking has sent out as kit slices: the `AssetKit` id
 * of every slice that carries one and has left, whether it came back or not.
 * A standalone slice names no membership, so a member sent out only on its
 * own is not among them.
 *
 * @param slices - The booking's slices
 * @returns The memberships' `AssetKit` ids
 */
export function sentOutAssetKitIdsOf(
  slices: Array<{ assetKitId: string | null; checkedOutAt: unknown }>
): Set<string> {
  return new Set(
    slices.flatMap((slice) =>
      slice.checkedOutAt && slice.assetKitId ? [slice.assetKitId] : []
    )
  );
}

/**
 * Blockers for the fulfil-reservations drawer.
 *
 * An out-of-service asset cannot be checked out, and a kit holding one cannot
 * either: the kit goes out whole. Both are refused by the server, which takes
 * the whole check-out with them. A member this booking already sent out as
 * part of the same kit does not hold that kit back.
 *
 * @param args - The scanned rows, the split kit members and the removers
 * @returns The blocker configs, in display order
 */
export function buildFulfilReservationsBlockers({
  items,
  kitMemberScanIds,
  sentOutAssetKitIds,
  removeAssetsFromList,
  removeItemsFromList,
}: FulfilReservationsBlockerArgs): ScanBlockers {
  const blockerConfigs: BlockerConfig[] = [
    {
      id: "kit-members",
      condition: kitMemberScanIds.length > 0,
      count: kitMemberScanIds.length,
      message: (count: number) => (
        <>
          <strong>{`${count} asset${count > 1 ? "s" : ""} `}</strong>
          {count > 1 ? "belong" : "belongs"} to a kit.
        </>
      ),
      description:
        "Scan the kit to take all of it, or scan another unit of the same model. Sending one member out on its own would split the kit.",
      onResolve: () => removeAssetsFromList(kitMemberScanIds),
    },
    outOfServiceAssetsBlocker(
      outOfServiceAssetIdsOf(assetsOf(items)),
      removeAssetsFromList,
      "Out-of-service assets can't fulfil a reservation or be checked out. Scan another unit instead."
    ),
    kitsWithOutOfServiceAssetsBlocker(
      qrIdsForKitIds(
        items,
        kitIdsWithOutOfServiceAssetsOf(
          kitsOf(items),
          (_member, membership) =>
            !sentOutAssetKitIds.has(membership.assetKitId)
        )
      ),
      removeItemsFromList,
      "A kit goes out whole, so it can't be checked out while an asset in it is out of service."
    ),
    invalidCodesBlocker(errorQrIdsOf(items), removeItemsFromList),
  ];

  return { blockerConfigs };
}
