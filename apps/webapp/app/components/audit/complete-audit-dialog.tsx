import { useState, useRef } from "react";
import { CheckCircle2, X } from "lucide-react";
import { Form, useRevalidator } from "react-router";
import {
  completeAuditDisabledReason,
  RESULT_UPDATING_REASON,
} from "~/components/audit/audit-count-flow";
import { AuditImageUploadSection } from "~/components/audit/audit-image-upload-box";
import { ScanSubmitFailureAlert } from "~/components/scanner/drawer/scan-submit-failure-alert";
import { Button } from "~/components/shared/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "~/components/shared/modal";
import { useCompletionResultRefresh } from "~/hooks/use-completion-result-refresh";
import { useDisabled } from "~/hooks/use-disabled";
import type { AuditResult, AuditResultFigure } from "~/modules/audit/quantity";
import {
  auditResultFigures,
  describeAuditUnits,
} from "~/modules/audit/quantity";
import { tw } from "~/utils/tw";

/** Text colour of each figure in the summary; Expected keeps the default. */
const FIGURE_TONE: Record<AuditResultFigure["key"], string> = {
  expected: "",
  found: "text-success-600",
  countedShort: "text-warning-600",
  notCounted: "text-warning-600",
  missing: "text-error-600",
  unexpected: "text-warning-600",
};

type CompleteAuditDialogProps = {
  /** Whether the button should be disabled */
  disabled?: boolean;
  /**
   * Why completion is disabled, shown inside the open dialog: the reason
   * elsewhere on the page sits behind its overlay.
   */
  disabledReason?: string | null;
  /** Audit session name for display */
  auditName: string;
  /** Container for portal rendering */
  portalContainer?: HTMLElement;
  /**
   * Also put the intent in the form's action URL. Only the audit scanner sets
   * this: its client action reads the intent from the URL, so it can tell a
   * completion from a background save without parsing the photos in the
   * multipart body. A search-only action resolves against the page the form is
   * on, which on the scanner is the scan route itself. Other pages that show
   * this dialog must leave it off and keep the default action, which posts to
   * the route that renders the form whatever tab is open.
   */
  intentInActionUrl?: boolean;
  /**
   * What the audit holds right now, from `summarizeAudit`, for the summary in
   * the confirmation. Lines not located yet read as Missing, and their units
   * as short (`unitsAtCompletion`): completing the audit is what makes them
   * so.
   */
  result: AuditResult;
  /**
   * Whether several people are assigned to the audit (`isSharedAudit`).
   * Completing then ends it for the others too, so the dialog says what may
   * still be going on.
   */
  isShared?: boolean;
  /**
   * Names of the assignees no scan is recorded for, on a shared audit. The
   * text around them says why that is not proof they scanned nothing.
   */
  assigneesWithoutScans?: string[];
  /**
   * The saved result is being read again. Until it is back, the figures, the
   * units line and the warnings are not shown, and a line says why in
   * their place: they may be from before the latest scans.
   */
  isResultUpdating?: boolean;
  /**
   * Called when the dialog opens or closes. The scanner refreshes the audit's
   * result when it opens, and again for scans saved while it is open, so the
   * summary includes them.
   */
  onOpenChange?: (open: boolean) => void;
};

/**
 * Dialog component for completing an audit with optional completion note.
 *
 * This component:
 * - Shows a confirmation dialog with audit statistics
 * - Allows user to add an optional text note
 * - Submits with intent="complete-audit"
 * - Dialog closes automatically on redirect after successful submission
 */
