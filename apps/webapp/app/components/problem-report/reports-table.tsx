/**
 * Problem Reports Table
 *
 * The workspace's Problem reports list: search, the status filter, one row
 * per report and the line that says what just happened. The route's loader
 * supplies the rows in the shape `List` expects.
 *
 * @see {@link file://../../routes/_layout+/problem-reports._index.tsx}
 * @see {@link file://./status-button.tsx}
 */
import { useCallback, useId, useMemo, useRef, useState } from "react";
import { useLoaderData, useLocation } from "react-router";
import { ArchivedBadge } from "~/components/assets/archived-badge";
import { List } from "~/components/list";
import { ListContentWrapper } from "~/components/list/content-wrapper";
import { Filters } from "~/components/list/filters";
import { Button } from "~/components/shared/button";
import { DateS } from "~/components/shared/date";
import { Td, Th } from "~/components/table";
import type { ProblemReportListItem } from "~/modules/problem-report/list.server";
import type { ProblemReportStatusFilter as StatusFilterValue } from "~/modules/problem-report/status-filter";
import type { loader } from "~/routes/_layout+/problem-reports._index";
import { tw } from "~/utils/tw";
import { ProblemReportDetailsDialog } from "./report-details-dialog";
import { ProblemReportReporter, ProblemReportStatusBadge } from "./report-meta";
import { ProblemReportStatusButton } from "./status-button";
import { ProblemReportStatusFilter } from "./status-filter";
import {
  ProblemReportStatusRegion,
  useProblemReportStatusRegion,
} from "./status-region";
import { useProblemReportStatusRequest } from "./status-request";

/** What the list says when a view has no reports and no search is active. */
const EMPTY_STATES: Record<StatusFilterValue, { title: string; text: string }> =
  {
    open: {
      title: "No open problem reports",
      text: "When a member uses Report a problem on an asset, the report shows up here until someone marks it resolved.",
    },
    resolved: {
      title: "No resolved problem reports",
      text: "Reports you mark resolved are kept here.",
    },
    all: {
      title: "No problem reports yet",
      text: "Members report a problem from an asset's Actions menu. Their reports are listed here.",
    },
  };

/**
 * How the row adapts to the room it has, so the status and the action are on
 * screen without scrolling sideways at every width:
 *
 * - from 1400px: six columns (report, asset, reporter, date, status, action).
 *   Six columns need about 1100px next to the open sidebar. A 1280px window
 *   has less, and would leave the report text a few words per line;
 * - from `md` to 1400px: the asset, reporter and date move under the report
 *   text, leaving three columns;
 * - below `md`: the status moves under the report text too, and the action
 *   cell drops below the report cell, leaving one column.
 *
 * The asset, reporter, date and status are plain display, so each has a cell
 * and a stacked copy, never shown together: a pair uses one of these classes
 * and its opposite. The status button holds request state, so there is only
 * ever one per row: its cell is a table cell from `md` and a block under the
 * report cell below it (two block cells in a row stack in one column).
 */
const WIDE_ONLY = "hidden min-[1400px]:table-cell";
const BELOW_WIDE = "min-[1400px]:hidden";
const FROM_TABLET = "hidden md:table-cell";
const BELOW_TABLET = "md:hidden";
/** The report cell: a block without its bottom border below `md`. */
const REPORT_CELL =
  "block max-w-none whitespace-normal border-b-0 pb-3 md:table-cell md:w-full md:max-w-0 md:border-b md:pb-4";
/** The action cell: a block under the report cell below `md`. */
const ACTION_CELL =
  "block max-w-none whitespace-normal pt-0 md:table-cell md:pt-4";

/** The table's one report dialog, as the rows use it. */
type ReportDialogs = {
  /** The report whose dialog is open, or null. */
  openReportId: string | null;
  open: (reportId: string) => void;
  close: () => void;
  /** Whether the last close was caused by an answer; see `closedByAnswer`. */
  keepFocusForAnswer: () => boolean;
};

