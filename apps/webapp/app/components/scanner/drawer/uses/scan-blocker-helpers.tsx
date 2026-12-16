/**
 * Shared pieces of the scanner drawers' blocker builders.
 *
 * Each drawer derives its blocker list in a pure builder (see
 * `custody-blockers.tsx`, `booking-scan-blockers.tsx`, `kit-scan-blockers.tsx`,
 * `location-scan-blockers.tsx`) so a test can pin it. These helpers read the
 * scanned-items map the same way in all of them, and build the blockers whose
 * wording is identical across drawers.
 *
 * @see {@link file://./../blockers-factory.tsx} renders what the builders return
 */

import { isOutOfService } from "@shelf/labels";
import type { ScanListItems } from "~/atoms/qr-scanner";
import type {
  AssetFromQr,
  KitFromQr,
} from "~/routes/api+/get-scanned-item.$qrId";
import type { BlockerConfig } from "../blockers-factory";

/** What every drawer hands its builder so a resolved blocker can drop rows. */
export type ScanBlockerRemovers = {
  /** Drops rows by ASSET id. */
  removeAssetsFromList: (assetIds: string[]) => void;
  /** Drops rows by the CODE that scanned them, which is how kits are keyed. */
  removeItemsFromList: (qrIds: string[]) => void;
};

/** A built blocker list. "Resolve all" is derived from it by `createBlockers`. */
export type ScanBlockers = {
  blockerConfigs: BlockerConfig[];
};

/**
 * Scanned rows that resolved to an asset.
 *
 * @param items - The scanned-items map
 * @returns The asset payloads, in scan order
 */
export function assetsOf(items: ScanListItems): AssetFromQr[] {
  return Object.values(items)
    .filter((item) => !!item && item.data && item.type === "asset")
    .map((item) => item?.data as AssetFromQr);
}

/**
 * Scanned rows that resolved to a kit.
 *
 * @param items - The scanned-items map
 * @returns The kit payloads, in scan order
 */
export function kitsOf(items: ScanListItems): KitFromQr[] {
  return Object.values(items)
    .filter((item) => !!item && item.data && item.type === "kit")
    .map((item) => item?.data as KitFromQr);
}

/**
 * Codes that failed to resolve to anything.
 *
 * @param items - The scanned-items map
 * @returns The codes whose lookup returned an error
 */
export function errorQrIdsOf(items: ScanListItems): string[] {
  return Object.entries(items)
    .filter(([, item]) => !!item?.error)
    .map(([qrId]) => qrId);
}

/**
 * The codes that scanned the given kits. Kits are removed by the CODE that
 * scanned them, not by kit id, because the scanned-items map is keyed by code.
 *
 * @param items - The scanned-items map
 * @param kitIds - The kits to look up
 * @returns The codes keying those kits' rows
 */
export function qrIdsForKitIds(
  items: ScanListItems,
  kitIds: string[]
): string[] {
  return Object.entries(items)
    .filter(([, item]) => {
      if (!item || item.type !== "kit") return false;
      return kitIds.includes((item.data as KitFromQr)?.id);
    })
    .map(([qrId]) => qrId);
}

/**
 * Archived scanned assets. Archived assets are read-only and still read
 * AVAILABLE, so no status blocker catches them, and the server refuses the
 * whole batch over a single one.
 *
 * @param assets - The scanned asset payloads
 * @returns The ids of the archived ones
 */
export function archivedAssetIdsOf(assets: AssetFromQr[]): string[] {
  return assets
    .filter((asset) => !!asset && !!asset.archivedAt)
    .map((asset) => asset.id);
}

/**
 * Scanned kits whose every member is archived. Bookings and kit custody leave
 * archived members out, so such a kit has nothing to contribute and the server
 * refuses it. A kit with no members at all is not reported here.
 *
 * @param kits - The scanned kit payloads
 * @returns The ids of the kits holding only archived assets
 */
export function kitIdsWithOnlyArchivedAssetsOf(kits: KitFromQr[]): string[] {
  return kits
    .filter(
      (kit) =>
        kit.assetKits.length > 0 &&
        kit.assetKits.every((ak) => !!ak.asset.archivedAt)
    )
    .map((kit) => kit.id);
}

/**
 * Whether an asset is out of service and not archived. Archived wins, as on
 * every badge: an archived asset raises only the archived blocker and label.
 *
 * @param asset - A scanned asset or kit member, with its two state stamps
 * @returns `true` when nothing new may start on it for being out of service
 */
