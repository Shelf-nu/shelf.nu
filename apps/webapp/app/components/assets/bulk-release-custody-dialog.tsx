/**
 * Bulk "Release custody" dialog on the assets index.
 *
 * Releases custody of the selected assets through
 * `/api/assets/bulk-release-custody`. That route expands "select all" to every
 * asset the filters match and skips quantity-tracked assets, which need a unit
 * count per asset that this dialog cannot ask for. The dialog says so before
 * the user confirms, with the shared warning the other bulk dialogs use.
 *
 * @see {@link file://./quantity-tracked-skip-warning.tsx}
 * @see {@link file://../../routes/api+/assets.bulk-release-custody.ts}
 */
import { useAtomValue } from "jotai";
import { useZorm } from "react-zorm";
import { z } from "zod";
import { selectedBulkItemsAtom } from "~/atoms/list";
import { AssetQuantitiesSchema } from "~/utils/asset-quantities-schema";
import { MAX_LIST_ITEMS } from "~/utils/zod";
import { QuantityTrackedSkipWarning } from "./quantity-tracked-skip-warning";
import { BulkUpdateDialogContent } from "../bulk-update-dialog/bulk-update-dialog";
import { Button } from "../shared/button";

/** The fields the dialog posts to the bulk release route. */
export const BulkReleaseCustodySchema = z.object({
  assetIds: z.array(z.string()).max(MAX_LIST_ITEMS).min(1),
  /**
   * Units per quantity-tracked asset, sent only by the scanner, which shows a
   * quantity input on each scanned row. This dialog selects rows on the assets
   * index, where there is nowhere to say how many units come back, so it sends
   * nothing and those assets keep being skipped.
   */
  quantities: AssetQuantitiesSchema,
});

/** The bulk release custody dialog, opened from the assets index bulk menu. */
export default function BulkReleaseCustodyDialog() {
  const zo = useZorm("BulkReleaseCustody", BulkReleaseCustodySchema);

  const selectedItems = useAtomValue(selectedBulkItemsAtom);

  return (
    <BulkUpdateDialogContent
      ref={zo.ref}
      type="release-custody"
      title="Release custody of assets"
      description="Are you sure you want to release custody of all selected assets?"
      actionUrl="/api/assets/bulk-release-custody"
      arrayFieldId="assetIds"
    >
      {({ disabled, handleCloseDialog, fetcherError }) => (
        <div className="modal-content-wrapper">
          <QuantityTrackedSkipWarning
            selectedItems={selectedItems}
            instead="Quantity-tracked assets must have custody released individually."
          />
          {fetcherError ? (
            <p className="mb-2 text-sm text-error-500">{fetcherError}</p>
          ) : null}

          <div className="flex gap-3">
            <Button
              type="button"
              variant="secondary"
              width="full"
              disabled={disabled}
              onClick={handleCloseDialog}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              width="full"
              disabled={disabled}
            >
              Confirm
            </Button>
          </div>
        </div>
      )}
    </BulkUpdateDialogContent>
  );
}
