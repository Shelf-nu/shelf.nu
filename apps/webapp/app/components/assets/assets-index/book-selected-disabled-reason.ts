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
import { isOutOfService, outOfServiceAssetsRefusal } from "@shelf/labels";
import type { OutOfServiceFix } from "@shelf/labels";
import { isDirectBookingBlockedByKit } from "~/modules/asset/utils";
import { isSelectingAllItems } from "~/utils/list";

/** The fields of a selected asset the checks read. */
export type BookSelectedAsset = {
  id: string;
  title?: string;
  archivedAt?: Date | string | null;
  outOfServiceAt?: Date | string | null;
  availableToBook?: boolean;
} & NonNullable<Parameters<typeof isDirectBookingBlockedByKit>[0]>;

/**
 * Titles of the selected rows that are out of service and not archived (the
 * archived check speaks for those). Both index queries, simple and advanced,
 * select `title`, `archivedAt` and `outOfServiceAt`.
 *
 * @param rows - The selected index rows, without the select-all marker
 * @returns Their titles, in selection order
 */
export function outOfServiceTitlesOf(
  rows: readonly Pick<
    BookSelectedAsset,
    "id" | "title" | "archivedAt" | "outOfServiceAt"
  >[]
): string[] {
  return rows
    .filter((row) => !row.archivedAt && isOutOfService(row))
    .map((row) => String(row.title));
}

/**
 * The way out an out-of-service refusal ends with, as the server picks it
 * (`assertAssetsAreInService`): a single asset has no list to be removed from,
 * so it is put back in service; a larger selection drops the rows.
 *
 * @param selection - The selection, the select-all marker included
 */
export function outOfServiceFixFor(
  selection: readonly { id: string }[]
): Extract<OutOfServiceFix, "put-back" | "remove-from-list"> {
  return selection.length > 1 ? "remove-from-list" : "put-back";
}

/** Shown on the menu under "select all". */
export const BOOK_UNDER_SELECT_ALL_REASON =
  'Booking works on the assets you select on this page. Clear "select all" and pick the assets to book.';

/**
 * The reason the "Book" menu is disabled, or `false` when it is enabled.
 *
 * @param args.selectedAssets - The selection, possibly holding the
 *   `ALL_SELECTED_KEY` marker
 * @param args.canPutBack - Whether the reader holds the asset
 *   `out-of-service` permission, which changes the out-of-service refusal
 * @returns `{ reason }` to show on the disabled button, or `false`
 */
export function resolveBookSelectedDisabledReason({
  selectedAssets,
  canPutBack,
}: {
  selectedAssets: readonly BookSelectedAsset[];
  canPutBack: boolean;
}): { reason: string } | false {
  if (!selectedAssets.length) {
    return { reason: "You must select at least 1 asset to book." };
  }

  // Under "select all" the selection holds this page's rows beside the marker,
  // so the per-asset checks below could not see the rest of the list.
  if (isSelectingAllItems([...selectedAssets])) {
    return { reason: BOOK_UNDER_SELECT_ALL_REASON };
  }

  /**
   * If any asset can't be booked outside of its kit.
   *
   * Only INDIVIDUAL assets qualify: a QUANTITY_TRACKED asset allocates a
   * slice of its pool per kit and keeps the remainder free for direct
   * bookings. See `isDirectBookingBlockedByKit`.
   */
  if (selectedAssets.some(isDirectBookingBlockedByKit)) {
    return {
      reason:
        "Cannot book assets directly because some of the assets are part of a kit.",
    };
  }

  /** If any selected asset is archived (frozen, can't be booked). */
  if (selectedAssets.some((asset) => !!asset.archivedAt)) {
    return {
      reason: "Some of the assets are archived. Reinstate them to book.",
    };
  }

  /**
   * Out-of-service assets in the selection, named in the sentence the server
   * refuses with.
   */
  const outOfServiceTitles = outOfServiceTitlesOf(selectedAssets);
  if (outOfServiceTitles.length > 0) {
    return {
      reason: outOfServiceAssetsRefusal({
        titles: outOfServiceTitles,
        action: "booking",
        fix: outOfServiceFixFor(selectedAssets),
        canPutBack,
      }),
    };
  }

  /** If any asset is marked as unavailable. */
  if (selectedAssets.some((asset) => !asset.availableToBook)) {
    return { reason: "Some of the assets are marked as unavailable." };
  }

  return false;
}