export function isOutOfServiceNotArchived(asset: {
  archivedAt?: Date | string | null;
  outOfServiceAt?: Date | string | null;
}): boolean {
  return !asset.archivedAt && isOutOfService(asset);
}

/**
 * Out-of-service scanned assets. They still read AVAILABLE, so no status
 * blocker catches them, and every start (custody, booking, check-out) refuses
 * the whole batch over a single one.
 *
 * @param assets - The scanned asset payloads
 * @returns The ids of the out-of-service ones that are not archived
 */
export function outOfServiceAssetIdsOf(assets: AssetFromQr[]): string[] {
  return assets
    .filter((asset) => !!asset && isOutOfServiceNotArchived(asset))
    .map((asset) => asset.id);
}

/** A scanned kit's member asset, as the kit payload carries it. */
type ScannedKitMember = KitFromQr["assetKits"][number]["asset"];

/** A scanned kit's membership of one member: its `AssetKit` row and kit. */
type ScannedKitMembership = { assetKitId: string; kitId: string };

/**
 * Whether a member still counts for a drawer's action. Receives the member
 * and its membership of the scanned kit, for a drawer that judges a member
 * by what the booking did with it as part of that kit.
 */
type MemberCounts = (
  member: ScannedKitMember,
  membership: ScannedKitMembership
) => boolean;

/**
 * Titles of a scanned kit's members that are out of service and not archived,
 * for the row label that names them.
 *
 * @param kit - The scanned kit payload
 * @param memberCounts - Whether a member still counts for this drawer's action
 *   (the partial check-out drawer passes "still to go out on this booking");
 *   every member counts when omitted
 * @returns The members' titles, in the kit's order
 */
export function outOfServiceMemberTitlesOf(
  kit: KitFromQr,
  memberCounts: MemberCounts = () => true
): string[] {
  return kit.assetKits
    .filter(
      (ak) =>
        isOutOfServiceNotArchived(ak.asset) &&
        memberCounts(ak.asset, { assetKitId: ak.id, kitId: kit.id })
    )
    .map((ak) => ak.asset.title);
}

/**
 * Scanned kits holding an out-of-service member. A kit is booked and put into
 * custody whole, so one such member refuses the whole kit, unlike archived
 * members, which are left out. Archived members are skipped here.
 *
 * @param kits - The scanned kit payloads
 * @param memberCounts - As for {@link outOfServiceMemberTitlesOf}
 * @returns The ids of the kits refused for an out-of-service member
 */
export function kitIdsWithOutOfServiceAssetsOf(
  kits: KitFromQr[],
  memberCounts?: MemberCounts
): string[] {
  return kits
    .filter((kit) => outOfServiceMemberTitlesOf(kit, memberCounts).length > 0)
    .map((kit) => kit.id);
}

/**
 * Whether a scanned kit holds an active member marked unavailable to book.
 * Archived members are skipped: bookings leave them out of the kit, so their
 * own `availableToBook` says nothing about whether the kit can be booked or
 * checked out.
 *
 * @param kit - The scanned kit payload
 * @returns `true` when some member that would be booked is unavailable
 */
export function kitHasUnavailableActiveMember(kit: KitFromQr): boolean {
  return kit.assetKits.some(
    (ak) => !ak.asset.archivedAt && !ak.asset.availableToBook
  );
}

/**
 * The invalid-code blocker, identical on every drawer.
 *
 * @param errorQrIds - Codes that failed to resolve
 * @param removeItemsFromList - Drops rows by code
 * @returns The blocker config, id `invalid-codes`
 */
export function invalidCodesBlocker(
  errorQrIds: string[],
  removeItemsFromList: (qrIds: string[]) => void
): BlockerConfig {
  return {
    id: "invalid-codes",
    condition: errorQrIds.length > 0,
    count: errorQrIds.length,
    message: (count: number) => (
      <>
        <strong>{`${count} QR code${count > 1 ? "s" : ""}`}</strong>{" "}
        {count > 1 ? "are" : "is"} invalid.
      </>
    ),
    onResolve: () => removeItemsFromList(errorQrIds),
  };
}

/**
 * The archived-assets blocker. Resolving it drops the archived rows.
 *
 * @param archivedAssetIds - From {@link archivedAssetIdsOf}
 * @param removeAssetsFromList - Drops rows by asset id
 * @param description - What the drawer's action cannot do with them
 * @returns The blocker config, id `assets-archived`
 */
