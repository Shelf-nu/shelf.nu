/**
 * Bulk Archive / Reinstate Dialog
 *
 * Confirmation dialog for archiving or reinstating the selected assets in one
 * action. Mirrors the bulk mark-availability dialog: a single component
 * parameterised by `type` ("archive" | "reinstate"), posting to the dedicated
 * `/api/assets/bulk-archive` route. Ineligible assets (checked out, in custody,
 * quantity-tracked, or already in the target state) are skipped server-side and
 * reported back in the success notification. See issue #382.
 *
 * @see {@link file://./../../routes/api+/assets.bulk-archive.ts}
 * @see {@link file://./bulk-mark-availability-dialog.tsx}
 */

import { ARCHIVE_SHORTFALL_LABELS } from "@shelf/labels";
import { useZorm } from "react-zorm";
import { z } from "zod";
import {
  CONFIRM_MODEL_SHORTFALL_FIELD,
  isModelShortfallMessage,
} from "~/modules/asset/archive-shortfall";
import { MAX_LIST_ITEMS } from "~/utils/zod";
import { BulkUpdateDialogContent } from "../bulk-update-dialog/bulk-update-dialog";
import { Button } from "../shared/button";

/**
 * Payload the bulk archive/reinstate dialog posts to
 * `/api/assets/bulk-archive`.
 *
 * @property assetIds - Selected asset ids. At least one is required. May be the
 *   single ALL_SELECTED_KEY marker, which the route resolves against the
 *   current filters via `resolveAssetIdsForBulkOperation`.
 * @property type - `"archive"` freezes the selection, `"reinstate"` restores
 *   it. The route branches on this to pick the service.
 */
export const BulkArchiveSchema = z.object({
  assetIds: z.string().array().max(MAX_LIST_ITEMS).min(1),
  type: z.enum(["archive", "reinstate"]),
});

/**
 * Renders the bulk archive/reinstate confirmation dialog.
 *
 * @param props.type - "archive" to archive the selection, "reinstate" to restore it.
 */
export default function BulkArchiveDialog({
  type,
}: {
  type: z.infer<typeof BulkArchiveSchema>["type"];
}) {
  const zo = useZorm("BulkArchive", BulkArchiveSchema);
  const isArchive = type === "archive";

  return (
    <BulkUpdateDialogContent
      ref={zo.ref}
      type={type}
      title={isArchive ? "Archive assets" : "Reinstate assets"}
      description={
        isArchive
          ? "Archive all selected assets. They will be hidden from your lists and can't be booked or assigned custody. Assets that are checked out, in custody, in a reserved or checked-out booking, quantity-tracked, or already archived are skipped. You can reinstate them at any time."
          : "Reinstate all selected assets. They return to your lists as they were before archiving: an asset that was not bookable or out of service stays that way. Assets that aren't archived are skipped."
      }
      actionUrl="/api/assets/bulk-archive"
      arrayFieldId="assetIds"
    >
      {({ fetcherError, disabled, handleCloseDialog }) => {
        /**
         * Archiving would leave a model reservation short (issue #382). That
         * is a question for the user, not a failure: show the warning and let
         * the same form go again with the confirmation set.
         */
        const needsShortfallConfirm =
          isArchive && isModelShortfallMessage(fetcherError);

        return (
          <div className="modal-content-wrapper">
            <input type="hidden" name="type" value={type} />
            {needsShortfallConfirm ? (
              <input
                type="hidden"
                name={CONFIRM_MODEL_SHORTFALL_FIELD}
                value="true"
              />
            ) : null}

            {needsShortfallConfirm ? (
              <p
                role="alert"
                className="mb-4 rounded border border-warning-200 bg-warning-50 p-3 text-sm text-warning-800"
              >
                {fetcherError}
              </p>
            ) : fetcherError ? (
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
              >
                {needsShortfallConfirm
                  ? ARCHIVE_SHORTFALL_LABELS.CONFIRM
                  : "Confirm"}
              </Button>
            </div>
          </div>
        );
      }}
    </BulkUpdateDialogContent>
  );
}
