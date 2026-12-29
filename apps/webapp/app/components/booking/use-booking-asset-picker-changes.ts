/**
 * The state of a booking's Manage assets picker that decides what a save
 * sends: which booked rows the user unticked, which quantities the user set,
 * and whether there is anything to save.
 *
 * The picker's rows reload while it is open (a search, a page change, a
 * refused save), and a reload can carry what someone else did to the booking.
 * This hook keeps the user's changes apart from those: the rules themselves
 * are pure and live in `picker-changes.ts`.
 *
 * @see {@link file://./../../modules/booking/picker-changes.ts}
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-assets.tsx}
 * @see {@link file://./use-keep-out-items-ticked.ts} the rule for rows that are out
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { selectedBulkItemsAtom } from "~/atoms/list";
import type { ListItemData } from "~/components/list/list-item";
import {
  bookedQuantitiesOfTickedRows,
  hasPickerChanges,
  itemsRemovedByUser,
  newlyBookedItems,
  withBookedQuantitiesShown,
} from "~/modules/booking/picker-changes";
import { withItemsTicked } from "~/modules/booking/picker-removal-guard";

/** A standalone row of the booking, as the picker's loader returns it. */
export type BookedPickerRow = {
  asset: ListItemData;
  /** Units the row books. */
  quantity: number;
  /** Whether the asset is quantity-tracked, so the row has a quantity input. */
  isQuantityTracked: boolean;
};

/** The quantity of each quantity-tracked row, by asset id. */
function quantitiesByAssetId(rows: BookedPickerRow[]): Record<string, number> {
  return Object.fromEntries(
    rows
      .filter((row) => row.isQuantityTracked)
      .map((row) => [row.asset.id, row.quantity])
  );
}

/**
 * Tracks what the user changed in the Manage assets picker.
 *
 * @param bookedRows - The booking's standalone rows, as last loaded. Pass a
 *   memoized array: a new one on every render re-runs the tick-on-reload check
 * @returns What the picker shows and what its form submits:
 *   - `removedAssets`: booked rows the user unticked (`removedAssetIds`)
 *   - `quantities`: quantities the user set (`quantities`)
 *   - `bookedQuantities`: booked quantities of the other ticked rows, a row
 *     that left the booking included at its last quantity
 *     (`bookedQuantities`, the action's fallback for a row it has to add)
 *   - `shownQuantities`: what each quantity input displays
 *   - `hasUnsavedChanges`: whether a save would change the booking
 *   - `setQuantity`: record a quantity the user typed
 *   - `onRowToggled`: call when a row click ticks or unticks a row
 */
export function useBookingAssetPickerChanges(bookedRows: BookedPickerRow[]) {
  const selected = useAtomValue(selectedBulkItemsAtom);
  const setSelected = useSetAtom(selectedBulkItemsAtom);

  const bookedAssets = useMemo(
    () => bookedRows.map((row) => row.asset),
    [bookedRows]
  );
  const bookedIds = useMemo(
    () => new Set(bookedAssets.map((asset) => asset.id)),
    [bookedAssets]
  );
  const bookedQuantityRows = useMemo(
    () =>
      bookedRows
        .filter((row) => row.isQuantityTracked)
        .map((row) => ({ assetId: row.asset.id, quantity: row.quantity })),
    [bookedRows]
  );
  const selectedIds = useMemo(
    () => new Set(selected.map((item) => item.id)),
    [selected]
  );

  /**
   * Ids the picker has shown as ticked because they are on the booking: the
   * rows it opened with, plus rows someone else added since. Only these can
   * be submitted as removed.
   */
  const [knownBookedIds, setKnownBookedIds] = useState(
    () => new Set(bookedRows.map((row) => row.asset.id))
  );
  useEffect(() => {
    // A reload can bring in an item someone else added. It is on the booking,
    // so it shows ticked; the user can still untick it on purpose afterwards.
    const added = newlyBookedItems(bookedAssets, knownBookedIds);
    if (added.length === 0) return;
    setKnownBookedIds(
      (prev) => new Set([...prev, ...added.map((asset) => asset.id)])
    );
    setSelected((prev) => withItemsTicked(prev, added));
  }, [bookedAssets, knownBookedIds, setSelected]);

  /**
   * The quantity each quantity-tracked row last had on the booking. Kept
   * after a row leaves: a row someone else took off the booking is still
   * ticked, and it keeps showing, and goes back with, the quantity the user
   * was looking at.
   */
  const [lastBookedQuantities, setLastBookedQuantities] = useState<
    Record<string, number>
  >(() => quantitiesByAssetId(bookedRows));
  useEffect(() => {
    setLastBookedQuantities((prev) => {
      const changed = bookedQuantityRows.some(
        (row) => prev[row.assetId] !== row.quantity
      );
      if (!changed) return prev;
      return {
        ...prev,
        ...Object.fromEntries(
          bookedQuantityRows.map((row) => [row.assetId, row.quantity])
        ),
      };
    });
  }, [bookedQuantityRows]);

  /**
   * The rows the quantity rules read: the booking's, plus each ticked row
   * that left it, at its last quantity.
   */
  const quantityRows = useMemo(
    () => [
      ...bookedQuantityRows,
      ...Object.entries(lastBookedQuantities)
        .filter(
          ([assetId]) => selectedIds.has(assetId) && !bookedIds.has(assetId)
        )
        .map(([assetId, quantity]) => ({ assetId, quantity })),
    ],
    [bookedQuantityRows, lastBookedQuantities, selectedIds, bookedIds]
  );

  /**
   * Quantities the user set, by asset id. A booked row the user did not edit
   * has no entry: it shows the booking's quantity and submits none, so a save
   * cannot write an old quantity over one someone else changed.
   */
  const [quantities, setQuantities] = useState<Record<string, number>>({});

  const setQuantity = useCallback((assetId: string, quantity: number) => {
    setQuantities((prev) => ({ ...prev, [assetId]: quantity }));
  }, []);

  const onRowToggled = useCallback(
    ({
      assetId,
      wasSelected,
      isQuantityTracked,
    }: {
      assetId: string;
      wasSelected: boolean;
      isQuantityTracked: boolean;
    }) => {
      if (wasSelected) {
        // An unticked row holds no quantity.
        setQuantities((prev) => {
          if (prev[assetId] === undefined) return prev;
          const next = { ...prev };
          delete next[assetId];
          return next;
        });
        return;
      }
      // A row new to the booking starts at 1. A booked row ticked again keeps
      // showing what the booking holds.
      if (isQuantityTracked && !bookedIds.has(assetId)) {
        setQuantity(assetId, 1);
      }
    },
    [bookedIds, setQuantity]
  );

  const removedAssets = useMemo(
    () =>
      itemsRemovedByUser({
        booked: bookedAssets,
        knownIds: knownBookedIds,
        selectedIds,
      }),
    [bookedAssets, knownBookedIds, selectedIds]
  );

  const shownQuantities = useMemo(
    () => withBookedQuantitiesShown(quantities, quantityRows),
    [quantities, quantityRows]
  );

  const bookedQuantities = useMemo(
    () =>
      bookedQuantitiesOfTickedRows({
        quantities,
        booked: quantityRows,
        selectedIds,
      }),
    [quantities, quantityRows, selectedIds]
  );

  const hasUnsavedChanges = hasPickerChanges({
    removedCount: removedAssets.length,
    selectedIds,
    bookedIds,
    quantities,
    booked: bookedQuantityRows,
  });

  return {
    removedAssets,
    quantities,
    bookedQuantities,
    shownQuantities,
    hasUnsavedChanges,
    setQuantity,
    onRowToggled,
  };
}
