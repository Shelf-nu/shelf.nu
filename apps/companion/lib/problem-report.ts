/**
 * "Report an issue" on the phone: the report form as one state machine, the
 * pre-send text check, who is told, whether the asset screen offers the
 * action, and what a failed send says.
 *
 * The wording comes from `@shelf/labels` and the audience from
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
  PROBLEM_REPORT_MESSAGES,
  PROBLEM_REPORT_MIN_LENGTH,
} from "@shelf/labels";
import { describeRoleAudience } from "@shelf/permissions";

/**
 * The report form. `editing` holds the text and the error shown under it;
 * `sending` holds the text on its way; `sent` holds the server's answer.
 */
export type ReportFormState =
  | { phase: "editing"; text: string; error: string | null }
  | { phase: "sending"; text: string }
  | { phase: "sent"; emailed: boolean };

/** What can happen to the form. */
type ReportFormEvent =
  /** The sheet opened: every opening starts empty. */
  | { type: "opened" }
  /** The member changed the text; clears the shown error. */
  | { type: "edited"; text: string }
  /** The member tapped Send: an error stays in editing, else sending. */
  | { type: "submitted" }
  /** The server saved the report. */
  | { type: "accepted"; emailed: boolean }
  /** The report was not saved: back to editing with the text kept. */
  | { type: "refused"; message: string };

/** The form as each opening starts it. */
export const EMPTY_REPORT_FORM: ReportFormState = {
  phase: "editing",
  text: "",
  error: null,
};

/**
 * The form's transitions. An event that does not apply to the current phase
 * returns the same state: a second Send while sending, typing once the
 * report is sent, an answer that arrives after the sheet reopened.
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
        ? { phase: "editing", text: event.text, error: null }
        : state;
    case "submitted": {
      if (state.phase !== "editing") return state;
      const error = problemReportTextError(state.text);
      return error
        ? { phase: "editing", text: state.text, error }
        : { phase: "sending", text: state.text };
    }
    case "accepted":
      return state.phase === "sending"
        ? { phase: "sent", emailed: event.emailed }
        : state;
    case "refused":
      return state.phase === "sending"
        ? { phase: "editing", text: state.text, error: event.message }
        : state;
  }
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
    "Shelf did not confirm the report. Check your connection, then pull to refresh and look at the asset's activity before sending again.",
  withoutActivity:
    "Shelf did not confirm the report. Check your connection, then ask a workspace administrator whether it arrived before sending again.",
} as const;

/**
 * Whether a send that saved no confirmed report may still have saved one.
 *
 * A 5xx answer, a gateway timeout included, does not say the server refused
 * the report, so it counts like no answer at all. A 4xx is a refusal (the
 * hourly cap, a Personal workspace): nothing was saved.
 *
 * A send that never left the phone (`notSent`: the session failed its checks
 * before the request) saved nothing either.
 *
 * @param result.status - The HTTP status of the answer. Undefined when no
 *   readable answer arrived: offline, a timeout, or a success body the app
 *   could not read
 * @param result.notSent - True when no request was made
 * @returns true for a sent request with no status or with a 5xx
 */
export function isUnconfirmedReport({
  status,
  notSent,
}: {
  status?: number;
  notSent?: boolean;
}): boolean {
  if (notSent) return false;
  return status === undefined || status >= 500;
}

/**
 * Whether the asset screen reloads after a send: only for one that saved no
 * confirmed report but may have saved one, so the activity the member is
 * sent to check is fresh. Not for a saved report (the screen reloads on
 * success itself), a refusal, or a send that never left the phone.
 *
 * @param result - The send's result
 * @returns true for an unconfirmed send
 */
export function shouldReloadAfterReport(result: {
  data: unknown;
  status?: number;
  notSent?: boolean;
}): boolean {
  return !result.data && isUnconfirmedReport(result);
}

/** Said when the server is too old to take reports from the app. */
export const REPORT_SERVER_NEEDS_UPDATE =
  "This Shelf server needs an update before the app can send reports. Ask your administrator, or report the issue from the website.";

/**
 * The sentence for a report that was not saved, or may not have been.
 *
 * A server without the report route asks for an update. An unconfirmed send
 * ({@link isUnconfirmedReport}) asks the member to check before sending
 * again. A refusal, or a send that never left the phone, shows its message.
 *
 * @param result.error - The call's error
 * @param result.status - The HTTP status of the answer. Undefined when no
 *   readable answer arrived: offline, a timeout, or a success body the app
 *   could not read
 * @param result.notSent - True when no request was made
 * @param result.serverLacksRoute - True when the server has no report route
 * @param result.canReadActivity - Whether the member may read the asset's
 *   activity (`note: read`), where a saved report shows up
 * @returns The update sentence for a server without the route; an
 *   unconfirmed sentence for a sent request without a status or with a 5xx;
 *   otherwise the error, or `FAILED` when it is blank
 */
export function reportFailureMessage({
  error,
  status,
  notSent,
  serverLacksRoute,
  canReadActivity,
}: {
  error: string | null;
  status?: number;
  notSent?: boolean;
  serverLacksRoute?: boolean;
  canReadActivity: boolean;
}): string {
  if (serverLacksRoute) return REPORT_SERVER_NEEDS_UPDATE;
  if (isUnconfirmedReport({ status, notSent })) {
    return canReadActivity
      ? REPORT_UNCONFIRMED_MESSAGES.withActivity
      : REPORT_UNCONFIRMED_MESSAGES.withoutActivity;
  }
  return error?.trim() ? error : PROBLEM_REPORT_MESSAGES.FAILED;
}

/**
 * Whether the report sheet may close. It stays open while a report is on its
 * way, so the answer always has a sheet to land on.
 *
 * @param form - The form now
 * @returns false while sending
 */
export function mayCloseReportSheet(form: ReportFormState): boolean {
  return form.phase !== "sending";
}

/** What a tap on Send does. */
export type ReportSendStart =
  /** Ignored: a send is already on its way. */
  | { kind: "ignored" }
  /** The form shows an error, or is not editing; nothing is sent. */
  | { kind: "held"; form: ReportFormState }
  /** Send this text; the form moves to sending. */
  | { kind: "send"; form: ReportFormState; text: string };

/**
 * Decides what a tap on Send does. `sendLocked` is the sheet's lock, held
 * from Send until the answer settles: two taps in one tick both read the
 * form before it re-renders, so the form's phase alone cannot stop the
 * second.
 *
 * @param form - The form as the tap found it
 * @param sendLocked - Whether a send is already on its way
 * @returns Ignored while locked; held with the form the tap produced when it
 *   does not reach sending; else send with the text
 */
export function startReportSend(
  form: ReportFormState,
  sendLocked: boolean
): ReportSendStart {
  if (sendLocked) return { kind: "ignored" };
  const next = reportFormReducer(form, { type: "submitted" });
  return next.phase === "sending"
    ? { kind: "send", form: next, text: next.text }
    : { kind: "held", form: next };
}
