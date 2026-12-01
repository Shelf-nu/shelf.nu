/**
 * Problem Reports List State
 *
 * Everything on the Problem reports list that is about "what is open and
 * what was just said", in one place, because the pieces depend on each
 * other: a status request is answered later, a report dialog may be open by
 * then, and the line that reports the answer is on the page behind it.
 *
 * The rules, each pinned in `list-state.test.tsx`:
 *
 * 1. At most one report dialog is open. Opening one replaces any other.
 * 2. Every answer to a status request, accepted or refused, from any row,
 *    closes the open dialog (whichever report it shows) and puts its
 *    sentence in the status line, which takes focus. A refusal is shown as
 *    an error.
 * 3. An ordinary close gives focus back to the control that opened the
 *    dialog. A close caused by an answer does not: focus is on the line.
 * 4. A dialog and a line belong to the view they appeared in (the URL's
 *    filters, search and page). Changing the view ends both, for good:
 *    neither comes back when the member returns.
 * 5. A dialog ends with its row. When its report is no longer listed, it is
 *    closed for good, also if the report is listed again later.
 *
 * Each row keeps its own status request (`status-request.ts`); this state is
 * shared by all rows and lives in the table.
 *
 * @see {@link file://./reports-table.tsx}
 * @see {@link file://./status-region.tsx}
 */
import { useCallback, useRef, useState } from "react";
import type { ProblemReportAnnouncementTone } from "./status-region";
import { useProblemReportStatusRegion } from "./status-region";

/** The open dialog and the view it was opened in. */
type OpenDialog = { reportId: string; scope: string };

/**
 * The list's shared state.
 *
 * @param args.scope - Names the current view; the URL's search string
 * @param args.rowIds - The ids of the reports listed right now
 * @returns What the table and its rows need:
 *   - `message`, `tone`, `regionRef`: the status line (see `status-region`)
 *   - `openReportId`: the report whose dialog is open, or null
 *   - `openDialog(reportId)`, `closeDialog()`: for the row's controls
 *   - `answer(sentence, tone)`: for a row to report its request's answer
 *   - `returnsFocusOnClose()`: whether the dialog that is closing should
 *     give focus back to its opener (rule 3)
 */
export function useProblemReportsListState({
  scope,
  rowIds,
}: {
  scope: string;
  rowIds: readonly string[];
}) {
  const { message, tone, regionRef, announce } =
    useProblemReportStatusRegion(scope);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  /** Whether the last close was caused by an answer (rule 3). */
  const closedByAnswer = useRef(false);

  // Rules 4 and 5: a dialog from another view, or whose report is no longer
  // listed, is dropped while rendering, so it never shows for a frame and
  // cannot come back.
  const stillValid =
    dialog !== null &&
    dialog.scope === scope &&
    rowIds.includes(dialog.reportId);
  if (dialog !== null && !stillValid) setDialog(null);

  const openDialog = useCallback(
    (reportId: string) => {
      closedByAnswer.current = false;
      setDialog({ reportId, scope });
    },
    [scope]
  );

  const closeDialog = useCallback(() => setDialog(null), []);

  const answer = useCallback(
    (sentence: string, answerTone: ProblemReportAnnouncementTone) => {
      closedByAnswer.current = true;
      setDialog(null);
      announce(sentence, answerTone);
    },
    [announce]
  );

  const returnsFocusOnClose = useCallback(() => !closedByAnswer.current, []);

  return {
    message,
    tone,
    regionRef,
    openReportId: stillValid ? dialog.reportId : null,
    openDialog,
    closeDialog,
    answer,
    returnsFocusOnClose,
  };
}

/** The list's shared state, as the rows receive it. */
export type ProblemReportsListState = ReturnType<
  typeof useProblemReportsListState
>;
