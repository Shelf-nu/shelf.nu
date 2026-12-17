/**
 * View In Asset List Button
 *
 * A small icon link beside the title of the audit overview's asset list. It
 * opens the asset list filtered to the audit's assets, where the list's bulk
 * actions apply to them. It follows the audit list: the status filter and
 * search decide which assets are listed, and ticking rows narrows the link to
 * the selection.
 *
 * @see {@link file://./../../modules/asset/id-filter.ts}
 * @see {@link file://./../../routes/_layout+/audits.$auditId.overview.tsx}
 */
import { useAtomValue } from "jotai";
import { SquareArrowOutUpRightIcon } from "lucide-react";
import { selectedBulkItemsAtom } from "~/atoms/list";
import { Button } from "~/components/shared/button";
import { resolveAssetIdFilterLink } from "~/modules/asset/id-filter";

/**
 * An icon the size of the title's text, not a boxed button: the link leaves
 * the page, so it must not compete with the list's own actions.
 */
const ICON_BUTTON_CLASS_NAME =
  "rounded p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-900";

/** What the link does once it is followed; ends every tooltip. */
const DESTINATION_HINT = "where you can use bulk actions on them.";

/**
 * Icon link to the asset list, filtered to the selected rows or, with nothing
 * selected, to every listed asset. Its tooltip says which of the two it opens.
 * Disabled with the reason when there is nothing to view or the assets exceed
 * what one link can carry.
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
        variant="link"
        className={ICON_BUTTON_CLASS_NAME}
        aria-label="View in asset list"
        disabled={{ title: "View in asset list", reason: link.reason }}
      >
        <SquareArrowOutUpRightIcon className="size-4" aria-hidden />
      </Button>
    );
  }

  const label = link.selectionOnly
    ? `View ${link.count} selected in asset list`
    : "View in asset list";
  const tooltip = link.selectionOnly
    ? `${label}: opens the asset list filtered to the rows you selected, ${DESTINATION_HINT}`
    : `${label}: opens the asset list filtered to the assets listed here, ${DESTINATION_HINT} Select rows to view only those.`;

  return (
    <Button
      to={link.href}
      variant="link"
      className={ICON_BUTTON_CLASS_NAME}
      aria-label={label}
      tooltip={tooltip}
    >
      <SquareArrowOutUpRightIcon className="size-4" aria-hidden />
    </Button>
  );
}
