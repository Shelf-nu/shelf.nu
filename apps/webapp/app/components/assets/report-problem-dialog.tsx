/**
 * Report Problem Dialog
 *
 * "Report an issue" on the asset page: a text area, optional photos, Cancel
 * and Send. Opened from the header's Actions menu, rendered beside the menu and
 * controlled by it. On success the dialog stays open and says where the report
 * went, because a member without the Activity tab has no other sign that it
 * arrived.
 *
 * The form is sent as multipart, photos under {@link PHOTO_FIELD}. The photo
 * count, the image type and the size per photo are checked here first, which
 * saves the upload in the common cases. The server still has the last word: it
 * refuses a file it cannot decode (a BMP picked past the file filter, say),
 * and that refusal shows in the dialog like any other.
 *
 * @see {@link file://../../routes/_layout+/assets.$assetId.report-problem.tsx}
 * @see {@link file://../../modules/problem-report/photos.server.ts}
 * @see {@link file://./actions-dropdown.tsx}
 */
import type { ChangeEvent, FormEvent } from "react";
import { useId, useReducer } from "react";
import {
  PROBLEM_REPORT_LABELS,
  PROBLEM_REPORT_MAX_PHOTO_MEGABYTES,
  PROBLEM_REPORT_MAX_PHOTOS,
  PROBLEM_REPORT_MESSAGES,
  problemReportPrompt,
  problemReportSentMessage,
} from "@shelf/labels";
import { useFetcher } from "react-router";
import Input from "~/components/forms/input";
import { Button } from "~/components/shared/button";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/shared/modal";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useDisabled } from "~/hooks/use-disabled";
import { useFetcherOutcomeSinceOpen } from "~/hooks/use-fetcher-error-since-open";
import {
  PROBLEM_REPORT_MAX_LENGTH,
  problemReportContentSchema,
} from "~/modules/problem-report/schema";
import { PROBLEM_REPORT_AUDIENCE } from "~/utils/permissions/role-audience";