export function archivedAssetsBlocker(
  archivedAssetIds: string[],
  removeAssetsFromList: (assetIds: string[]) => void,
  description: string
): BlockerConfig {
  return {
    id: "assets-archived",
    condition: archivedAssetIds.length > 0,
    count: archivedAssetIds.length,
    message: (count: number) => (
      <>
        <strong>{`${count} asset${count > 1 ? "s are" : " is"}`}</strong>{" "}
        archived.
      </>
    ),
    description,
    onResolve: () => removeAssetsFromList(archivedAssetIds),
  };
}

/**
 * The out-of-service-assets blocker. Resolving it drops those rows.
 *
 * @param outOfServiceAssetIds - From {@link outOfServiceAssetIdsOf}
 * @param removeAssetsFromList - Drops rows by asset id
 * @param description - What the drawer's action cannot do with them
 * @returns The blocker config, id `assets-out-of-service`
 */
export function outOfServiceAssetsBlocker(
  outOfServiceAssetIds: string[],
  removeAssetsFromList: (assetIds: string[]) => void,
  description: string
): BlockerConfig {
  return {
    id: "assets-out-of-service",
    condition: outOfServiceAssetIds.length > 0,
    count: outOfServiceAssetIds.length,
    message: (count: number) => (
      <>
        <strong>{`${count} asset${count > 1 ? "s are" : " is"}`}</strong> out of
        service.
      </>
    ),
    description,
    onResolve: () => removeAssetsFromList(outOfServiceAssetIds),
  };
}

/**
 * The blocker for kits refused whole for an out-of-service member. Resolving
 * it drops those kits' rows by code.
 *
 * @param qrIds - Codes of the kits from {@link kitIdsWithOutOfServiceAssetsOf}
 * @param removeItemsFromList - Drops rows by code
 * @param description - What the drawer's action cannot do with them
 * @returns The blocker config, id `kits-with-out-of-service-assets`
 */
export function kitsWithOutOfServiceAssetsBlocker(
  qrIds: string[],
  removeItemsFromList: (qrIds: string[]) => void,
  description: string
): BlockerConfig {
  return {
    id: "kits-with-out-of-service-assets",
    condition: qrIds.length > 0,
    count: qrIds.length,
    message: (count: number) => (
      <>
        <strong>{`${count} kit${count > 1 ? "s hold" : " holds"}`}</strong>{" "}
        assets that are out of service.
      </>
    ),
    description,
    onResolve: () => removeItemsFromList(qrIds),
  };
}

/**
 * The blocker for kits holding only archived assets. Resolving it drops those
 * kits' rows by code.
 *
 * @param qrIds - Codes of the kits from {@link kitIdsWithOnlyArchivedAssetsOf}
 * @param removeItemsFromList - Drops rows by code
 * @param description - Why there is nothing in them for the drawer's action
 * @returns The blocker config, id `kits-only-archived`
 */
export function kitsOnlyArchivedBlocker(
  qrIds: string[],
  removeItemsFromList: (qrIds: string[]) => void,
  description: string
): BlockerConfig {
  return {
    id: "kits-only-archived",
    condition: qrIds.length > 0,
    count: qrIds.length,
    message: (count: number) => (
      <>
        <strong>{`${count} kit${count > 1 ? "s hold" : " holds"}`}</strong> only
        archived assets.
      </>
    ),
    description,
    onResolve: () => removeItemsFromList(qrIds),
  };
}

/**
 * Builds the slice-to-kit lookup {@link findAssetScansCoveredByKits} reads,
 * from a booking drawer's expected-asset list (one entry per slice, with the
 * kit that slice came through, or `null` for a standalone slice).
 *
 * @param expectedAssets - The drawer's expected slices
 * @returns Map keyed by asset id to the kit of each of its slices
 */
export function sliceKitIdsByAssetId(
  expectedAssets: ReadonlyArray<{ id: string; kitId?: string | null }>
): Map<string, Array<string | null>> {
  const byAsset = new Map<string, Array<string | null>>();
  for (const slice of expectedAssets) {
    const kits = byAsset.get(slice.id) ?? [];
    kits.push(slice.kitId ?? null);
    byAsset.set(slice.id, kits);
  }
  return byAsset;
}

