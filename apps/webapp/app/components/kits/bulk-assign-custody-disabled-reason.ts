/**
 * Why the kits index's bulk "Assign custody" (or "Take custody") item is
 * disabled for the current selection, if it is.
 *
 * A kit takes custody as one unit, so an out-of-service member refuses the
 * whole kit. Every reason that applies is named, in one string, so the reader
 * does not fix one only to meet the next.
 *
 * The checks are advisory: the server refuses the same requests. Under
 * "select all" the selection holds this page's kits beside the marker, so the
 * kits here are judged and the server judges the rest of the list.
 *
 * @see {@link file://./bulk-actions-dropdown.tsx} the menu
 * @see {@link file://./actions-dropdown.tsx} the kit page's own menu, which
 *   refuses with the same sentence
 * @see {@link file://./../assets/bulk-assign-custody-disabled-reason.ts} the
 *   assets counterpart
 */
import type { AssetStatus } from "@prisma/client";
import { kitsWithOutOfServiceAssetsRefusal } from "@shelf/labels";
import {
  outOfServiceKitMembers,
  type KitMemberOutOfServiceRow,
} from "~/modules/kit/out-of-service-members";
import { someKitMemberBlocksCustodyAssignment } from "~/utils/kits";
import { ALL_SELECTED_KEY } from "~/utils/list";

/** Shown when a member of a selected kit is in custody or checked out. */
export const KIT_MEMBER_HELD_REASON =
  "Some of the asset(s) inside this kits are either checked out or in custody. You need to resolve that before you can assign custody.";

/** Shown when a selected kit is in custody or checked out. */
export const KIT_NOT_AVAILABLE_REASON =
  "Some of the selected kits are not available.";

/**
 * A selected kits index row, narrowed to the fields the checks read. Only the
 * "select all" marker carries no more than its `id`.
 */
export type AssignCustodyKitRow = {
  id: string;
  name?: string;
  status?: string;
  assetKits?: { asset: KitMemberOutOfServiceRow & { status: AssetStatus } }[];
};

/**
 * The reason bulk "Assign custody" is disabled, or `false` when it is enabled.
 *
 * @param args.selectedKits - The selection, possibly holding the
 *   `ALL_SELECTED_KEY` marker beside this page's rows
 * @param args.canPutBack - Whether the reader holds the asset
 *   `out-of-service` permission, which words the way out
 * @returns `{ reason }` naming every reason that applies, or `false`
 */
export function resolveKitAssignCustodyDisabledReason({
  selectedKits,
  canPutBack,
}: {
  selectedKits: readonly AssignCustodyKitRow[];
  canPutBack: boolean;
}): { reason: string } | false {
  const kits = selectedKits.filter((kit) => kit.id !== ALL_SELECTED_KEY);
  const allSelected = kits.length < selectedKits.length;

  const reasons: string[] = [];
  if (someKitMemberBlocksCustodyAssignment(kits)) {
    reasons.push(KIT_MEMBER_HELD_REASON);
  } else if (!allSelected && kits.some((kit) => kit.status !== "AVAILABLE")) {
    // Under "select all" the kits' statuses are the server's to judge.
    reasons.push(KIT_NOT_AVAILABLE_REASON);
  }

  const kitsOutOfService = kits
    .map((kit) => ({
      name: String(kit.name),
      outOfServiceTitles: outOfServiceKitMembers(
        (kit.assetKits ?? []).map((assetKit) => assetKit.asset)
      ).map((member) => member.title),
    }))
    .filter((kit) => kit.outOfServiceTitles.length > 0);
  if (kitsOutOfService.length > 0) {
    // The sentence the server refuses with, naming the kits and the members.
    reasons.push(
      kitsWithOutOfServiceAssetsRefusal({
        kits: kitsOutOfService,
        action: "custody",
        canPutBack,
      })
    );
  }

  return reasons.length > 0 ? { reason: reasons.join(" ") } : false;
}
