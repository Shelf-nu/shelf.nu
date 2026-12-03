/**
 * Bulk Out-of-Service Dialog
 *
 * The asset index bulk dialogs for taking the selection out of service (one
 * reason and one optional expected-back date for every asset) and for putting
 * it back. One component, parameterised by `type`, posting to
 * `/api/assets/bulk-out-of-service` with the matching `intent`. "Select all"
 * works as for every bulk dialog: `BulkUpdateDialogContent` posts the
 * selection marker with the list's `currentSearchParams`, and clears the
 * selection on success.
 *
 * Rows the change does not apply to (quantity-tracked, archived, already in
 * that state) are skipped by the server, and its toast says how many changed
 * and how many were skipped and why.
 *
 * @see {@link file://../../routes/api+/assets.bulk-out-of-service.ts}
 * @see {@link file://../../modules/asset/out-of-service-messages.ts} the toast
 * @see {@link file://./bulk-archive-dialog.tsx} the dialog this follows
 */
import {
  OUT_OF_SERVICE_ACTION_LABELS,
  OUT_OF_SERVICE_REASON_MAX_LENGTH,
  OUT_OF_SERVICE_REASON_MIN_LENGTH,
} from "@shelf/labels";
import { useAtomValue } from "jotai";
import { useZorm } from "react-zorm";
import { bulkDialogAtom } from "~/atoms/bulk-update-dialog";
import {
  PUT_BACK_IN_SERVICE_INTENT,
  TAKE_OUT_OF_SERVICE_INTENT,
  TakeOutOfServiceSchema,
} from "~/modules/asset/out-of-service-schema";
import { BulkUpdateDialogContent } from "../bulk-update-dialog/bulk-update-dialog";
import Input from "../forms/input";
import { Button } from "../shared/button";
import { DateTimePicker } from "../shared/date-time-picker";

/** The two bulk dialog types, as the bulk menu opens them. */
export type BulkOutOfServiceDialogType =
  | "take-out-of-service"
  | "put-back-in-service";

/** The server's field errors, as `parseData` hands them back. */
type ValidationErrors = Partial<
  Record<"reason" | "until", { message?: string }>
>;

/** Ids that tie the reason field to its messages for assistive tech. */
const REASON_ERROR_ID = "bulk-out-of-service-reason-error";
const REASON_HINT_ID = "bulk-out-of-service-reason-hint";

/**
 * Renders one of the two bulk dialogs while the bulk menu has it open.
 *
 * Its content mounts per opening: the bulk menu stays mounted, and the form's
 * validation state lives in the content, so a reason refused in one opening
 * never shows in the next.
 *
 * @param props.type - "take-out-of-service" or "put-back-in-service"
 */
export default function BulkOutOfServiceDialog({
  type,
}: {
  type: BulkOutOfServiceDialogType;
}) {
  const isOpen = useAtomValue(bulkDialogAtom)[type] === true;
  return isOpen ? <BulkOutOfServiceDialogContent type={type} /> : null;
}

/**
 * The open dialog: its form, fields and validation.
 *
 * @param props.type - "take-out-of-service" or "put-back-in-service"
 */
function BulkOutOfServiceDialogContent({
  type,
}: {
  type: BulkOutOfServiceDialogType;
}) {
  const zo = useZorm("BulkOutOfService", TakeOutOfServiceSchema);
  const isTakeOut = type === "take-out-of-service";

  return (
    <BulkUpdateDialogContent
      // Putting back carries no fields, so the browser has nothing to check.
      ref={isTakeOut ? zo.ref : undefined}
      type={type}
      className="lg:w-[480px]"
      title={
        isTakeOut
          ? OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT
          : OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK
      }
      description={
        isTakeOut
          ? "Take the selected assets out of service with one reason and expected-back date. Nothing new can start on them until they are put back. Quantity-tracked, archived and already out-of-service assets are skipped."
          : "Put the selected assets back in service. Their reasons and expected-back dates are cleared. Assets that are archived or not out of service are skipped."
      }
      actionUrl="/api/assets/bulk-out-of-service"
      arrayFieldId="assetIds"
    >
      {({
        fetcherError,
        fetcherErrorAdditionalData,
        disabled,
        handleCloseDialog,
      }) => {
        const serverErrors = fetcherErrorAdditionalData?.validationErrors as
          | ValidationErrors
          | undefined;
        const reasonError =
          zo.errors.reason()?.message || serverErrors?.reason?.message;
        const untilError =
          zo.errors.until()?.message || serverErrors?.until?.message;
        // A refusal that is not about one field (no permission, nothing
        // selected) shows on its own line.
        const refusal = fetcherError && !serverErrors ? fetcherError : null;

        return (
          <div className="modal-content-wrapper flex flex-col gap-4">
            <input
              type="hidden"
              name="intent"
              value={
                isTakeOut
                  ? TAKE_OUT_OF_SERVICE_INTENT
                  : PUT_BACK_IN_SERVICE_INTENT
              }
            />

            {isTakeOut ? (
              <>
                <div className="flex flex-col gap-1">
                  <Input
                    name={zo.fields.reason()}
                    inputType="textarea"
                    label="Reason"
                    placeholder="For example: sent for the yearly calibration."
                    rows={3}
                    required
                    characterLimit={OUT_OF_SERVICE_REASON_MAX_LENGTH}
                    disabled={disabled}
                    error={reasonError}
                    hideErrorText
                    aria-describedby={
                      reasonError
                        ? `${REASON_HINT_ID} ${REASON_ERROR_ID}`
                        : REASON_HINT_ID
                    }
                  />
                  <p id={REASON_HINT_ID} className="text-sm text-gray-500">
                    Between {OUT_OF_SERVICE_REASON_MIN_LENGTH} and{" "}
                    {OUT_OF_SERVICE_REASON_MAX_LENGTH} characters, the same for
                    every asset.
                  </p>
                  {reasonError ? (
                    <p id={REASON_ERROR_ID} className="text-sm text-error-500">
                      {reasonError}
                    </p>
                  ) : null}
                </div>

                <DateTimePicker
                  mode="date"
                  name={zo.fields.until()}
                  label="Expected back (optional)"
                  clearable
                  disabled={disabled}
                  error={untilError}
                />
              </>
            ) : null}

            {refusal ? (
              <p role="alert" className="text-sm text-error-500">
                {refusal}
              </p>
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
                {isTakeOut
                  ? OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT
                  : OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK}
              </Button>
            </div>
          </div>
        );
      }}
    </BulkUpdateDialogContent>
  );
}