export default function CompleteAuditDialog({
  disabled,
  disabledReason = null,
  auditName,
  portalContainer,
  intentInActionUrl = false,
  result,
  isShared = false,
  assigneesWithoutScans,
  isResultUpdating = false,
  onOpenChange,
}: CompleteAuditDialogProps) {
  const statusLine = isResultUpdating ? RESULT_UPDATING_REASON : null;
  // The reason that holds completion is shown above the footer, unless the
  // status line already says it in place of the figures.
  const showDisabledReason =
    Boolean(disabled && disabledReason) && disabledReason !== statusLine;
  const [open, setOpen] = useState(false);
  // Every open and close goes through here, the header's X included, so the
  // owner always knows whether the dialog is open.
  const changeOpen = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const formDisabled = useDisabled();

  return (
    <AlertDialog open={open} onOpenChange={changeOpen}>
      <AlertDialogTrigger asChild>
        <Button
          // A reason shows on hover and focus, so a held button says why.
          disabled={
            disabled && disabledReason ? { reason: disabledReason } : disabled
          }
          variant="primary"
          type="button"
        >
          Complete Audit
        </Button>
      </AlertDialogTrigger>

      <AlertDialogContent
        portalProps={{ container: portalContainer }}
        // Taller than a phone screen: without its own scroll the buttons at
        // the bottom cannot be reached.
        className="max-w-2xl overflow-y-auto"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          requestAnimationFrame(() => {
            textareaRef.current?.focus();
          });
        }}
      >
        <Form
          method="post"
          encType="multipart/form-data"
          action={intentInActionUrl ? "?intent=complete-audit" : undefined}
        >
          <input type="hidden" name="intent" value="complete-audit" />

          <AlertDialogHeader>
            <div className="flex items-center gap-2">
              <CheckCircle2 className="size-5 text-success-500" />
              <AlertDialogTitle>Complete Audit</AlertDialogTitle>
            </div>
            <button
              type="button"
              onClick={() => changeOpen(false)}
              className="absolute right-6 top-6 rounded-sm opacity-70 ring-offset-white transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-gray-400 focus:ring-offset-2 disabled:pointer-events-none"
              disabled={formDisabled}
            >
              <X className="size-4" />
              <span className="sr-only">Close</span>
            </button>
          </AlertDialogHeader>

          <AlertDialogDescription asChild>
            <div className="space-y-4">
              <p>
                You are about to complete the audit{" "}
                <span className="font-semibold text-gray-900">{auditName}</span>
                . This action cannot be undone.
              </p>

              {statusLine ? (
                <p
                  role="status"
                  className="rounded-lg bg-gray-50 p-4 text-sm text-gray-600"
                >
                  {statusLine}
                </p>
              ) : (
                <>
                  {result.located + result.unexpected === 0 ? (
                    <div className="rounded-lg border border-warning-300 bg-warning-25 p-3 text-sm text-warning-700">
                      No assets were scanned. Completing now marks all{" "}
                      <span className="font-semibold">{result.expected}</span>{" "}
                      expected assets as missing.
                    </div>
                  ) : isShared ? (
                    <UnfinishedWorkNotice
                      result={result}
                      assigneesWithoutScans={assigneesWithoutScans}
                    />
                  ) : null}

                  <div className="rounded-lg bg-gray-50 p-4">
                    <h4 className="mb-2 text-sm font-semibold text-gray-700">
                      Audit Summary
                    </h4>
                    <div className="grid grid-cols-2 gap-2 text-sm">
                      {auditResultFigures(result, {
                        isAuditCompleted: true,
                      }).map((figure) => (
                        <div key={figure.key} className="flex justify-between">
                          <span className="text-gray-600">{`${figure.label}:`}</span>
                          <span
                            className={tw(
                              "font-medium",
                              FIGURE_TONE[figure.key]
                            )}
                          >
                            {figure.value}
                          </span>
                        </div>
                      ))}
                    </div>
                    {result.unitsAtCompletion ? (
                      <p className="mt-3 text-sm text-gray-600">
                        {describeAuditUnits(result.unitsAtCompletion)}
                      </p>
                    ) : null}
                  </div>
                </>
              )}

              <div className="space-y-2">
                <label
                  htmlFor="completion-note"
                  className="text-sm font-medium text-gray-700"
                >
                  Completion Note (Optional)
                </label>
                <p className="text-sm text-gray-500">
                  Add any final observations or notes about this audit.
                </p>
                <textarea
                  ref={textareaRef}
                  id="completion-note"
                  name="note"
                  placeholder="Add completion notes here..."
                  className="min-h-[120px] w-full rounded-md border border-gray-300 px-3 py-2 text-sm placeholder:text-gray-400 focus:border-primary-300 focus:outline-none focus:ring-2 focus:ring-primary-300/20"
                  rows={5}
                />
              </div>

              <AuditImageUploadSection maxCount={5} disabled={formDisabled} />
            </div>
          </AlertDialogDescription>

          {/* The drawer's own notice sits behind this dialog's overlay, so a
              completion that got no answer has to say so here, before the
              operator confirms again. */}
          <ScanSubmitFailureAlert />

          {showDisabledReason ? (
            <p
              role="alert"
              className="mt-2 rounded border border-warning-300 bg-warning-25 px-3 py-2 text-[13px] text-warning-800"
            >
              {disabledReason}
            </p>
          ) : null}

          <AlertDialogFooter className="mt-4">
            <AlertDialogCancel asChild>
              <Button variant="secondary" type="button">
                Cancel
              </Button>
            </AlertDialogCancel>
            {/* The gate applies inside an open dialog too: it can close while
                the dialog is open (a refused scan removal makes the list
                stale), and a completion cannot be undone. */}
            <Button
              type="submit"
              variant="primary"
              disabled={disabled || formDisabled}
            >
              {formDisabled ? "Completing..." : "Complete Audit"}
            </Button>
          </AlertDialogFooter>
        </Form>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * What may still be going on in a shared audit someone is about to complete:
 * the expected assets without a scan, and the assignees without one. Shows
 * nothing when there is neither.
 *
 * An audit records only the first scan of each asset, so an assignee without a
 * recorded scan may have scanned assets a colleague scanned first, or counted
 * their units again. The text says so next to the names.
 *
 * @param props.result - what the audit holds right now
 * @param props.assigneesWithoutScans - names from `assigneesWithoutRecordedScans`
 */