/** The list with its filters. Reads the route's loader data. */
export function ProblemReportsTable() {
  const { status, items } = useLoaderData<typeof loader>();
  // Scoped to the filters in the URL: the message goes when the member
  // changes the view, the search or the page.
  const { search } = useLocation();
  const { message, tone, regionRef, announce } =
    useProblemReportStatusRegion(search);
  /**
   * The report whose dialog is open, if any. Kept here, not in the rows, so
   * there is one dialog at most and an answer to any row's request can close
   * it: the line that reports the answer is on the page behind the dialog.
   */
  const [openReportId, setOpenReportId] = useState<string | null>(null);
  /**
   * Whether the dialog last closed because the server answered. Focus then
   * goes to the line that says what happened, not back to the row that
   * opened the dialog, which may be about to leave the list.
   */
  const closedByAnswer = useRef(false);

  // A dialog ends with its row. When the report is no longer among the rows
  // (another page or view, or it left the list), its id is dropped, so the
  // dialog does not open by itself if the report is listed again later.
  // Adjusted while rendering, so no frame shows a dialog without its row.
  if (
    openReportId !== null &&
    !items.some((item) => item.id === openReportId)
  ) {
    setOpenReportId(null);
  }

  const dialogs = useMemo<ReportDialogs>(
    () => ({
      openReportId,
      open: (reportId) => {
        closedByAnswer.current = false;
        setOpenReportId(reportId);
      },
      close: () => setOpenReportId(null),
      keepFocusForAnswer: () => closedByAnswer.current,
    }),
    [openReportId]
  );
  // Every answer, accepted or refused, from any row: close the open dialog,
  // whichever report it shows, then say what happened.
  const announceChange = useCallback(
    (sentence: string) => {
      closedByAnswer.current = true;
      setOpenReportId(null);
      announce(sentence);
    },
    [announce]
  );
  const announceRefusal = useCallback(
    (refusal: string) => {
      closedByAnswer.current = true;
      setOpenReportId(null);
      announce(refusal, "refused");
    },
    [announce]
  );
  const emptyState = EMPTY_STATES[status];

  return (
    <ListContentWrapper className="mb-4">
      <Filters slots={{ "right-of-search": <ProblemReportStatusFilter /> }} />

      <ProblemReportStatusRegion
        message={message}
        tone={tone}
        regionRef={regionRef}
        className="rounded border bg-white px-4 py-3"
      />

      <List
        ItemComponent={ReportRow}
        // The first column is the report text, not a name.
        hideFirstHeaderColumn
        customEmptyStateContent={{
          title: emptyState.title,
          text: <p>{emptyState.text}</p>,
        }}
        headerChildren={
          <>
            <Th>Report</Th>
            <Th className={WIDE_ONLY}>Asset</Th>
            <Th className={WIDE_ONLY}>Reported by</Th>
            <Th className={WIDE_ONLY}>Reported</Th>
            <Th className={FROM_TABLET}>Status</Th>
            <Th className={FROM_TABLET}>
              <span className="sr-only">Action</span>
            </Th>
          </>
        }
        extraItemComponentProps={{ announceChange, announceRefusal, dialogs }}
      />
    </ListContentWrapper>
  );
}

/**
 * One report: its text (truncated, opens the full report), the asset, the
 * reporter, the date, the status and the status button. Where each piece
 * sits depends on the width; see the classes above.
 */
function ReportRow({
  item,
  extraProps,
}: {
  item: ProblemReportListItem;
  extraProps: {
    announceChange: (message: string) => void;
    announceRefusal: (message: string) => void;
    dialogs: ReportDialogs;
  };
}) {
  const { announceChange, announceRefusal, dialogs } = extraProps;
  /** The text button that opens the full report; focus returns to it. */
  const openerRef = useRef<HTMLElement>(null);
  const textId = useId();
  // The row owns the request, so the answer is handled whether the row's
  // button or the dialog's was pressed, and whether or not a dialog is open
  // when it arrives.
  const request = useProblemReportStatusRequest({
    onChanged: announceChange,
    onRefused: announceRefusal,
  });
  const resolved = item.resolvedAt !== null;

  const assetLink = (
    <span className="flex min-w-0 items-center gap-2">
      <Button
        className="truncate hover:underline"
        to={`/assets/${item.asset.id}/overview`}
        variant="link-gray"
      >
        {item.asset.title}
      </Button>
      {item.asset.archivedAt ? <ArchivedBadge /> : null}
    </span>
  );
  const reporter = <ProblemReportReporter reporter={item.reporter} />;
  const reportedAt = <DateS date={item.createdAt} includeTime />;
  const statusBadge = <ProblemReportStatusBadge resolved={resolved} />;

  return (
    <>
      <Td className={REPORT_CELL}>
        <Button
          ref={openerRef}
          type="button"
          variant="link-gray"
          className="block w-full text-left font-normal hover:underline"
          // A short name that says what the button does; the report text
          // is its description, so it is still read after the name.
          aria-label={`Open report on ${item.asset.title}`}
          aria-describedby={textId}
          onClick={() => dialogs.open(item.id)}
        >
          <span id={textId} className="line-clamp-2 break-words">
            {item.content}
          </span>
        </Button>
        <div
          className={tw(
            "mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-600",
            BELOW_WIDE
          )}
        >
          {assetLink}
          {reporter}
          {reportedAt}
        </div>
        <div className={tw("mt-3", BELOW_TABLET)}>{statusBadge}</div>
        <ProblemReportDetailsDialog
          report={item}
          open={dialogs.openReportId === item.id}
          onClose={dialogs.close}
          returnFocusTo={() =>
            dialogs.keepFocusForAnswer() ? null : openerRef.current
          }
          request={request}
        />
      </Td>
      <Td className={WIDE_ONLY}>{assetLink}</Td>
      <Td className={WIDE_ONLY}>{reporter}</Td>
      <Td className={WIDE_ONLY}>{reportedAt}</Td>
      <Td className={FROM_TABLET}>{statusBadge}</Td>
      <Td className={ACTION_CELL}>
        <ProblemReportStatusButton
          reportId={item.id}
          resolved={resolved}
          reportLabel={item.asset.title}
          request={request}
        />
      </Td>
    </>
  );
}
