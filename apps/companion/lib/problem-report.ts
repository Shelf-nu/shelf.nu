/**
 * "Report an issue" on the phone: the report form as one state machine, the
 * pre-send text check, which photos may be attached, who is told, whether the
 * asset screen offers the action, and what a failed send says.
 *
 * The wording and limits come from `@shelf/labels` and the audience from
 * `@shelf/permissions`, the same sources the website's dialog reads. The
 * server (`/api/mobile/asset/report-problem`) enforces every rule; these only
 * decide what the sheet shows before and after the request.
 *
 * Pure (no React Native, Expo or `@/` imports) so `node:test` can load it.
 *
 * @see {@link file://./problem-report.test.ts}
 * @see {@link file://../components/asset-detail/report-problem-sheet.tsx}
 * @see {@link file://../../webapp/app/components/assets/report-problem-dialog.tsx}
 */
import {
  PROBLEM_REPORT_MAX_LENGTH,
  PROBLEM_REPORT_MAX_PHOTO_MEGABYTES,
  PROBLEM_REPORT_MAX_PHOTOS,
  PROBLEM_REPORT_MESSAGES,
  PROBLEM_REPORT_MIN_LENGTH,
} from "@shelf/labels";
import { describeRoleAudience } from "@shelf/permissions";

/** A photo attached to the report: a local file the upload sends as it is. */
export type ReportPhoto = {
  /** The file on the phone; also the photo's identity in the form. */
  uri: string;
  /** Sent as the file part's type. The server takes `image/*` only. */
  mimeType: string;
};

/**
 * The report form. `editing` holds the text, the photos and the error shown
 * under the text; `sending` holds the text and photos on their way; `sent`
 * holds the server's answer.
 */
export type ReportFormState =
  | {
      phase: "editing";
      text: string;
      photos: readonly ReportPhoto[];
      error: string | null;
    }
  | { phase: "sending"; text: string; photos: readonly ReportPhoto[] }
  | { phase: "sent"; emailed: boolean };

/** What can happen to the form. */
type ReportFormEvent =
  /** The sheet opened: every opening starts empty. */
  | { type: "opened" }
  /** The member changed the text; clears the shown error. */
  | { type: "edited"; text: string }
  /** The member attached a photo; refused at the cap. Clears the error. */
  | { type: "photoAdded"; photo: ReportPhoto }
  /** The member removed the photo with this `uri`. Clears the error. */
  | { type: "photoRemoved"; uri: string }
  /** The member tapped Send: an error stays in editing, else sending. */
  | { type: "submitted" }
  /** The server saved the report. */
  | { type: "accepted"; emailed: boolean }
  /** The report was not saved: back to editing with text and photos kept. */
  | { type: "refused"; message: string };

/** The form as each opening starts it. */
export const EMPTY_REPORT_FORM: ReportFormState = {
  phase: "editing",
  text: "",
  photos: [],
  error: null,
};

/**
 * The form's transitions. An event that does not apply to the current phase
 * returns the same state: a second Send while sending, typing or attaching
 * once the report is sent, an answer that arrives after the sheet reopened, a
 * second tap on a photo's remove button.
 *
 * @param state - The form now
 * @param event - What happened
 * @returns The form after it
 */
export function reportFormReducer(
  state: ReportFormState,
  event: ReportFormEvent
): ReportFormState {
  switch (event.type) {
    case "opened":
      return EMPTY_REPORT_FORM;
    case "edited":
      return state.phase === "editing"
        ? { ...state, text: event.text, error: null }
        : state;
    case "photoAdded":
      return state.phase === "editing" && canAddReportPhoto(state)
        ? { ...state, photos: [...state.photos, event.photo], error: null }
        : state;
    case "photoRemoved": {
      if (state.phase !== "editing") return state;
      const photos = state.photos.filter((photo) => photo.uri !== event.uri);
      return photos.length === state.photos.length
        ? state
        : { ...state, photos, error: null };
    }
    case "submitted": {
      if (state.phase !== "editing") return state;
      const { text, photos } = state;
      const error = problemReportTextError(text);
      return error
        ? { phase: "editing", text, photos, error }
        : { phase: "sending", text, photos };
    }
    case "accepted":
      return state.phase === "sending"
        ? { phase: "sent", emailed: event.emailed }
        : state;
    case "refused":
      return state.phase === "sending"
        ? {
            phase: "editing",
            text: state.text,
            photos: state.photos,
            error: event.message,
          }
        : state;
  }
}

