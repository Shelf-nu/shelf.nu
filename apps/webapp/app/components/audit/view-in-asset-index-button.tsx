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
import { ExternalLinkIcon } from "@radix-ui/react-icons";
import { useAtomValue } from "jotai";
import { selectedBulkItemsAtom } from "~/atoms/list";
import { Button } from "~/components/shared/button";
import { resolveAssetIdFilterLink } from "~/modules/asset/id-filter";

/**
 * The icon the app's other links use for "opens elsewhere", small enough to
 * sit inline with the title.
 */
const LINK_ICON = <ExternalLinkIcon className="size-3.5" aria-hidden />;

/**
 * The link takes the title's text colour, not the link variant's, and shows a
 * background around the icon on hover so it reads as a control.
 */
const LINK_CLASS_NAME =
  "rounded p-1 text-inherit hover:bg-gray-100 hover:text-inherit";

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
        className={LINK_CLASS_NAME}
        aria-label="View in asset list"
        disabled={{ title: "View in asset list", reason: link.reason }}
      >
        {LINK_ICON}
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
      className={LINK_CLASS_NAME}
      aria-label={label}
      tooltip={tooltip}
    >
      {LINK_ICON}
    </Button>
  );
}
