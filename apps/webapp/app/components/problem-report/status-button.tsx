/**
 * Problem Report Status Button
 *
 * "Mark resolved" on an open report and "Reopen" on a resolved one. One
 * button, one request: no confirmation step, because either change is undone
 * with the other. A refusal from the server is shown next to the button.
 *
 * The button holds no request state of its own. It submits through the
 * report's {@link ProblemReportStatusRequest}, which its owner keeps, so two
 * buttons for one report (its row and its dialog) are busy together, and the
 * answer is handled even when the button that was pressed has left the
 * screen.
 *
 * @see {@link file://./status-request.ts}
 * @see {@link file://./status.ts}
 */
import { useId } from "react";
import { Button } from "~/components/shared/button";
import { tw } from "~/utils/tw";
import type { ProblemReportStatusIntent } from "./status";
import { PROBLEM_REPORT_STATUS_ACTION } from "./status";
import type { ProblemReportStatusRequest } from "./status-request";

/** Props for {@link ProblemReportStatusButton}. */
export type ProblemReportStatusButtonProps = {
  reportId: string;
  /** Whether the report is resolved now; decides which change is offered. */
  resolved: boolean;
  /** Names the report for screen readers, for example the asset's name. */
  reportLabel: string;
  /** The report's request state, from `useProblemReportStatusRequest`. */
  request: ProblemReportStatusRequest;
  className?: string;
};

/**
 * The button and its error line.
 *
 * @param props - The report, its current state and its request state
 */
export function ProblemReportStatusButton({
  reportId,
  resolved,
  reportLabel,
  request,
  className,
}: ProblemReportStatusButtonProps) {
  const { fetcher, disabled, refusal, noteSubmit } = request;
  const intent: ProblemReportStatusIntent = resolved ? "reopen" : "resolve";

  // One report can have two of these on screen (its row and its dialog), so
  // the id comes from the instance, not from the report.
  const errorId = useId();

  return (
    <fetcher.Form
      method="POST"
      action={PROBLEM_REPORT_STATUS_ACTION}
      className={tw("flex flex-col items-start gap-1", className)}
      onSubmit={() => noteSubmit(intent)}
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
          // No `role="alert"`: the owner's status line announces the refusal
          // once. This copy stays next to the button as its description.
          // Wraps inside a table cell, which does not wrap on its own.
          className="min-w-44 max-w-56 whitespace-normal break-words text-sm text-error-500"
        >
          {refusal}
        </p>
      ) : null}
    </fetcher.Form>
  );
}
