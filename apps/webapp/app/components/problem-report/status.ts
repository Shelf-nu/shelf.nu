/**
 * Problem Report Status (shared by server and browser)
 *
 * The form contract of the "Mark resolved" and "Reopen" buttons, and the
 * sentence each outcome is announced with. The route action parses with the
 * schema here and the button builds its form from the same names.
 *
 * @see {@link file://./status-button.tsx}
 * @see {@link file://../../routes/_layout+/problem-reports._index.tsx}
 */
import { z } from "zod";

/**
 * Where both buttons post, from the list and from the asset overview.
 * `?index` is required: without it the request goes to the layout route
 * above the list, which has no action, and is refused with a 405.
 */
export const PROBLEM_REPORT_STATUS_ACTION = "/problem-reports?index";

/** The form a status button sends. */
export const ProblemReportStatusFormSchema = z.object({
  reportId: z.string().min(1, "The report is missing."),
  intent: z.enum(["resolve", "reopen"]),
});

/** `resolve` or `reopen`. */
export type ProblemReportStatusIntent = z.infer<
  typeof ProblemReportStatusFormSchema
>["intent"];

/**
 * What to tell the member once the server has answered.
 *
 * @param intent - What they asked for
 * @param changed - Whether their request made the change; false when the
 *   report was already in that state, for example resolved by a colleague
 *   a moment earlier
 * @returns The sentence for the status line
 */
export function problemReportStatusMessage(
  intent: ProblemReportStatusIntent,
  changed: boolean
) {
  if (intent === "resolve") {
    return changed
      ? "Report marked resolved."
      : "This report was already resolved.";
  }
  return changed ? "Report reopened." : "This report was already open.";
}
