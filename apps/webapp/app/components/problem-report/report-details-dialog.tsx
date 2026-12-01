/**
 * Problem Report Details Dialog
 *
 * The whole report: the full text with its line breaks, the asset, who
 * reported it and when, its status, and the same status button the row has.
 * Opened from the truncated text in the Problem reports list.
 *
 * It is a modal: focus stays inside it and the page behind is inert. On an
 * ordinary close focus goes back to the text that opened it. After the server
 * answers a status change, accepted or refused, it does not: the owner closes
 * the dialog and moves focus to the line that says what happened, and the
 * opening row may be about to leave the list.
 *
 * @see {@link file://./reports-table.tsx}
 */
import { useRef, useState } from "react";
import { Button } from "~/components/shared/button";
import { DateS } from "~/components/shared/date";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/shared/modal";
import type { ProblemReportListItem } from "~/modules/problem-report/list.server";
import { resolveUserDisplayName } from "~/utils/user";
import { ProblemReportReporter, ProblemReportStatusBadge } from "./report-meta";
import { ProblemReportStatusButton } from "./status-button";

/** Props for {@link ProblemReportDetailsDialog}. */
export type ProblemReportDetailsDialogProps = {
  report: ProblemReportListItem;
  open: boolean;
  onClose: () => void;
  /** The control that opened the dialog, which gets focus back on Close. */
  returnFocusTo: () => HTMLElement | null;
  /**
   * Called with the outcome sentence once a status change is saved. The owner
   * closes the dialog and announces the sentence.
   */
  onChanged: (message: string) => void;
  /**
   * Called with the refusal when a status change is refused. The owner
   * closes the dialog and shows the sentence: the page data is reloaded
   * after a refusal, and the report may be gone with this dialog.
   */
  onRefused: (message: string) => void;
};

/**
 * The dialog.
 *
 * @param props - The report, the open state and the callbacks
 */
export function ProblemReportDetailsDialog({
  report,
  open,
  onClose,
  returnFocusTo,
  onChanged,
  onRefused,
}: ProblemReportDetailsDialogProps) {
  /**
   * Whether a status request is on its way. The dialog stays open until it
   * is answered: closing it would unmount the button before it can report
   * the outcome, and the change would land with no confirmation.
   */
  const [busy, setBusy] = useState(false);
  /** Set once the server has answered, so the close leaves focus alone. */
  const closedByChange = useRef(false);

  const resolved = report.resolvedAt !== null;
  const resolverName = report.resolvedBy
    ? resolveUserDisplayName(report.resolvedBy)
    : "";

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <AlertDialogContent
        className="md:max-w-[560px]"
        onEscapeKeyDown={(event) => {
          if (busy) {
            event.preventDefault();
            return;
          }
          onClose();
        }}
        onCloseAutoFocus={(event) => {
          // The modal has no trigger of its own to return focus to, so this
          // decides where focus goes on every close.
          event.preventDefault();
          if (closedByChange.current) {
            closedByChange.current = false;
            return;
          }
          returnFocusTo()?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Problem report</AlertDialogTitle>
          <AlertDialogDescription>
            Reported on <strong>{report.asset.title}</strong>
          </AlertDialogDescription>
        </AlertDialogHeader>

        {/* The part that scrolls when the dialog is taller than the screen
            (a long report, a phone on its side); the title and the buttons
            stay in view. It takes focus so the arrow keys can scroll it. */}
        <div
          role="region"
          aria-label="Report details"
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- why: a scroll area must be focusable to be scrolled by keyboard
          tabIndex={0}
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500"
        >
          <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
            <dt className="text-gray-500">Asset</dt>
            <dd>
              <Button
                to={`/assets/${report.asset.id}/overview`}
                variant="link-gray"
                className="hover:underline"
              >
                {report.asset.title}
              </Button>
            </dd>
            <dt className="text-gray-500">Reported by</dt>
            <dd>
              <ProblemReportReporter reporter={report.reporter} />
            </dd>
            <dt className="text-gray-500">Reported</dt>
            <dd>
              <DateS date={report.createdAt} includeTime />
            </dd>
            <dt className="text-gray-500">Status</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <ProblemReportStatusBadge resolved={resolved} />
              {report.resolvedAt ? (
                <span className="text-gray-600">
                  {resolverName ? `by ${resolverName}, ` : null}
                  <DateS date={report.resolvedAt} includeTime />
                </span>
              ) : null}
            </dd>
          </dl>

          <div>
            <h4 className="mb-1 text-sm font-medium text-gray-700">
              What is wrong
            </h4>
            <p className="whitespace-pre-wrap break-words rounded border bg-gray-50 p-3 text-sm text-gray-900">
              {report.content}
            </p>
          </div>
        </div>

        <AlertDialogFooter className="shrink-0 items-start">
          {/* The cancel element is what the modal focuses when it opens. */}
          <AlertDialogCancel asChild>
            <Button type="button" variant="secondary" disabled={busy}>
              Close
            </Button>
          </AlertDialogCancel>
          <ProblemReportStatusButton
            reportId={report.id}
            resolved={resolved}
            reportLabel={report.asset.title}
            onChanged={(message) => {
              closedByChange.current = true;
              onChanged(message);
            }}
            onRefused={(message) => {
              closedByChange.current = true;
              onRefused(message);
            }}
            onBusyChange={setBusy}
          />
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
