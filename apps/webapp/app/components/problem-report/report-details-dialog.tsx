/**
 * Problem Report Details Dialog
 *
 * The whole report: the full text with its line breaks, the asset, who
 * reported it and when, its status, and the same status button the row has.
 * Opened from the truncated text in the Problem reports list.
 *
 * @see {@link file://./reports-table.tsx}
 */
import { Dialog, DialogPortal } from "~/components/layout/dialog";
import { Button } from "~/components/shared/button";
import { DateS } from "~/components/shared/date";
import type { ProblemReportListItem } from "~/modules/problem-report/list.server";
import { resolveUserDisplayName } from "~/utils/user";
import { ProblemReportReporter, ProblemReportStatusBadge } from "./report-meta";
import { ProblemReportStatusButton } from "./status-button";

/** Props for {@link ProblemReportDetailsDialog}. */
export type ProblemReportDetailsDialogProps = {
  report: ProblemReportListItem;
  open: boolean;
  onClose: () => void;
  /** Called with the outcome sentence once a status change is saved. */
  onChanged: (message: string) => void;
};

/**
 * The dialog. Rendered only while open.
 *
 * @param props - The report, the open state and the callbacks
 */
export function ProblemReportDetailsDialog({
  report,
  open,
  onClose,
  onChanged,
}: ProblemReportDetailsDialogProps) {
  if (!open) return null;

  const resolved = report.resolvedAt !== null;
  const resolverName = report.resolvedBy
    ? resolveUserDisplayName(report.resolvedBy)
    : "";

  return (
    <DialogPortal>
      <Dialog
        open={open}
        onClose={onClose}
        className="md:w-[560px]"
        title={
          <div className="mt-2">
            <h3 className="text-lg font-semibold">Problem report</h3>
          </div>
        }
      >
        <div className="flex flex-col gap-4 px-6 pb-6">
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

          <div className="flex items-start justify-end gap-3">
            <Button type="button" variant="secondary" onClick={onClose}>
              Close
            </Button>
            <ProblemReportStatusButton
              reportId={report.id}
              resolved={resolved}
              reportLabel={report.asset.title}
              onChanged={onChanged}
            />
          </div>
        </div>
      </Dialog>
    </DialogPortal>
  );
}
