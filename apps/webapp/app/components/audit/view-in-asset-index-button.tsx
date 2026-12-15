/**
 * View In Asset Index Button
 *
 * Sits in the header of the audit overview's asset list and opens the asset
 * index filtered to the audit's assets, where the index's bulk actions apply to
 * them. It follows the list: the status filter and search decide which assets
 * are listed, and ticking rows narrows the link to the selection.
 *
 * @see {@link file://./../../modules/asset/id-filter.ts}
 * @see {@link file://./../../routes/_layout+/audits.$auditId.overview.tsx}
 */
import { useAtomValue } from "jotai";
import { selectedBulkItemsAtom } from "~/atoms/list";
import { Button } from "~/components/shared/button";
import { resolveAssetIdFilterLink } from "~/modules/asset/id-filter";

/**
 * Link to the asset index, filtered to the selected rows or, with nothing
 * selected, to every listed asset. Disabled with the reason when there is
 * nothing to view or the assets exceed what one link can carry.
 *
 * @param props.assetIds - The ids of every asset the list shows
 */
export function ViewInAssetIndexButton({ assetIds }: { assetIds: string[] }) {
  const selectedItems = useAtomValue(selectedBulkItemsAtom);
  const link = resolveAssetIdFilterLink({
    listedIds: assetIds,
    selectedIds: selectedItems.map((item) => item.id),
  });

  if (link.kind === "disabled") {
    return (
      <Button
        type="button"
        variant="secondary"
        disabled={{ reason: link.reason }}
      >
        View in asset index
      </Button>
    );
  }

  return (
    <Button to={link.href} variant="secondary">
      {link.selectionOnly
        ? `View ${link.count} selected in asset index`
        : "View in asset index"}
    </Button>
  );
}
