/**
 * Quantity-tracked slices in the scanner check-in drawer: which slice each
 * scan reaches, which slices a session puts in play, and the blockers raised
 * over the units typed for them.
 *
 * A slice can only be checked in for the units it has out on its current
 * trip ({@link returnableUnitsOfSlice}): the server refuses a return of units
 * that never left. Every decision here reads that figure, so a slice whose
 * booked units never went out is never activated, seeded or blocked on.
 *
 * Pure functions of the drawer's state, so they can be tested without
 * mounting the drawer.
 *
 * @see {@link file://./partial-checkin-drawer.tsx} the caller
 * @see {@link file://./scan-blocker-helpers.tsx} slice resolution and units
 */

import type { BookingExpectedAsset, ScanListItems } from "~/atoms/qr-scanner";
import { QUICK_CHECKIN_QR_PREFIX } from "~/atoms/qr-scanner";
import type { BlockerConfig } from "../blockers-factory";
import {
  parseDispositionState,
  type EnteredDisposition,
} from "./partial-checkin-final";
import type { ScanBlockers } from "./scan-blocker-helpers";
import {
  kitsOf,
  resolvePendingQtySliceForAssetScan,
  returnableUnitsOfSlice,
} from "./scan-blocker-helpers";

/** A slice's unit figures from the check-in loader. */
export type CheckinSliceUnits = {
  /** Booked minus logged; also counts units that never left. */
  remaining: number;
  /** Units out on the current trip; absent on the check-out drawer's list. */
  unitsOut?: number;
};

/**
 * Scanned-item key to the `BookingAsset` id that scan reaches, for every
 * asset row that reaches a quantity-tracked slice.
 */
export type SliceIdByScanKey = Readonly<Record<string, string>>;

/**
 * Whether a check-in can take this slice: it has units out to bring back.
 *
 * @param info - The slice's unit figures, or `undefined` when the loader
 *   sent none (an individual asset)
 * @returns `true` when the slice has returnable units
 */
export function canCheckInSlice(info: CheckinSliceUnits | undefined): boolean {
  return !!info && returnableUnitsOfSlice(info) > 0;
}

/**
 * Resolves the slice each scanned asset row reaches, keeping a real scan on
 * the slice it first resolved to.
 *
 * A bare scan of a pool asset names no slice, so it is resolved from the
 * expected list. That list is reseeded whenever the loader refreshes, and a
 * fresh resolution can pick a different slice (a standalone slice that now
 * has units out wins over the kit slice the scan took), which would move the
 * scan and drop what the operator typed for the first slice. So a pin holds
 * while its slice is still on the list with units out and no scanned kit
 * covers it; otherwise the scan is resolved again.
 *
 * A ticked row ("Check in without scanning") names its slice in its key, and
 * a payload carrying `bookingAssetId` names it there; both are taken as is.
 * Removed scans drop out because only the current rows are walked.
 *
 * @param args.items - The scanned-items map
 * @param args.expectedAssets - The drawer's expected slices
 * @param args.previousPins - What this returned on the previous render
 * @returns The slice each asset row reaches; rows reaching none are absent
 */
export function pinAssetScanSlices({
  items,
  expectedAssets,
  previousPins,
}: {
  items: ScanListItems;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
  previousPins: SliceIdByScanKey;
}): Record<string, string> {
  const scannedKitIds = new Set(kitsOf(items).map((kit) => kit.id));
  const sliceByBookingAssetId = new Map(
    expectedAssets.map((slice) => [slice.bookingAssetId, slice])
  );
  const pins: Record<string, string> = {};

  for (const [key, item] of Object.entries(items)) {
    if (!item || item.error || item.type !== "asset") continue;
    if (key.startsWith(QUICK_CHECKIN_QR_PREFIX)) {
      pins[key] = key.slice(QUICK_CHECKIN_QR_PREFIX.length);
      continue;
    }
    const data = item.data as
      | { id?: string; bookingAssetId?: string }
      | undefined;
    if (data?.bookingAssetId) {
      pins[key] = data.bookingAssetId;
      continue;
    }
    const assetId = data?.id;
    if (!assetId) continue;

    const previous = previousPins[key];
    const pinned = previous ? sliceByBookingAssetId.get(previous) : undefined;
    if (
      previous &&
      pinned?.kind === "QUANTITY_TRACKED" &&
      pinned.id === assetId &&
      returnableUnitsOfSlice(pinned) > 0 &&
      !(pinned.kitId && scannedKitIds.has(pinned.kitId))
    ) {
      pins[key] = previous;
      continue;
    }

    const resolved = resolvePendingQtySliceForAssetScan(
      assetId,
      expectedAssets,
      scannedKitIds
    );
    if (resolved) pins[key] = resolved.bookingAssetId;
  }
  return pins;
}

