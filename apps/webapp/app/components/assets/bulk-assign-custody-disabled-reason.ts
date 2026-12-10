/**
 * Why the asset index's bulk "Assign custody" (or "Take custody") item is
 * disabled for the current selection, if it is.
 *
 * Every reason that applies is named, in one string, so a selection blocked
 * twice (a kit member that is also out of service) says both at once instead
 * of revealing the second only after the first is fixed. The checks are
 * advisory: the server refuses the same requests, including under "select
 * all", whose rows are not loaded here.
 *
 * @see {@link file://./bulk-actions-dropdown.tsx} the menu
 * @see {@link file://./assets-index/book-selected-disabled-reason.ts} the
 *   "Book selection" counterpart, which names out-of-service assets the same way
 */
import {
  KIT_MEMBERS_CUSTODY_BLOCKED_REASON,
  outOfServiceAssetsRefusal,
} from "@shelf/labels";
import { outOfServiceTitlesOf } from "./assets-index/book-selected-disabled-reason";

/** Shown when a selected asset's custody belongs to its kit. */
export const CUSTODY_VIA_KIT_REASON =
  "Some of the selected assets have custody assigned via a kit. If you want to change their custody, please update the kit instead.";

/** Shown when a selected asset is in custody or checked out. */
export const NOT_AVAILABLE_FOR_CUSTODY_REASON =
  "Some of the selected assets are not available.";

/**
 * The reason bulk "Assign custody" is disabled, or `false` when it is enabled.
 *
 * @param args.selectedRows - The selected index rows; under "select all" the
 *   marker carries no `outOfServiceAt` and adds nothing
 * @param args.allAvailable - Every selected asset has status AVAILABLE (true
 *   under "select all", which the server checks)
 * @param args.someCustodyViaKit - A selected asset's kit is in custody or
 *   checked out
 * @param args.someIndividualKitMember - A selected asset is an individually
 *   tracked kit member, which takes custody through its kit
 * @returns `{ reason }` naming every reason that applies, or `false`
 */
export function resolveAssignCustodyDisabledReason({
  selectedRows,
  allAvailable,
  someCustodyViaKit,
  someIndividualKitMember,
}: {
  selectedRows: Parameters<typeof outOfServiceTitlesOf>[0];
  allAvailable: boolean;
  someCustodyViaKit: boolean;
  someIndividualKitMember: boolean;
}): { reason: string } | false {
  const reasons: string[] = [];

  if (someCustodyViaKit) {
    reasons.push(CUSTODY_VIA_KIT_REASON);
  } else if (someIndividualKitMember) {
    reasons.push(KIT_MEMBERS_CUSTODY_BLOCKED_REASON);
  }

  const outOfServiceTitles = outOfServiceTitlesOf(selectedRows);
  if (outOfServiceTitles.length > 0) {
    // "Remove them from the list" is the way out for every role, so the
    // sentence never depends on who may put an asset back.
    reasons.push(
      outOfServiceAssetsRefusal({
        titles: outOfServiceTitles,
        action: "custody",
        fix: "remove-from-list",
        canPutBack: false,
      })
    );
  }

  // An asset held by someone already says why; the kit reasons above cover a
  // member whose kit holds it.
  if (!allAvailable && !someCustodyViaKit) {
    reasons.push(NOT_AVAILABLE_FOR_CUSTODY_REASON);
  }

  return reasons.length > 0 ? { reason: reasons.join(" ") } : false;
}
