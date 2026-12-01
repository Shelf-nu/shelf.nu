/**
 * Problem Report Status Button
 *
 * "Mark resolved" on an open report and "Reopen" on a resolved one. One
 * button, one request: no confirmation step, because either change is undone
 * with the other. A refusal from the server is shown next to the button, and
 * the page data is reloaded, because a refusal means the page showed a
 * report in a state it is no longer in.
 *
 * The report leaves the list it was in once the change is saved (an open
 * report leaves the open view), which unmounts this button. `onChanged` is
 * therefore called as soon as the server has answered, before the list
 * reloads, so the owner can move focus somewhere that stays.
 *
 * @see {@link file://./status.ts}
 * @see {@link file://./status-region.tsx}
 */
import { useEffect, useId, useRef } from "react";
import { useFetcher, useRevalidator } from "react-router";
import { Button } from "~/components/shared/button";
import { useDisabled } from "~/hooks/use-disabled";
import { tw } from "~/utils/tw";
import type { ProblemReportStatusIntent } from "./status";
import {
  PROBLEM_REPORT_STATUS_ACTION,
  problemReportStatusMessage,
} from "./status";

/** What the status action answers. */
type StatusResponse = {
  changed?: boolean;
  error?: { message?: string } | null;
};

/** Props for {@link ProblemReportStatusButton}. */
export type ProblemReportStatusButtonProps = {
  reportId: string;
  /** Whether the report is resolved now; decides which change is offered. */
  resolved: boolean;
  /** Names the report for screen readers, for example the asset's name. */
  reportLabel: string;
  /** Called once with the outcome sentence when the server accepts. */
  onChanged: (message: string) => void;
  /**
   * Called once with the refusal when the server refuses. The page data is
   * reloaded after a refusal, which can remove this button with its report,
   * so the owner shows the sentence somewhere that stays.
   */
  onRefused?: (message: string) => void;
  /** Called when a request starts and when its answer has been handled. */
  onBusyChange?: (busy: boolean) => void;
  className?: string;
};

/**
 * The button and its error line.
 *
 * @param props - The report, its current state and the success callback
 */
export function ProblemReportStatusButton({
  reportId,
  resolved,
  reportLabel,
  onChanged,
  onRefused,
  onBusyChange,
  className,
}: ProblemReportStatusButtonProps) {
  const fetcher = useFetcher<StatusResponse>();
  const disabled = useDisabled(fetcher);
  const intent: ProblemReportStatusIntent = resolved ? "reopen" : "resolve";
  /** What was asked for by the request in flight; the prop flips on reload. */
  const sentIntent = useRef<ProblemReportStatusIntent>(intent);
  /** The response already reported, so one answer is announced once. */
  const reported = useRef<StatusResponse | null>(null);

  const data = fetcher.data;
  const refusal = data?.error
    ? data.error.message || "The report could not be updated. Try again."
    : null;

  const { revalidate } = useRevalidator();

  useEffect(() => {
    // `submitting` still holds the previous answer; from `loading` on, the
    // answer is this request's.
    if (fetcher.state === "submitting") return;
    if (!data || reported.current === data) return;
    reported.current = data;
    if (data.error) {
      // A refusal means the page is out of date: most often the report no
      // longer exists. The router reloads the page data after an accepted
      // request only, so a refused one has to ask for it, or the row and the
      // open count stay as they were.
      void revalidate();
      onRefused?.(
        data.error.message || "The report could not be updated. Try again."
      );
      return;
    }
    onChanged(problemReportStatusMessage(sentIntent.current, !!data.changed));
  }, [fetcher.state, data, onChanged, onRefused, revalidate]);

  useEffect(() => {
    onBusyChange?.(disabled);
  }, [disabled, onBusyChange]);

  // One report can have two of these on screen (its row and its dialog), so
  // the id comes from the instance, not from the report.
  const errorId = useId();

  return (
    <fetcher.Form
      method="POST"
      action={PROBLEM_REPORT_STATUS_ACTION}
      className={tw("flex flex-col items-start gap-1", className)}
      onSubmit={() => {
        sentIntent.current = intent;
      }}
    >
      <input type="hidden" name="reportId" value={reportId} />
      <input type="hidden" name="intent" value={intent} />
      <Button
        type="submit"
        variant="secondary"
        size="sm"
        disabled={disabled}
        aria-label={`${
          resolved ? "Reopen" : "Mark resolved"
        }: report on ${reportLabel}`}
        aria-describedby={refusal ? errorId : undefined}
        className="whitespace-nowrap"
      >
        {resolved ? "Reopen" : "Mark resolved"}
      </Button>
      {refusal ? (
        <p
          id={errorId}
          role="alert"
          // Wraps inside a table cell, which does not wrap on its own.
          className="min-w-44 max-w-56 whitespace-normal break-words text-sm text-error-500"
        >
          {refusal}
        </p>
      ) : null}
    </fetcher.Form>
  );
}
