/**
 * Blocker list for the partial check-in scanner drawer.
 *
 * A blocker is the row's answer to "why can this not go back". A missing one
 * is not a missing warning: a scanned row the drawer cannot act on stays out of
 * the batch, and the submit reports success while nothing moved. So every
 * blocker carries a stable `id`, and `partial-checkin-blockers.test.tsx` pins
 * the full list.
 *
 * The drawer works out which rows each blocker covers (they depend on its
 * loader data and scan state); this builds the list from those groups.
 *
 * @see {@link file://./../blockers-factory.tsx} renders what this returns
 * @see {@link file://./partial-checkin-drawer.tsx}
 */

import type { BlockerConfig } from "../blockers-factory";

/** The rows one blocker covers. */
export type BlockerGroup = {
  /** What the blocker counts: asset, kit or slice ids. */
  ids: string[];
  /** The scanned-row keys "Resolve" removes. */
  qrIds: string[];
};

/** Every group the drawer hands in, plus the removers. */
export type PartialCheckinBlockerArgs = {
  /** Scanned assets that are not on the booking, removed by asset id. */
  assetIdsNotInBooking: string[];
  alreadyCheckedInAssets: BlockerGroup;
  neverCheckedOutAssets: BlockerGroup;
  /** Pools whose sent units are all back, with booked units never sent. */
  poolsWithNothingOut: BlockerGroup;
  alreadyCheckedInKits: BlockerGroup;
  assetsCoveredByScannedKits: BlockerGroup;
  kitsNotInBooking: BlockerGroup;
  /** Keys of codes that did not resolve to anything. */
  invalidQrIds: string[];
  /** Slices in play with nothing entered. */
  slicesWithNothingEntered: BlockerGroup;
  /** Slices in play claiming more than their units out. */
  slicesOverUnitsOut: BlockerGroup;
  removeAssetsFromList: (assetIds: string[]) => void;
  removeItemsFromList: (qrIds: string[]) => void;
};

/**
 * Builds the drawer's blocker list.
 *
 * @param args - The rows each blocker covers, and the removers
 * @returns One config per blocker, each with a stable `id`
 */
export function buildPartialCheckinBlockers({
  assetIdsNotInBooking,
  alreadyCheckedInAssets,
  neverCheckedOutAssets,
  poolsWithNothingOut,
  alreadyCheckedInKits,
  assetsCoveredByScannedKits,
  kitsNotInBooking,
  invalidQrIds,
  slicesWithNothingEntered,
  slicesOverUnitsOut,
  removeAssetsFromList,
  removeItemsFromList,
}: PartialCheckinBlockerArgs): BlockerConfig[] {
  return [
    {
      id: "not-in-booking",
      condition: assetIdsNotInBooking.length > 0,
      count: assetIdsNotInBooking.length,
      message: (count: number) => (
        <>
          <strong>{`${count} asset${count > 1 ? "s are" : " is"}`}</strong> not
          part of this booking.
        </>
      ),
      onResolve: () => removeAssetsFromList(assetIdsNotInBooking),
    },
    {
      id: "already-checked-in",
      condition: alreadyCheckedInAssets.ids.length > 0,
      count: alreadyCheckedInAssets.ids.length,
      message: (count: number) => (
        <>
          <strong>{`${count} asset${count > 1 ? "s have" : " has"}`}</strong>{" "}
          already been checked in for this booking.
        </>
      ),
      description: "These assets cannot be checked in again",
      onResolve: () => removeItemsFromList(alreadyCheckedInAssets.qrIds),
    },
    {
      id: "never-checked-out",
      condition: neverCheckedOutAssets.ids.length > 0,
      count: neverCheckedOutAssets.ids.length,
      message: (count: number) => (
        <>
          <strong>{`${count} asset${
            count > 1 ? "s haven't" : " hasn't"
          }`}</strong>{" "}
          been checked out yet and can't be checked in.
        </>
      ),
      description:
        "Only assets that were checked out can be checked back in. Check these out first.",
      onResolve: () => removeItemsFromList(neverCheckedOutAssets.qrIds),
    },
    {
      id: "pool-nothing-out",
      condition: poolsWithNothingOut.ids.length > 0,
      count: poolsWithNothingOut.ids.length,
      message: (count: number) => (
        <>
          <strong>{`${count} quantity-tracked asset${
            count > 1 ? "s have" : " has"
          }`}</strong>{" "}
          no units out on this booking.
        </>
      ),
      description:
        "Every unit sent out is already back. The units still booked never went out, so there is nothing to check in.",
      onResolve: () => removeItemsFromList(poolsWithNothingOut.qrIds),
    },
    {
      id: "kit-already-checked-in",
      condition: alreadyCheckedInKits.ids.length > 0,
      count: alreadyCheckedInKits.ids.length,
      message: (count: number) => (
        <>
          <strong>{`${count} kit${count > 1 ? "s have" : " has"}`}</strong>{" "}
          already been checked in for this booking.
        </>
      ),
      description: "Everything these kits sent out is already back",
      onResolve: () => removeItemsFromList(alreadyCheckedInKits.qrIds),
    },
    {
      id: "covered-by-scanned-kit",
      condition: assetsCoveredByScannedKits.ids.length > 0,
      count: assetsCoveredByScannedKits.ids.length,
      message: (count: number) => (
        <>
          <strong>{`${count} asset${count > 1 ? "s are" : " is"}`}</strong>{" "}
          already covered by scanned kit QR codes.
        </>
      ),
      description: "Kit QR codes include all kit assets automatically",
      onResolve: () => removeItemsFromList(assetsCoveredByScannedKits.qrIds),
    },
    {
      id: "kit-not-in-booking",
      condition: kitsNotInBooking.ids.length > 0,
      count: kitsNotInBooking.ids.length,
      message: (count: number) => (
        <>
          <strong>{`${count} kit${count > 1 ? "s are" : " is"} `}</strong> not
          part of this booking.
        </>
      ),
      onResolve: () => removeItemsFromList(kitsNotInBooking.qrIds),
    },
    {
      id: "invalid-codes",
      condition: invalidQrIds.length > 0,
      count: invalidQrIds.length,
      message: (count: number) => (
        <>
          <strong>{`${count} QR code${count > 1 ? "s" : ""}`}</strong>{" "}
          {count > 1 ? "are" : "is"} invalid.
        </>
      ),
      onResolve: () => removeItemsFromList(invalidQrIds),
    },
    {
      id: "qty-nothing-entered",
      condition: slicesWithNothingEntered.ids.length > 0,
      count: slicesWithNothingEntered.ids.length,
      message: (count: number) => (
        <>
          <strong>{`${count} quantity-tracked asset${
            count > 1 ? "s have" : " has"
          }`}</strong>{" "}
          no quantity entered.
        </>
      ),
      description:
        "Enter a returned, consumed, lost or damaged quantity, remove the scan, or click Check in on the pending row.",
      onResolve: () => removeItemsFromList(slicesWithNothingEntered.qrIds),
    },
    {
      id: "qty-over-units-out",
      condition: slicesOverUnitsOut.ids.length > 0,
      count: slicesOverUnitsOut.ids.length,
      message: (count: number) => (
        <>
          <strong>{`${count} quantity-tracked asset${
            count > 1 ? "s exceed" : " exceeds"
          }`}</strong>{" "}
          the units out on this booking.
        </>
      ),
      description:
        "Reduce the entered values to the units that went out, or remove the scan.",
      onResolve: () => removeItemsFromList(slicesOverUnitsOut.qrIds),
    },
  ];
}
