/**
 * Why the asset index's "Book" menu is disabled for the current selection,
 * if it is.
 *
 * Both of its actions, "Create booking" and "Add to existing booking", take
 * the selected asset ids as they are. Neither expands "select all" (the
 * `ALL_SELECTED_KEY` marker) into the whole filtered list the way the other
 * bulk actions do, so under "select all" the menu is disabled with a reason
 * rather than book only the loaded page, or nothing.
 *
 * @see {@link file://./book-selected-assets-dropdown.tsx} the menu
 * @see {@link file://../../../../../docs/select-all-pattern.md}
 */
import { isDirectBookingBlockedByKit } from "~/modules/asset/utils";
import { isSelectingAllItems } from "~/utils/list";

/** The fields of a selected asset the checks read. */
export type BookSelectedAsset = {
  id: string;
  archivedAt?: Date | string | null;
  availableToBook?: boolean;
} & NonNullable<Parameters<typeof isDirectBookingBlockedByKit>[0]>;

/** Shown on the menu under "select all". */
export const BOOK_UNDER_SELECT_ALL_REASON =
  'Booking works on the assets you select on this page. Clear "select all" and pick the assets to book.';

/**
 * The reason the "Book" menu is disabled, or `false` when it is enabled.
 *
 * @param args.selectedAssets - The selection, possibly holding the
 *   `ALL_SELECTED_KEY` marker
 * @returns `{ reason }` to show on the disabled button, or `false`
 */
export function resolveBookSelectedDisabledReason({
  selectedAssets,
}: {
  selectedAssets: readonly BookSelectedAsset[];
}): { reason: string } | false {
  if (!selectedAssets.length) {
    return { reason: "You must select at least 1 asset to book." };
  }

  // Under "select all" the selection holds only the marker, so none of the
  // per-asset checks below could see the rest of the list anyway.
  if (isSelectingAllItems([...selectedAssets])) {
    return { reason: BOOK_UNDER_SELECT_ALL_REASON };
  }

  const realAssets = selectedAssets;

  /**
   * If any asset can't be booked outside of its kit.
   *
   * Only INDIVIDUAL assets qualify: a QUANTITY_TRACKED asset allocates a
   * slice of its pool per kit and keeps the remainder free for direct
   * bookings. See `isDirectBookingBlockedByKit`.
   */
  if (realAssets.some(isDirectBookingBlockedByKit)) {
    return {
      reason:
        "Cannot book assets directly because some of the assets are part of a kit.",
    };
  }

  /** If any selected asset is archived (frozen, can't be booked). */
  if (realAssets.some((asset) => !!asset.archivedAt)) {
    return {
      reason: "Some of the assets are archived. Reinstate them to book.",
    };
  }

  /** If any asset is marked as unavailable. */
  if (realAssets.some((asset) => !asset.availableToBook)) {
    return { reason: "Some of the assets are marked as unavailable." };
  }

  return false;
}
