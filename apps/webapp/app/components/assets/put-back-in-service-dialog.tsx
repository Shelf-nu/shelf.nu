/**
 * Put Back In Service Dialog
 *
 * The short confirmation for putting one asset back in service, opened from
 * the asset page's Actions menu and from its out-of-service card. Posts the
 * `put-back-in-service` intent to the asset page's action; the toast comes
 * from the action. A refusal (the asset is archived, or already back in
 * service) is shown in the dialog in the server's words.
 *
 * @see {@link file://../../routes/_layout+/assets.$assetId.tsx} the intent
 * @see {@link file://./take-out-of-service-dialog.tsx}
 */
import { useEffect } from "react";
import {
  OUT_OF_SERVICE_ACTION_LABELS,
  PUT_BACK_IN_SERVICE_RESULT,
} from "@shelf/labels";
import { useFetcher } from "react-router";
import { Button } from "~/components/shared/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/shared/modal";
import { useDisabled } from "~/hooks/use-disabled";
import { useFetcherOutcomeSinceOpen } from "~/hooks/use-fetcher-error-since-open";
import { PUT_BACK_IN_SERVICE_INTENT } from "~/modules/asset/out-of-service-schema";

/** Props for {@link PutBackInServiceDialog}. */
export type PutBackInServiceDialogProps = {
  assetId: string;
  assetTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Where focus goes when the dialog closes, for an opener that unmounts with
   * a menu.
   */
  returnFocusTo?: () => HTMLElement | null;
};

/**
 * Asks to confirm, then puts the asset back in service.
 *
 * @param props - See {@link PutBackInServiceDialogProps}
 */
export function PutBackInServiceDialog({
  assetId,
  assetTitle,
  open,
  onOpenChange,
  returnFocusTo,
}: PutBackInServiceDialogProps) {
  const fetcher = useFetcher({ key: `put-back-in-service-${assetId}` });
  const disabled = useDisabled(fetcher);
  const outcome = useFetcherOutcomeSinceOpen(fetcher, open);

  useEffect(() => {
    if (outcome.status === "accepted") onOpenChange(false);
  }, [outcome.status, onOpenChange]);

  const refusal =
    outcome.status === "rejected"
      ? outcome.message ||
        "The asset could not be put back in service. Try again."
      : null;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        onEscapeKeyDown={(event) => {
          if (disabled) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo?.();
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK}
          </AlertDialogTitle>
          <AlertDialogDescription>
            <strong>{assetTitle}</strong> goes back in service.{" "}
            {PUT_BACK_IN_SERVICE_RESULT.message}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <fetcher.Form method="POST" action={`/assets/${assetId}`}>
          <input
            type="hidden"
            name="intent"
            value={PUT_BACK_IN_SERVICE_INTENT}
          />
          {refusal ? (
            <p role="alert" className="mb-4 text-sm text-error-500">
              {refusal}
            </p>
          ) : null}
          <AlertDialogFooter>
            {/* Radix focuses its Cancel when the dialog opens. */}
            <AlertDialogCancel asChild>
              <Button type="button" variant="secondary" disabled={disabled}>
                Cancel
              </Button>
            </AlertDialogCancel>
            <Button type="submit" variant="primary" disabled={disabled}>
              {disabled ? "Saving..." : OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK}
            </Button>
          </AlertDialogFooter>
        </fetcher.Form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