function UnfinishedWorkNotice({
  result,
  assigneesWithoutScans,
}: {
  result: AuditResult;
  assigneesWithoutScans?: string[];
}) {
  const names = assigneesWithoutScans?.join(", ");
  if (result.missing === 0 && !names) return null;
  return (
    <div className="space-y-2 rounded-lg border border-warning-300 bg-warning-25 p-3 text-sm text-warning-700">
      {result.missing > 0 ? (
        <p>
          <span className="font-semibold">{result.missing}</span> of{" "}
          {result.expected} expected assets{" "}
          {result.missing === 1 ? "has" : "have"} no recorded scan yet.
          Completing now marks {result.missing === 1 ? "it" : "them"} as
          missing.
        </p>
      ) : null}
      {names ? (
        <p>
          No scans recorded for <span className="font-semibold">{names}</span>.
          Only the first scan of each asset is recorded, so they may have
          scanned or counted too.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The Complete Audit dialog of a page whose loader holds the saved result
 * (the audit's header). The result is read again when the dialog opens, and
 * completion waits for that read, as in the scanner, so the summary is never
 * from before scans saved elsewhere since the page loaded.
 *
 * @param props.auditName - the audit's name, for the confirmation
 * @param props.result - the saved result from the page's loader
 * @param props.isShared - whether several people are assigned to the audit
 * @param props.assigneesWithoutScans - assignees no scan is recorded for
 */
export function CompleteAuditDialogWithRefresh({
  auditName,
  result,
  isShared,
  assigneesWithoutScans,
}: {
  auditName: string;
  result: AuditResult;
  isShared: boolean;
  assigneesWithoutScans: string[];
}) {
  const revalidator = useRevalidator();
  const { isRefreshing, onDialogOpenChange } = useCompletionResultRefresh({
    pendingScanCount: 0,
    revalidate: revalidator.revalidate,
  });
  const disabledReason = completeAuditDisabledReason({
    removeRefusal: null,
    pendingScanCount: 0,
    isRemovingScan: false,
    hasUnsavedCount: false,
    isRefreshingResult: isRefreshing,
  });
  return (
    <CompleteAuditDialog
      auditName={auditName}
      result={result}
      isShared={isShared}
      assigneesWithoutScans={assigneesWithoutScans}
      isResultUpdating={isRefreshing}
      disabled={disabledReason !== null}
      disabledReason={disabledReason}
      onOpenChange={onDialogOpenChange}
    />
  );
}