/**
 * Whether the member may attach another photo now: the form is being edited
 * and holds fewer than `PROBLEM_REPORT_MAX_PHOTOS`.
 *
 * @param state - The form now
 * @returns True when a `photoAdded` event would be taken
 */
export function canAddReportPhoto(state: ReportFormState): boolean {
  return (
    state.phase === "editing" && state.photos.length < PROBLEM_REPORT_MAX_PHOTOS
  );
}

/**
 * Largest photo file the server accepts, in bytes.
 *
 * MIRROR of `PROBLEM_REPORT_MAX_PHOTO_BYTES` in
 * `apps/webapp/app/modules/problem-report/photos.server.ts`, which counts the
 * shared megabytes as 1024 × 1024 bytes. Cosmetic only: the server refuses a
 * larger file whatever the phone decided. Extraction target: `@shelf/labels`,
 * beside `PROBLEM_REPORT_MAX_PHOTO_MEGABYTES`.
 */
const PROBLEM_REPORT_MAX_PHOTO_BYTES =
  PROBLEM_REPORT_MAX_PHOTO_MEGABYTES * 1024 * 1024;

/**
 * Said when a picked photo could not be re-encoded and its own format is one
 * the server cannot read.
 */
export const REPORT_PHOTO_NOT_PREPARED_MESSAGE =
  "This photo could not be prepared. Try another photo, or take a new one.";

/** The image types the server decodes. HEIC, an iPhone's own, is not one. */
const SERVER_READABLE_PHOTO_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
];

/**
 * Whether a picked photo may be uploaded as it is when re-encoding it to
 * JPEG failed. Only a type the server is known to decode qualifies: an
 * unreadable photo refuses the whole report, so it is better not attached.
 *
 * @param mimeType - The type the picker reported, if any
 * @returns False for HEIC, any other type, and a missing type
 */
export function canSendReportPhotoUnconverted(
  mimeType: string | null | undefined
): boolean {
  return SERVER_READABLE_PHOTO_TYPES.includes((mimeType ?? "").toLowerCase());
}

/**
 * Turns a picked file into a report photo, or says why it cannot be attached.
 *
 * @param file.uri - The file on the phone
 * @param file.mimeType - Its type; the picker leaves it out at times, and the
 *   photo is then sent as a JPEG, as the app's other photo uploads are
 * @param file.fileSize - Its size in bytes; unknown for a copy the app made
 *   itself, which is never over the limit
 * @returns The photo, or `PHOTO_TOO_LARGE` for a file the server would refuse
 */
export function readReportPhoto(file: {
  uri: string;
  mimeType?: string | null;
  fileSize?: number | null;
}): { photo: ReportPhoto } | { refusal: string } {
  if (file.fileSize != null && file.fileSize > PROBLEM_REPORT_MAX_PHOTO_BYTES) {
    return { refusal: PROBLEM_REPORT_MESSAGES.PHOTO_TOO_LARGE };
  }
  return { photo: { uri: file.uri, mimeType: file.mimeType || "image/jpeg" } };
}

/**
 * Longest edge, in pixels, of the copy of a photo the phone uploads. Larger
 * than the copy the server stores (1200 pixels wide, in `photos.server.ts`),
 * so nothing it keeps is lost, and small enough that a JPEG of it stays far
 * under the size limit.
 */
export const REPORT_PHOTO_MAX_EDGE = 2048;

/**
 * How to shrink a picked photo before it is uploaded, in the shape of
 * `expo-image-manipulator`'s resize action: the longest edge becomes
 * {@link REPORT_PHOTO_MAX_EDGE} and the other follows the aspect ratio.
 *
 * @param size - The photo's width and height in pixels
 * @returns The edge to set, or null when the photo is small enough already
 */
export function reportPhotoResize({
  width,
  height,
}: {
  width: number;
  height: number;
}): { width: number } | { height: number } | null {
  if (Math.max(width, height) <= REPORT_PHOTO_MAX_EDGE) return null;
  return width >= height
    ? { width: REPORT_PHOTO_MAX_EDGE }
    : { height: REPORT_PHOTO_MAX_EDGE };
}

