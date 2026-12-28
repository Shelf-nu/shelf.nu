/**
 * Keeps a booking picker's checked-out items ticked.
 *
 * In Manage assets a tick means "this item is on the booking", so unticking an
 * item takes it off. An item that is checked out on the booking must not leave
 * that way: a row click cannot untick it, and a bulk clear (the header
 * checkbox, the "N selected" clear) ticks it again. Checking it in, or Remove
 * on the booking page, is how it leaves; the server refuses the rest.
 *
 * @see {@link file://./../../routes/_layout+/bookings.$bookingId.overview.manage-assets.tsx}
 * @see {@link file://./../../modules/booking/picker-removal-guard.ts} `withOutItemsTicked`
 */
import { useEffect, useMemo } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { selectedBulkItemsAtom } from "~/atoms/list";
import type { ListItemData } from "~/components/list/list-item";
import { withOutItemsTicked } from "~/modules/booking/picker-removal-guard";
import { isSliceOutByMarker } from "~/modules/booking/slice-return";

/** A booked row as the picker holds it: its markers and the asset it books. */
export type PickerBookingRow = {
  checkedOutAt: Date | string | null;
  checkedInAt: Date | string | null;
  asset: ListItemData;
};

/**
 * Ticks the booking's checked-out items again whenever the selection loses
 * them, and tells the row click which items it may not untick.
 *
 * @param bookingRows - The rows the picker lists, with their slice markers
 * @returns `isLocked(assetId)`: true when the item is out and stays ticked
 */
export function useKeepOutItemsTicked(bookingRows: PickerBookingRow[]) {
  const outAssets = useMemo(
    () => bookingRows.filter(isSliceOutByMarker).map((row) => row.asset),
    [bookingRows]
  );
  const outAssetIds = useMemo(
    () => new Set(outAssets.map((asset) => asset.id)),
    [outAssets]
  );

  const selected = useAtomValue(selectedBulkItemsAtom);
  const setSelected = useSetAtom(selectedBulkItemsAtom);
  useEffect(() => {
    // Decided on the atom's current value, not this render's copy: the first
    // render can read the selection before the picker's seed fills it.
    setSelected((prev) => withOutItemsTicked(prev, outAssets));
  }, [outAssets, selected, setSelected]);

  return {
    isLocked: (assetId: string) => outAssetIds.has(assetId),
  };
}
