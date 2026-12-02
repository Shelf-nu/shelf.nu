/**
 * Take Out Of Service Dialog
 *
 * The form for taking one asset out of service, opened from the asset page's
 * Actions menu: a required reason (with a live character count and the limits
 * from `@shelf/labels`) and an optional expected-back calendar date. Before
 * the member confirms, it says how many upcoming or ongoing bookings hold the
 * asset (from `GET /api/assets/:id/out-of-service-impact`): those bookings are
 * not changed, but cannot be reserved or checked out until the asset is back.
 *
 * Validated in the browser with the same schema the action parses
 * (`TakeOutOfServiceSchema`), with the server's field errors and refusals
 * shown as the fallback. The result toast comes from the action.
 *
 * @see {@link file://../../routes/_layout+/assets.$assetId.tsx} the intent
 * @see {@link file://../../routes/api+/assets.$assetId.out-of-service-impact.ts}
 * @see {@link file://../../modules/asset/out-of-service-schema.ts}
 */
import type { FormEvent } from "react";
import { useEffect, useReducer } from "react";
import {
  OUT_OF_SERVICE_ACTION_LABELS,
  OUT_OF_SERVICE_REASON_MAX_LENGTH,
  OUT_OF_SERVICE_REASON_MIN_LENGTH,
} from "@shelf/labels";
import { useFetcher } from "react-router";
import Input from "~/components/forms/input";
import { Button } from "~/components/shared/button";
import { DateTimePicker } from "~/components/shared/date-time-picker";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/shared/modal";
import useApiQuery from "~/hooks/use-api-query";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useDisabled } from "~/hooks/use-disabled";
import { useFetcherOutcomeSinceOpen } from "~/hooks/use-fetcher-error-since-open";
import {
  TAKE_OUT_OF_SERVICE_INTENT,
  TakeOutOfServiceSchema,
} from "~/modules/asset/out-of-service-schema";
import type { OutOfServiceImpactPayload } from "~/routes/api+/assets.$assetId.out-of-service-impact";
import { getValidationErrors } from "~/utils/http";
import type { DataOrErrorResponse } from "~/utils/http.server";

/** Props for {@link TakeOutOfServiceDialog}. */
export type TakeOutOfServiceDialogProps = {
  assetId: string;
  assetTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Where focus goes when the dialog closes: the menu row that opened it
   * unmounts with the menu, so the opener passes its visible trigger.
   */
  returnFocusTo?: () => HTMLElement | null;
};

/** What the impact route answers: the count, or a refusal. */
type ImpactResponse = Partial<OutOfServiceImpactPayload> & {
  error?: { message?: string } | null;
};

/**
 * The sentence about the bookings that hold the asset, or null when none do.
 *
 * @param count - Upcoming or ongoing bookings holding the asset
 * @returns The sentence for the dialog, or null for zero
 */
export function bookingsHoldingAssetSentence(count: number): string | null {
  if (count <= 0) return null;
  return count === 1
    ? "1 upcoming or ongoing booking holds this asset. It is not changed, but cannot be reserved or checked out until the asset is back in service."
    : `${count} upcoming or ongoing bookings hold this asset. They are not changed, but cannot be reserved or checked out until it is back in service.`;
}

/** The two fields' complaints, from the browser or from the server. */
type FieldErrors = { reason?: string; until?: string };

/** The form's own state for one opening. */
type FormState = {
  /** The `open` this state belongs to, to notice the next opening. */
  open: boolean;
  /** The schema's complaints, found before anything was sent. */
  clientErrors: FieldErrors;
  /**
   * The server answer the member has started editing away from. It stays
   * hidden until the next submit, which may answer the same way again.
   */
  dismissedAnswer: unknown;
};

type FormAction =
  | { type: "openChanged"; open: boolean }
  | { type: "submitted"; clientErrors: FieldErrors }
  /** `response` is the fetcher's raw last answer, never the filtered one. */
  | { type: "edited"; response: unknown };

function formReducer(state: FormState, action: FormAction): FormState {
  switch (action.type) {
    case "openChanged":
      return { open: action.open, clientErrors: {}, dismissedAnswer: null };
    case "submitted":
      return {
        ...state,
        clientErrors: action.clientErrors,
        dismissedAnswer: null,
      };
    case "edited":
      // Most keystrokes change nothing; keep the same state so they do not
      // re-render the dialog.
      return Object.keys(state.clientErrors).length === 0 &&
        state.dismissedAnswer === action.response
        ? state
        : { ...state, clientErrors: {}, dismissedAnswer: action.response };
  }
}

/**
 * Reads the form the way the action will, and names what it would refuse.
 *
 * @param form - The submitted form
 * @returns The complaint per field, empty when the schema accepts it
 */
function validateForm(form: HTMLFormElement): FieldErrors {
  const data = new FormData(form);
  const parsed = TakeOutOfServiceSchema.safeParse({
    reason: data.get("reason") ?? "",
    until: data.get("until") ?? null,
  });
  if (parsed.success) return {};
  const errors: FieldErrors = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0];
    if ((field === "reason" || field === "until") && !errors[field]) {
      errors[field] = issue.message;
    }
  }
  return errors;
}