/**
 * What is wrong with the report text before it is sent, or null.
 *
 * MIRROR of `problemReportContentSchema` in
 * `apps/webapp/app/modules/problem-report/schema.ts`, minus its Markdoc
 * delimiter strip, which only the server does: text that is only `{%` and
 * `%}` passes here, and the server refuses it with the same TOO_SHORT
 * sentence, which the sheet then shows as the refusal. The bounds and
 * messages are the server's own, from `@shelf/labels`. Cosmetic only: the
 * server checks every report. Extraction target: a pure `packages/*` text
 * module holding `stripMarkdocDelimiters` and this rule (none yet).
 *
 * @param text - The text as typed
 * @returns `TOO_LONG` when the text as typed is over the maximum,
 *   `TOO_SHORT` when the trimmed text is under the minimum, else null
 */
export function problemReportTextError(text: string): string | null {
  if (text.length > PROBLEM_REPORT_MAX_LENGTH) {
    return PROBLEM_REPORT_MESSAGES.TOO_LONG;
  }
  if (text.trim().length < PROBLEM_REPORT_MIN_LENGTH) {
    return PROBLEM_REPORT_MESSAGES.TOO_SHORT;
  }
  return null;
}

/**
 * Who is emailed when a member reports a problem, e.g. "owners,
 * administrators and managers". Built from the policy table, the same way
 * the website builds it.
 */
export const PROBLEM_REPORT_AUDIENCE = describeRoleAudience(
  (policy) => policy.notifications.problemReports
);

/** How the asset screen offers "Report an issue". */
export type ReportProblemEntry =
  | { kind: "hidden" }
  | { kind: "disabled"; reason: string }
  | { kind: "enabled" };

/**
 * Whether the asset screen offers "Report an issue", as the website's
 * Actions menu does.
 *
 * @param args.workspaceType - The current workspace's type; undefined while
 *   the workspace is still loading
 * @param args.canReport - Whether the member holds `problemReport: create`
 * @param args.archivedReason - Why the asset cannot be changed, set only when
 *   it is archived
 * @returns Hidden in a Personal workspace (nobody else to tell), while the
 *   workspace is unknown, and without the grant; disabled with the archived
 *   reason on an archived asset; else enabled
 */
export function reportProblemEntry({
  workspaceType,
  canReport,
  archivedReason,
}: {
  workspaceType: string | null | undefined;
  canReport: boolean;
  archivedReason: string | undefined;
}): ReportProblemEntry {
  if (workspaceType == null || workspaceType === "PERSONAL" || !canReport) {
    return { kind: "hidden" };
  }
  if (archivedReason !== undefined) {
    return { kind: "disabled", reason: archivedReason };
  }
  return { kind: "enabled" };
}

/**
 * Said when a report got no answer that settles it: the request may still
 * have saved it, so the sentence never claims it failed, and it asks the
 * member to check before sending a second one. Members who can read the
 * asset's activity check it there; the others ask an administrator.
 */
const REPORT_UNCONFIRMED_MESSAGES = {
  withActivity:
    "Shelf did not confirm the report. Check your connection, then look at the asset's activity before sending again.",
  withoutActivity:
    "Shelf did not confirm the report. Check your connection, then ask a workspace administrator whether it arrived before sending again.",
} as const;

/**
 * The sentence for a report that was not saved, or may not have been.
 *
 * A 5xx answer, a gateway timeout included, does not say the server refused
 * the report, so it reads like no answer at all. A 4xx is a refusal (the
 * hourly cap, a Personal workspace) and shows the server's message.
 *
 * @param result.error - The call's error
 * @param result.status - The HTTP status of the answer. Undefined when no
 *   readable answer arrived: offline, a timeout, or a success body the app
 *   could not read
 * @param result.canReadActivity - Whether the member may read the asset's
 *   activity (`note: read`), where a saved report shows up
 * @returns An unconfirmed sentence without a status or with a 5xx; otherwise
 *   the server's message, or `FAILED` when it is blank
 */
export function reportFailureMessage({
  error,
  status,
  canReadActivity,
}: {
  error: string | null;
  status?: number;
  canReadActivity: boolean;
}): string {
  if (status === undefined || status >= 500) {
    return canReadActivity
      ? REPORT_UNCONFIRMED_MESSAGES.withActivity
      : REPORT_UNCONFIRMED_MESSAGES.withoutActivity;
  }
  return error?.trim() ? error : PROBLEM_REPORT_MESSAGES.FAILED;
}
