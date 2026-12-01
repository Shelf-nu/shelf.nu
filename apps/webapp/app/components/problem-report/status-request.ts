/**
 * Problem Report Status Request
 *
 * One request state per report for "Mark resolved" and "Reopen", owned by
 * whatever shows the report for as long as it is listed (a list row, an item
 * in the asset card). Every status button for that report submits through
 * it: the row's own button and the one in the report dialog.
 *
 * The owner, not a button, hears the answer. A button can leave the screen
 * before the answer arrives (the dialog was closed, the layout changed), and
 * the answer must still be said somewhere.
 *
 * @see {@link file://./status-button.tsx}
 * @see {@link file://./status-region.tsx}
 */
import { useEffect, useRef } from "react";
import { useFetcher, useRevalidator } from "react-router";
import { useDisabled } from "~/hooks/use-disabled";
import type { ProblemReportStatusIntent } from "./status";
import { problemReportStatusMessage } from "./status";

/** What the status action answers. */
type StatusResponse = {
  changed?: boolean;
  error?: { message?: string } | null;
};

/** What the owner is told once the server has answered. */
type StatusRequestCallbacks = {
  /** Called once per accepted answer, with the sentence that says so. */
  onChanged: (message: string) => void;
  /**
   * Called once per refusal, with the refusal. The page data is reloaded
   * after a refusal, which can remove the report from the screen, so the
   * owner shows the sentence somewhere that stays.
   */
  onRefused: (message: string) => void;
};

/**
 * The request state for one report's status buttons.
 *
 * After a refusal it reloads the page data: a refusal means the page showed
 * the report in a state it is no longer in, most often a report that no
 * longer exists, and the router reloads on its own after an accepted request
 * only.
 *
 * @param callbacks - What to do with an accepted answer and with a refusal
 * @returns `fetcher` to submit through, `disabled` while a request is on its
 *   way, `refusal` (the last refusal, or null) and `noteSubmit`, which a
 *   button calls with what it asks for as it submits
 */
export function useProblemReportStatusRequest({
  onChanged,
  onRefused,
}: StatusRequestCallbacks) {
  const fetcher = useFetcher<StatusResponse>();
  const disabled = useDisabled(fetcher);
  /** What the request in flight asked for; the report's state flips on reload. */
  const sentIntent = useRef<ProblemReportStatusIntent>("resolve");
  /** The response already reported, so one answer is reported once. */
  const reported = useRef<StatusResponse | null>(null);
  const { revalidate } = useRevalidator();

  const data = fetcher.data;
  const refusal = data?.error
    ? data.error.message || "The report could not be updated. Try again."
    : null;

  useEffect(() => {
    // `submitting` still holds the previous answer; from `loading` on, the
    // answer is this request's.
    if (fetcher.state === "submitting") return;
    if (!data || reported.current === data) return;
    reported.current = data;
    if (data.error) {
      void revalidate();
      onRefused(
        data.error.message || "The report could not be updated. Try again."
      );
      return;
    }
    onChanged(problemReportStatusMessage(sentIntent.current, !!data.changed));
  }, [fetcher.state, data, onChanged, onRefused, revalidate]);

  return {
    fetcher,
    disabled,
    refusal,
    noteSubmit: (intent: ProblemReportStatusIntent) => {
      sentIntent.current = intent;
    },
  };
}

/** The request state a status button submits through. */
export type ProblemReportStatusRequest = ReturnType<
  typeof useProblemReportStatusRequest
>;
