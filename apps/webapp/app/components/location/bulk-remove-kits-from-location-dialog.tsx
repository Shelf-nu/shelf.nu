import { useAtomValue } from "jotai";
import { useParams } from "react-router";
import { useZorm } from "react-zorm";
import z from "zod";
import { selectedBulkItemsCountAtom } from "~/atoms/list";
import { MAX_LIST_ITEMS } from "~/utils/zod";
import { BulkUpdateDialogContent } from "../bulk-update-dialog/bulk-update-dialog";
import { Button } from "../shared/button";

export const BulkRemoveKitsFromLocationSchema = z.object({
  kitIds: z
    .array(z.string())
    .max(MAX_LIST_ITEMS)
    .min(1, "Please select at least one kit."),
});

export default function BulkRemoveKitsFromLocationDialog() {
  const zo = useZorm(
    "BulkRemoveKitsFromLocation",
    BulkRemoveKitsFromLocationSchema
  );
  const totalSelectedItems = useAtomValue(selectedBulkItemsCountAtom);
  const { locationId } = useParams<{ locationId: string }>();

  return (
    <BulkUpdateDialogContent
      ref={zo.ref}
      type="trash"
      title={`Remove selected kits (${totalSelectedItems})`}
      arrayFieldId="kitIds"
      description={`Are you sure you want to remove ${totalSelectedItems} selected kit(s) from this location? All assets within the kits will also be removed.`}
      actionUrl={`/locations/${locationId}/kits`}
    >
      {({ fetcherError, disabled, handleCloseDialog }) => (
        <>
          <input type="hidden" name="intent" value="bulk-remove-kits" />

          {fetcherError ? (
            <p className="text-sm text-error-500">{fetcherError}</p>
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
              className="border-error-600 bg-error-600 hover:border-danger-hover hover:!bg-danger-hover"
            >
              Confirm
            </Button>
          </div>
        </>
      )}
    </BulkUpdateDialogContent>
  );
}