/** Ids that tie the fields to their messages for assistive tech. */
const REASON_ERROR_ID = "take-out-of-service-reason-error";
const REASON_HINT_ID = "take-out-of-service-reason-hint";

/**
 * The dialog. Each opening starts empty and answers only what was sent from
 * that opening.
 *
 * @param props - See {@link TakeOutOfServiceDialogProps}
 */
export function TakeOutOfServiceDialog({
  assetId,
  assetTitle,
  open,
  onOpenChange,
  returnFocusTo,
}: TakeOutOfServiceDialogProps) {
  const fetcher = useFetcher<DataOrErrorResponse>({
    key: `take-out-of-service-${assetId}`,
  });
  const disabled = useDisabled(fetcher);
  const outcome = useFetcherOutcomeSinceOpen(fetcher, open);
  const [form, dispatch] = useReducer(formReducer, {
    open,
    clientErrors: {},
    dismissedAnswer: null,
  });
  // Each opening starts clean. Updated while rendering, so a stale error
  // never shows for a frame on the new opening.
  if (form.open !== open) dispatch({ type: "openChanged", open });
  const reasonRef = useAutoFocus<HTMLTextAreaElement>({ when: open });

  useEffect(() => {
    if (outcome.status === "accepted") onOpenChange(false);
  }, [outcome.status, onOpenChange]);

  const impact = useApiQuery<ImpactResponse>({
    api: `/api/assets/${assetId}/out-of-service-impact`,
    enabled: open,
  });
  const impactCount =
    typeof impact.data?.activeBookingCount === "number"
      ? impact.data.activeBookingCount
      : null;
  const impactFailed =
    !impact.isLoading &&
    impactCount === null &&
    Boolean(impact.error || impact.data);
  const impactSentence =
    impactCount !== null ? bookingsHoldingAssetSentence(impactCount) : null;

  // This opening's refusal, unless the member has edited since it arrived.
  const answer =
    outcome.status === "rejected" && fetcher.data !== form.dismissedAnswer
      ? fetcher.data
      : null;
  const serverErrors = getValidationErrors<typeof TakeOutOfServiceSchema>(
    answer?.error
  );
  const reasonError =
    form.clientErrors.reason || serverErrors?.reason?.message || undefined;
  const untilError =
    form.clientErrors.until || serverErrors?.until?.message || undefined;
  // A refusal that is not about one field: the asset is archived,
  // quantity-tracked or already out of service.
  const refusal =
    answer && !serverErrors
      ? outcome.message ||
        "The asset could not be taken out of service. Try again."
      : null;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    const clientErrors = validateForm(event.currentTarget);
    if (Object.keys(clientErrors).length > 0) event.preventDefault();
    dispatch({ type: "submitted", clientErrors });
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        className="md:w-[480px]"
        onEscapeKeyDown={(event) => {
          // While the change is saving, the dialog stays open so the member
          // sees whether it landed, as Cancel is disabled then too.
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
            {OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT}
          </AlertDialogTitle>
          <AlertDialogDescription>
            Nothing new can start on <strong>{assetTitle}</strong> (no custody,
            booking or check-out) until it is put back in service. Anything
            already running can still end.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <fetcher.Form
          method="POST"
          action={`/assets/${assetId}`}
          onSubmit={handleSubmit}
          className="flex flex-col gap-4"
          noValidate
        >
          <input
            type="hidden"
            name="intent"
            value={TAKE_OUT_OF_SERVICE_INTENT}
          />

          <div className="flex flex-col gap-1">
            <Input
              ref={reasonRef}
              name="reason"
              inputType="textarea"
              label="Reason"
              placeholder="For example: the screen is cracked, sent for repair."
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
              onChange={() =>
                dispatch({ type: "edited", response: fetcher.data })
              }
            />
            <p id={REASON_HINT_ID} className="text-sm text-gray-500">
              Between {OUT_OF_SERVICE_REASON_MIN_LENGTH} and{" "}
              {OUT_OF_SERVICE_REASON_MAX_LENGTH} characters. Everyone who can
              see the asset can read it.
            </p>
            {reasonError ? (
              <p id={REASON_ERROR_ID} className="text-sm text-error-500">
                {reasonError}
              </p>
            ) : null}
          </div>

          <DateTimePicker
            mode="date"
            name="until"
            label="Expected back (optional)"
            clearable
            disabled={disabled}
            error={untilError}
            onChange={() =>
              dispatch({ type: "edited", response: fetcher.data })
            }
          />

          {impact.isLoading ? (
            <p role="status" className="text-sm text-gray-500">
              Checking which bookings hold this asset...
            </p>
          ) : impactFailed ? (
            <p role="status" className="text-sm text-gray-500">
              Could not check which bookings hold this asset. Any that do are
              not changed, but cannot be reserved or checked out until it is
              back in service.
            </p>
          ) : impactSentence ? (
            <p
              role="status"
              className="rounded border border-warning-200 bg-warning-25 p-3 text-sm text-warning-700"
            >
              {impactSentence}
            </p>
          ) : null}

          {refusal ? (
            <p role="alert" className="text-sm text-error-500">
              {refusal}
            </p>
          ) : null}

          <AlertDialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={disabled}>
              {disabled ? "Saving..." : OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT}
            </Button>
          </AlertDialogFooter>
        </fetcher.Form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