/**
 * The quantity-tracked slices this session puts in play, and the scanned
 * row that put each one there (what a blocker removes to resolve it).
 *
 * An asset row activates the slice {@link pinAssetScanSlices} gave it. A
 * scanned kit activates each slice that came through that kit. Either way
 * only a slice with units out is activated: a kit member whose units never
 * left has nothing to return, so it gets no quantity input and raises no
 * blocker.
 *
 * @param args.items - The scanned-items map
 * @param args.expectedAssets - The drawer's expected slices
 * @param args.sliceIdByScanKey - From {@link pinAssetScanSlices}
 * @param args.qtyInfoByBookingAssetId - The loader's per-slice figures
 * @returns The activated slice ids, and the first row activating each
 */
export function activateCheckinQtySlices({
  items,
  expectedAssets,
  sliceIdByScanKey,
  qtyInfoByBookingAssetId,
}: {
  items: ScanListItems;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
  sliceIdByScanKey: SliceIdByScanKey;
  qtyInfoByBookingAssetId: Readonly<
    Record<string, CheckinSliceUnits | undefined>
  >;
}): {
  activated: Set<string>;
  qrIdByBookingAssetId: Map<string, string>;
} {
  const activated = new Set<string>();
  const qrIdByBookingAssetId = new Map<string, string>();
  const activate = (bookingAssetId: string | undefined, qrId: string) => {
    if (!bookingAssetId) return;
    if (!canCheckInSlice(qtyInfoByBookingAssetId[bookingAssetId])) return;
    activated.add(bookingAssetId);
    if (!qrIdByBookingAssetId.has(bookingAssetId)) {
      qrIdByBookingAssetId.set(bookingAssetId, qrId);
    }
  };

  for (const [qrId, item] of Object.entries(items)) {
    if (!item || item.error) continue;
    if (item.type === "asset") {
      activate(sliceIdByScanKey[qrId], qrId);
      continue;
    }
    // The per-slice `kitId` from the loader is the link between a scanned
    // kit and its slices, not the kit payload's member list.
    if (item.type === "kit") {
      const kitId = (item.data as { id?: string } | undefined)?.id;
      if (!kitId) continue;
      for (const slice of expectedAssets) {
        if (slice.kind === "QUANTITY_TRACKED" && slice.kitId === kitId) {
          activate(slice.bookingAssetId, qrId);
        }
      }
    }
  }
  return { activated, qrIdByBookingAssetId };
}

/**
 * Bare scans of a pool asset that reach no slice: the asset still has booked
 * units to reconcile, but none of its slices has units out on this trip.
 *
 * Such a scan gets no quantity input and moves nothing, so it must raise its
 * own blocker and stay out of the submitted asset ids. A pool with nothing
 * left to reconcile (every slice's `remaining` is 0) is left to the
 * already-checked-in handling, and ticked rows and scans naming their slice
 * are never bare.
 *
 * @param args.items - The scanned-items map
 * @param args.expectedAssets - The drawer's expected slices
 * @param args.sliceIdByScanKey - From {@link pinAssetScanSlices}
 * @returns The scanned-item keys and the asset ids of those scans
 */
export function bareQtyScansWithNothingOut({
  items,
  expectedAssets,
  sliceIdByScanKey,
}: {
  items: ScanListItems;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
  sliceIdByScanKey: SliceIdByScanKey;
}): { qrIds: string[]; assetIds: string[] } {
  const qrIds: string[] = [];
  const assetIds = new Set<string>();
  for (const [key, item] of Object.entries(items)) {
    if (!item || item.error || item.type !== "asset") continue;
    if (key.startsWith(QUICK_CHECKIN_QR_PREFIX)) continue;
    if (sliceIdByScanKey[key]) continue;
    const data = item.data as
      | { id?: string; bookingAssetId?: string }
      | undefined;
    if (!data?.id || data.bookingAssetId) continue;
    const assetId = data.id;
    const hasUnreconciledSlice = expectedAssets.some(
      (slice) =>
        slice.kind === "QUANTITY_TRACKED" &&
        slice.id === assetId &&
        slice.remaining > 0
    );
    if (!hasUnreconciledSlice) continue;
    qrIds.push(key);
    assetIds.add(assetId);
  }
  return { qrIds, assetIds: [...assetIds] };
}

/**
 * The asset ids a check-in submits: every checkable asset, except a
 * quantity-tracked one none of whose slices is activated.
 *
 * A pool asset reaches the server only through a slice with units out on
 * this trip. A kit member or bare scan whose slices have nothing out would
 * otherwise go as a bare check-in the server refuses, failing the whole
 * batch. Individual assets are kept as they are.
 *
 * @param args.checkableAssetIds - Assets the drawer finds checkable
 * @param args.activatedQtyBookingAssetIds - From {@link activateCheckinQtySlices}
 * @param args.expectedAssets - The drawer's expected slices
 * @returns The checkable ids to submit, in their original order
 */