/** Props for {@link ReportProblemDialog}. */
export type ReportProblemDialogProps = {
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

/** What the action answers on success. */
type ReportProblemResponse = {
  /** Whether anyone was emailed; the count is never sent to the browser. */
  emailed?: boolean;
  error?: { message?: string } | null;
};

/**
 * The multipart field the action reads photos from. Must equal
 * `PROBLEM_REPORT_PHOTO_FIELD` in `photos.server.ts`, which a browser module
 * cannot import.
 */
const PHOTO_FIELD = "photo";

/** The image types the server can read. HEIC is not one of them. */
const PHOTO_ACCEPT = "image/jpeg,image/png,image/webp,image/gif";

/** Largest photo file, counted as the server counts it (1 MB = 1024 KB). */
const MAX_PHOTO_BYTES = PROBLEM_REPORT_MAX_PHOTO_MEGABYTES * 1024 * 1024;

/**
 * What the server would refuse about these photos, in its own words, or null
 * when it would take them.
 *
 * @param photos - The picked files
 * @returns The refusal message, or null
 */
function checkPhotos(photos: File[]): string | null {
  if (photos.length > PROBLEM_REPORT_MAX_PHOTOS) {
    return PROBLEM_REPORT_MESSAGES.TOO_MANY_PHOTOS;
  }
  if (photos.some((photo) => !photo.type.startsWith("image/"))) {
    return PROBLEM_REPORT_MESSAGES.PHOTO_NOT_IMAGE;
  }
  if (photos.some((photo) => photo.size > MAX_PHOTO_BYTES)) {
    return PROBLEM_REPORT_MESSAGES.PHOTO_TOO_LARGE;
  }
  return null;
}

/**
 * The photos a form will send. An empty file input still adds one nameless,
 * empty file, which the server skips, so it is skipped here too.
 *
 * @param form - The form's data
 * @returns The files under {@link PHOTO_FIELD} that carry bytes
 */
function photosIn(form: FormData): File[] {
  return form
    .getAll(PHOTO_FIELD)
    .filter((value): value is File => value instanceof File && value.size > 0);
}

/** What the fields show besides their values: errors for this opening only. */
type FieldState = {
  /** The `open` this state belongs to, to notice the next opening. */
  open: boolean;
  /** The schema's complaint about the text, before anything is sent. */
  contentError: string | null;
  /** What the server would refuse about the picked photos. */
  photosError: string | null;
  /**
   * The server refusal the member has started editing away from. It stays
   * hidden until the next report is sent, which may answer with the same
   * message.
   */
  dismissedRefusal: string | null;
};

type FieldAction =
  | { type: "openChanged"; open: boolean }
  | {
      type: "submitted";
      contentError: string | null;
      photosError: string | null;
    }
  | { type: "edited"; refusal: string | null }
  | {
      type: "photosPicked";
      photosError: string | null;
      refusal: string | null;
    };

function fieldReducer(state: FieldState, action: FieldAction): FieldState {
  switch (action.type) {
    case "openChanged":
      return {
        open: action.open,
        contentError: null,
        photosError: null,
        dismissedRefusal: null,
      };
    case "submitted": {
      const stopped =
        action.contentError !== null || action.photosError !== null;
      return {
        ...state,
        contentError: action.contentError,
        photosError: action.photosError,
        // A report stopped here is not sent, so the dismissed refusal is
        // still the server's last word and stays hidden.
        dismissedRefusal: stopped ? state.dismissedRefusal : null,
      };
    }
    case "edited":
      // Typing changes nothing here most of the time: keep the same state so
      // a keystroke does not re-render the dialog.
      return state.contentError === null &&
        state.dismissedRefusal === action.refusal
        ? state
        : { ...state, contentError: null, dismissedRefusal: action.refusal };
    case "photosPicked":
      return {
        ...state,
        photosError: action.photosError,
        dismissedRefusal: action.refusal,
      };
  }
}

/**
 * The dialog. Each opening starts empty and answers only the report sent
 * from that opening.
 *
 * @param props - The asset and the controlled open state
 */
export function ReportProblemDialog({
  assetId,
  assetTitle,
  open,
  onOpenChange,
  returnFocusTo,
}: ReportProblemDialogProps) {
  const fetcher = useFetcher<ReportProblemResponse>({
    key: `report-problem-${assetId}`,
  });
  const disabled = useDisabled(fetcher);
  const outcome = useFetcherOutcomeSinceOpen(fetcher, open);
  const [field, dispatch] = useReducer(fieldReducer, {
    open,
    contentError: null,
    photosError: null,
    dismissedRefusal: null,
  });
  // Each opening starts clean. Updated while rendering, so a stale error
  // never shows for a frame on the new opening.
  if (field.open !== open) dispatch({ type: "openChanged", open });
  const textareaRef = useAutoFocus<HTMLTextAreaElement>({ when: open });

  const sent = outcome.status === "accepted";
  // Read only once this opening's report is accepted, so it is this report's.
  const emailed = fetcher.data?.emailed === true;
  const closeRef = useAutoFocus<HTMLElement>({ when: sent });
  // A refusal always says something, even when the response carried no text.
  const refusal =
    outcome.status === "rejected"
      ? outcome.message || PROBLEM_REPORT_MESSAGES.FAILED
      : null;
  const serverError =
    refusal && refusal !== field.dismissedRefusal ? refusal : null;
  const photosId = useId();
  const photosHintId = `${photosId}-hint`;
  const photosErrorId = `${photosId}-error`;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    const form = new FormData(event.currentTarget);
    const content = form.get("content");
    const parsed = problemReportContentSchema.safeParse(
      typeof content === "string" ? content : ""
    );
    const contentError = parsed.success
      ? null
      : parsed.error.issues[0]?.message ?? PROBLEM_REPORT_MESSAGES.REQUIRED;
    const photosError = checkPhotos(photosIn(form));
    if (contentError || photosError) event.preventDefault();
    dispatch({ type: "submitted", contentError, photosError });
  }

  /** Checks a new pick at once, so the member learns before pressing Send. */
  function handlePhotosChange(event: ChangeEvent<HTMLInputElement>) {
    dispatch({
      type: "photosPicked",
      photosError: checkPhotos(Array.from(event.currentTarget.files ?? [])),
      refusal,
    });
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        onEscapeKeyDown={(event) => {
          // While the report is sending, the dialog stays open so the member
          // sees whether it arrived, as Cancel is disabled then too.
          if (disabled) {
            event.preventDefault();
            return;
          }
          onOpenChange(false);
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
            {sent
              ? PROBLEM_REPORT_LABELS.SENT_TITLE
              : PROBLEM_REPORT_LABELS.ACTION}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {sent ? (
              <span role="status">
                {problemReportSentMessage({
                  emailed,
                  audience: PROBLEM_REPORT_AUDIENCE,
                })}
              </span>
            ) : (
              <>
                {problemReportPrompt(PROBLEM_REPORT_AUDIENCE)}{" "}
                <strong>{assetTitle}</strong>.
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {sent ? (
          <AlertDialogFooter className="mt-4">
            <Button
              ref={closeRef}
              type="button"
              variant="primary"
              onClick={() => onOpenChange(false)}
            >
              Close
            </Button>
          </AlertDialogFooter>
        ) : (
          <fetcher.Form
            method="POST"
            action={`/assets/${assetId}/report-problem`}
            encType="multipart/form-data"
            onSubmit={handleSubmit}
          >
            <Input
              ref={textareaRef}
              name="content"
              inputType="textarea"
              label={PROBLEM_REPORT_LABELS.FIELD}
              placeholder={PROBLEM_REPORT_LABELS.PLACEHOLDER}
              rows={4}
              required
              characterLimit={PROBLEM_REPORT_MAX_LENGTH}
              disabled={disabled}
              error={field.contentError || serverError || undefined}
              onChange={() => dispatch({ type: "edited", refusal })}
            />
            <div className="mt-4">
              {/* `Input` points its label at the field's name, so the id
                  matches it: clicking the label then opens the picker. The
                  error is drawn below with its own id and live role, so it
                  is announced when it appears and read with the field. */}
              <Input
                type="file"
                id={PHOTO_FIELD}
                name={PHOTO_FIELD}
                multiple
                accept={PHOTO_ACCEPT}
                label={PROBLEM_REPORT_LABELS.PHOTOS}
                disabled={disabled}
                error={field.photosError ?? undefined}
                hideErrorText
                aria-describedby={
                  field.photosError
                    ? `${photosHintId} ${photosErrorId}`
                    : photosHintId
                }
                onChange={handlePhotosChange}
                inputClassName="border-0 shadow-none p-0 rounded-none"
              />
              <p id={photosHintId} className="mt-1 text-sm text-gray-600">
                {PROBLEM_REPORT_LABELS.PHOTOS_HINT}
              </p>
              {field.photosError ? (
                <p
                  id={photosErrorId}
                  role="alert"
                  className="mt-1 text-sm text-error-600"
                >
                  {field.photosError}
                </p>
              ) : null}
            </div>
            <AlertDialogFooter className="mt-4">
              <Button
                type="button"
                variant="secondary"
                disabled={disabled}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={disabled}>
                {disabled
                  ? PROBLEM_REPORT_LABELS.SENDING
                  : PROBLEM_REPORT_LABELS.SEND}
              </Button>
            </AlertDialogFooter>
          </fetcher.Form>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