/**
 * The assets whose own scan adds nothing because kits scanned alongside it
 * already cover every slice the asset has on the booking. A slice of its own
 * (a standalone pool slice, or one through a kit not scanned) is something
 * only the asset scan reaches, so that scan is kept.
 *
 * @param args.assetIds - The scanned assets
 * @param args.scannedKitIds - The scanned kits
 * @param args.sliceKitIdsByAssetId - Each booked asset's slices, by the kit
 *   each came through (`null` = standalone), from {@link sliceKitIdsByAssetId}
 * @returns The ids of the redundant asset scans
 */
export function findAssetScansCoveredByKits({
  assetIds,
  scannedKitIds,
  sliceKitIdsByAssetId: slicesByAsset,
}: {
  assetIds: readonly string[];
  scannedKitIds: ReadonlySet<string>;
  sliceKitIdsByAssetId: ReadonlyMap<string, ReadonlyArray<string | null>>;
}): string[] {
  return assetIds.filter((assetId) => {
    const sliceKits = slicesByAsset.get(assetId) ?? [];
    return (
      sliceKits.length > 0 &&
      sliceKits.every((kitId) => kitId !== null && scannedKitIds.has(kitId))
    );
  });
}

/**
 * The fields of a booking drawer's expected slice that
 * {@link resolvePendingQtySliceForAssetScan} reads. Individual slices carry
 * no `remaining`, so they never match.
 *
 * `remaining` is booked minus logged, so it also counts units that never
 * left. `unitsOut` is what the slice still has off the shelf on its current
 * trip, the figure the server holds a slice's check-in to. The check-in
 * loader always sends it; a list without it (the check-out drawer's) is
 * judged by `remaining` alone.
 */
type ExpectedSliceForScan =
  | {
      kind: "QUANTITY_TRACKED";
      id: string;
      bookingAssetId: string;
      kitId?: string | null;
      remaining: number;
      unitsOut?: number;
    }
  | { kind: "INDIVIDUAL"; id: string; bookingAssetId: string };

/** A quantity-tracked expected slice, as {@link ExpectedSliceForScan} reads it. */
type PendingQtySlice = Extract<
  ExpectedSliceForScan,
  { kind: "QUANTITY_TRACKED" }
>;

/**
 * The pending quantity-tracked slice a scan of the asset itself targets,
 * when the scan names no slice of its own. The order of an asset's sibling
 * slices in the expected list is not stable, so the first match is not
 * enough: a kit slice listed first would take the asset scan too, and the
 * standalone slice it was meant for would never be submitted.
 *
 * Only a slice with units still to reconcile AND units out on its current
 * trip can take the scan: the server refuses a return against a slice whose
 * units never left, so a standalone slice that was never checked out must not
 * win over a kit slice that is out.
 *
 * Preference, among those slices:
 * 1. a standalone slice (`kitId` null)
 * 2. a slice through a kit that was not scanned (the kit's scan reaches the rest)
 * 3. the first pending slice
 *
 * @param assetId - The scanned asset
 * @param expectedAssets - The drawer's expected slices
 * @param scannedKitIds - Kits scanned in the same session, whose slices
 *   their own scans already reach
 * @returns The slice, or `undefined` for an individual asset or a pool with
 *   nothing pending or nothing out
 */
export function resolvePendingQtySliceForAssetScan(
  assetId: string,
  expectedAssets: ReadonlyArray<ExpectedSliceForScan>,
  scannedKitIds: ReadonlySet<string> = new Set()
): PendingQtySlice | undefined {
  const pending = expectedAssets.filter(
    (slice): slice is PendingQtySlice =>
      slice.kind === "QUANTITY_TRACKED" &&
      slice.id === assetId &&
      slice.remaining > 0 &&
      (slice.unitsOut === undefined || slice.unitsOut > 0)
  );
  return (
    pending.find((slice) => !slice.kitId) ??
    pending.find((slice) => !!slice.kitId && !scannedKitIds.has(slice.kitId)) ??
    pending[0]
  );
}

/**
 * Units a check-in of one quantity-tracked slice can bring back: its units
 * still to reconcile, capped by the units it has out on its current trip. The
 * drawer seeds a newly scanned slice's return quantity with this, so the
 * default is one the server accepts: it refuses a return of units that never
 * left. A list without `unitsOut` (the check-out drawer's) reads `remaining`.
 *
 * @param slice - The slice's `remaining` and, from the check-in loader,
 *   `unitsOut`
 * @returns The units to seed, never negative
 */
export function returnableUnitsOfSlice(slice: {
  remaining: number;
  unitsOut?: number;
}): number {
  return Math.max(
    0,
    Math.min(slice.remaining, slice.unitsOut ?? slice.remaining)
  );
}
