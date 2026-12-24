/**
 * Why the asset index's bulk "Assign custody" (or "Take custody") item is
 * disabled for the current selection, if it is.
 *
 * Every selected row is judged on its own and every reason that applies is
 * named once, in one string: a selection blocked twice (a kit member that is
 * also out of service, or a kit's asset next to a checked-out one) says both
 * at once instead of revealing the second only after the first is fixed.
 *
 * Quantity-tracked rows are judged as the server judges them
 * (`bulkCheckOutAssets`): out of service counts for every row, then the
 * quantity-tracked ones are skipped, so their status and their kits block
 * nothing. A selection of nothing else is refused, because every asset in it
 * would be skipped.
 *
 * The checks are advisory: the server refuses the same requests. Under
 * "select all" the selection holds this page's rows beside the marker, so the
 * rows here are judged and the server judges the rest of the list.
 *
 * @see {@link file://./bulk-actions-dropdown.tsx} the menu
 * @see {@link file://./assets-index/book-selected-disabled-reason.ts} the
 *   "Book selection" counterpart, which names out-of-service assets the same way
 */
import {
  KIT_MEMBERS_CUSTODY_BLOCKED_REASON,
  outOfServiceAssetsRefusal,
} from "@shelf/labels";
import {
  getRowKitStatus,
  isIndividualKitMember,
  isQuantityTracked,
} from "~/modules/asset/utils";
import { ALL_SELECTED_KEY } from "~/utils/list";
import {
  outOfServiceFixFor,
  outOfServiceTitlesOf,
} from "./assets-index/book-selected-disabled-reason";

/** Shown when a selected asset's custody belongs to its kit. */
export const CUSTODY_VIA_KIT_REASON =
  "Some of the selected assets have custody assigned via a kit. If you want to change their custody, please update the kit instead.";

/** Shown when a selected asset is in custody or checked out. */
export const NOT_AVAILABLE_FOR_CUSTODY_REASON =
  "Some of the selected assets are not available.";

/**
 * Shown when every selected asset is quantity-tracked. The sentence the server
 * refuses the same selection with.
 */
export const ONLY_QUANTITY_TRACKED_REASON =
  "All selected assets are quantity-tracked. Quantity-tracked assets must be assigned custody individually with a specific quantity.";

/** The fields of a selected index row the checks read, in either index mode. */
export type AssignCustodyRow = {
  status?: string;
} & Parameters<typeof outOfServiceTitlesOf>[0][number] &
  NonNullable<Parameters<typeof getRowKitStatus>[0]> &
  NonNullable<Parameters<typeof isIndividualKitMember>[0]>;

/**
 * The reason bulk "Assign custody" is disabled, or `false` when it is enabled.
 *
 * @param args.selectedRows - The selection, possibly holding the
 *   `ALL_SELECTED_KEY` marker beside this page's rows
 * @param args.canPutBack - Whether the reader holds the asset
 *   `out-of-service` permission, which words the way out for a single asset
 * @returns `{ reason }` naming every reason that applies, or `false`
 */
export function resolveAssignCustodyDisabledReason({
  selectedRows,
  canPutBack,
}: {
  selectedRows: readonly AssignCustodyRow[];
  canPutBack: boolean;
}): { reason: string } | false {
  const rows = selectedRows.filter((row) => row.id !== ALL_SELECTED_KEY);
  const allSelected = rows.length < selectedRows.length;
  const individualRows = rows.filter((row) => !isQuantityTracked(row));

  let someCustodyViaKit = false;
  let someKitMember = false;
  let someNotAvailable = false;
  for (const row of individualRows) {
    const kitStatus = getRowKitStatus(row);
    if (kitStatus !== null && kitStatus !== "AVAILABLE") {
      // The kit holds this asset, which is also why the asset itself is not
      // available: one reason covers the row.
      someCustodyViaKit = true;
      continue;
    }
    if (isIndividualKitMember(row)) someKitMember = true;
    // Under "select all" the statuses are the server's to judge.
    if (!allSelected && row.status !== "AVAILABLE") someNotAvailable = true;
  }

  const reasons: string[] = [];
  if (someCustodyViaKit) reasons.push(CUSTODY_VIA_KIT_REASON);
  if (someKitMember) reasons.push(KIT_MEMBERS_CUSTODY_BLOCKED_REASON);

  const outOfServiceTitles = outOfServiceTitlesOf(rows);
  if (outOfServiceTitles.length > 0) {
    // The sentence the server refuses the same selection with.
    reasons.push(
      outOfServiceAssetsRefusal({
        titles: outOfServiceTitles,
        action: "custody",
        fix: outOfServiceFixFor(selectedRows),
        canPutBack,
      })
    );
  }

  if (someNotAvailable) reasons.push(NOT_AVAILABLE_FOR_CUSTODY_REASON);

  // Under "select all" the rest of the list may hold individual assets.
  if (!allSelected && rows.length > 0 && individualRows.length === 0) {
    reasons.push(ONLY_QUANTITY_TRACKED_REASON);
  }

  return reasons.length > 0 ? { reason: reasons.join(" ") } : false;
}
