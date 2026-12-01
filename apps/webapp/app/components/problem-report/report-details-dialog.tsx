/**
 * Problem Report Details Dialog
 *
 * The whole report: the full text with its line breaks, the asset, who
 * reported it and when, its status, and the same status button the row has.
 * Opened from the truncated text in the Problem reports list.
 *
 * It is a modal: focus stays inside it and the page behind is inert. On an
 * ordinary close focus goes back to the text that opened it. After a status
 * change it does not, because the owner moves focus to the confirmation line
 * and the opening row may be about to leave the list.
 *
 * @see {@link file://./reports-table.tsx}
 */
import { useRef } from "react";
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
}: ProblemReportDetailsDialogProps) {
  /** Set once a status change is saved, so the close leaves focus alone. */
  const closedByChange = useRef(false);

  const resolved = report.resolvedAt !== null;
  const resolverName = report.resolvedBy
    ? resolveUserDisplayName(report.resolvedBy)
    : "";

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <AlertDialogContent
        className="md:max-w-[560px]"
        onEscapeKeyDown={onClose}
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

        <div className="mt-4 flex flex-col gap-4">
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
            <p className="max-h-[40vh] overflow-auto whitespace-pre-wrap break-words rounded border bg-gray-50 p-3 text-sm text-gray-900">
              {report.content}
            </p>
          </div>
        </div>

        <AlertDialogFooter className="mt-4 items-start">
          {/* The cancel element is what the modal focuses when it opens. */}
          <AlertDialogCancel asChild>
            <Button type="button" variant="secondary">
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
          />
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