export function checkinAssetIdsToSubmit({
  checkableAssetIds,
  activatedQtyBookingAssetIds,
  expectedAssets,
}: {
  checkableAssetIds: ReadonlyArray<string>;
  activatedQtyBookingAssetIds: ReadonlySet<string>;
  expectedAssets: ReadonlyArray<BookingExpectedAsset>;
}): string[] {
  const qtyAssetIds = new Set<string>();
  const activatedQtyAssetIds = new Set<string>();
  for (const slice of expectedAssets) {
    if (slice.kind !== "QUANTITY_TRACKED") continue;
    qtyAssetIds.add(slice.id);
    if (activatedQtyBookingAssetIds.has(slice.bookingAssetId)) {
      activatedQtyAssetIds.add(slice.id);
    }
  }
  return checkableAssetIds.filter(
    (id) => !qtyAssetIds.has(id) || activatedQtyAssetIds.has(id)
  );
}

/**
 * Units entered for a slice across every input. Includes `returned`, so a
 * one-way slice with only a returned-unused entry counts as non-zero.
 */
function totalEntered(state: EnteredDisposition | undefined): number {
  const parsed = parseDispositionState(state);
  return parsed.primary + parsed.returned + parsed.lost + parsed.damaged;
}

/**
 * The check-in drawer's quantity blockers, over the activated slices:
 *
 * - `qty-no-quantity-entered`: nothing typed for a slice. Its row would
 *   submit a no-op.
 * - `qty-exceeds-units-out`: more typed than the slice has out on its
 *   current trip, which the server refuses.
 * - `qty-nothing-out-on-trip`: a bare pool scan that reaches no slice
 *   ({@link bareQtyScansWithNothingOut}); it would report a check-in while
 *   nothing moves.
 *
 * Resolving the first two removes the scanned row that activated the slice;
 * resolving the third removes only those bare scans, never a kit scan.
 *
 * @param args.activatedQtyBookingAssetIds - From {@link activateCheckinQtySlices}
 * @param args.qrIdByBookingAssetId - From {@link activateCheckinQtySlices}
 * @param args.dispositions - Entered units per slice id
 * @param args.qtyInfoByBookingAssetId - The loader's per-slice figures
 * @param args.nothingOutScanQrIds - From {@link bareQtyScansWithNothingOut}
 * @param args.removeItemsFromList - Drops rows by scanned-item key
 * @returns The blocker configs, in the order the drawer shows them
 */
export function buildCheckinQtyBlockers({
  activatedQtyBookingAssetIds,
  qrIdByBookingAssetId,
  dispositions,
  qtyInfoByBookingAssetId,
  nothingOutScanQrIds,
  removeItemsFromList,
}: {
  activatedQtyBookingAssetIds: ReadonlySet<string>;
  qrIdByBookingAssetId: ReadonlyMap<string, string>;
  dispositions: Readonly<Record<string, EnteredDisposition | undefined>>;
  qtyInfoByBookingAssetId: Readonly<
    Record<string, CheckinSliceUnits | undefined>
  >;
  nothingOutScanQrIds: ReadonlyArray<string>;
  removeItemsFromList: (qrIds: string[]) => void;
}): ScanBlockers {
  const activated = [...activatedQtyBookingAssetIds];
  const qrIdsOf = (bookingAssetIds: string[]) => [
    ...new Set(
      bookingAssetIds
        .map((id) => qrIdByBookingAssetId.get(id))
        .filter((qrId): qrId is string => Boolean(qrId))
    ),
  ];

  const zeroIds = activated.filter(
    (id) => totalEntered(dispositions[id]) === 0
  );
  const overIds = activated.filter((id) => {
    const info = qtyInfoByBookingAssetId[id];
    if (!info) return false;
    return totalEntered(dispositions[id]) > returnableUnitsOfSlice(info);
  });

  const blockerConfigs: BlockerConfig[] = [
    {
      id: "qty-no-quantity-entered",
      condition: zeroIds.length > 0,
      count: zeroIds.length,
      message: (count: number) => (
        <>
          <strong>{`${count} quantity-tracked asset${
            count > 1 ? "s have" : " has"
          }`}</strong>{" "}
          no quantity entered.
        </>
      ),
      description:
        "Enter a returned, consumed, lost or damaged quantity, or remove the scan.",
      onResolve: () => removeItemsFromList(qrIdsOf(zeroIds)),
    },
    {
      id: "qty-exceeds-units-out",
      condition: overIds.length > 0,
      count: overIds.length,
      message: (count: number) => (
        <>
          <strong>{`${count} quantity-tracked asset${
            count > 1 ? "s exceed" : " exceeds"
          }`}</strong>{" "}
          the units still out on this booking.
        </>
      ),
      description:
        "Reduce the entered values to the units still out, or remove the scan.",
      onResolve: () => removeItemsFromList(qrIdsOf(overIds)),
    },
    {
      id: "qty-nothing-out-on-trip",
      condition: nothingOutScanQrIds.length > 0,
      count: nothingOutScanQrIds.length,
      message: (count: number) => (
        <>
          <strong>{`${count} quantity-tracked asset${
            count > 1 ? "s have" : " has"
          }`}</strong>{" "}
          nothing out on this trip.
        </>
      ),
      description:
        "None of its units left on this booking's current trip, so there is nothing to check in. Remove the scan.",
      onResolve: () => removeItemsFromList([...nothingOutScanQrIds]),
    },
  ];
  return { blockerConfigs };
}
