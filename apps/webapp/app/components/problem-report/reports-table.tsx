/**
 * Problem Reports Table
 *
 * The workspace's Issues list: search, the status filter, one row
 * per report and the line that says what just happened. The route's loader
 * supplies the rows in the shape `List` expects.
 *
 * What is open and what was just said is decided in `list-state.ts`; this
 * file lays the rows out and wires their controls to it.
 *
 * @see {@link file://../../routes/_layout+/issues._index.tsx}
 * @see {@link file://./list-state.ts}
 * @see {@link file://./status-button.tsx}
 */
import { useCallback, useId, useMemo, useRef } from "react";
import { ImageIcon } from "lucide-react";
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
import type { loader } from "~/routes/_layout+/issues._index";
import { tw } from "~/utils/tw";
import type { ProblemReportsListState } from "./list-state";
import { useProblemReportsListState } from "./list-state";
import { ProblemReportDetailsDialog } from "./report-details-dialog";
import { ProblemReportReporter, ProblemReportStatusBadge } from "./report-meta";
import { ProblemReportStatusButton } from "./status-button";
import { ProblemReportStatusFilter } from "./status-filter";
import { ProblemReportStatusRegion } from "./status-region";
import { useProblemReportStatusRequest } from "./status-request";

/** What the list says when a view has no reports and no search is active. */
const EMPTY_STATES: Record<StatusFilterValue, { title: string; text: string }> =
  {
    open: {
      title: "No open issues",
      text: "When a member uses Report an issue on an asset, the issue shows up here until someone marks it resolved.",
    },
    resolved: {
      title: "No resolved issues",
      text: "Issues you mark resolved are kept here.",
    },
    all: {
      title: "No issues yet",
      text: "Members report an issue from an asset's Actions menu. Their issues are listed here.",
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

/** The list with its filters. Reads the route's loader data. */
export function ProblemReportsTable() {
  const { status, items } = useLoaderData<typeof loader>();
  // The view is the URL's filters, search and page: what is open and what
  // was just said both end when it changes. The rules are in `list-state`.
  const { search } = useLocation();
  const rowIds = useMemo(() => items.map((item) => item.id), [items]);
  const list = useProblemReportsListState({ scope: search, rowIds });
  const { message, tone, regionRef } = list;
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
            <Th>Issue</Th>
            <Th className={WIDE_ONLY}>Asset</Th>
            <Th className={WIDE_ONLY}>Reported by</Th>
            <Th className={WIDE_ONLY}>Reported</Th>
            <Th className={FROM_TABLET}>Status</Th>
            <Th className={FROM_TABLET}>
              <span className="sr-only">Action</span>
            </Th>
          </>
        }
        extraItemComponentProps={{ list }}
      />
    </ListContentWrapper>
  );
}

/**
 * One report: its text (truncated, opens the full report), how many photos it
 * has, the asset, the reporter, the date, the status and the status button.
 * Where each piece sits depends on the width; see the classes above.
 */
function ReportRow({
  item,
  extraProps,
}: {
  item: ProblemReportListItem;
  extraProps: { list: ProblemReportsListState };
}) {
  const { list } = extraProps;
  /** The text button that opens the full report; focus returns to it. */
  const openerRef = useRef<HTMLElement>(null);
  const hintId = useId();
  const { answer } = list;
  // The row owns the request, so its answer is reported whether the row's
  // button or the dialog's was pressed, and whether or not a dialog is open
  // when it arrives.
  const request = useProblemReportStatusRequest({
    onChanged: useCallback(
      (sentence: string) => answer(sentence, "done"),
      [answer]
    ),
    onRefused: useCallback(
      (refusal: string) => answer(refusal, "refused"),
      [answer]
    ),
  });
  const resolved = item.resolvedAt !== null;
  const photoCount = item.photos.length;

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
          // The visible report text names the button, so what a member sees
          // is what voice control and a screen reader call it. What pressing
          // it does is the description, read after the name.
          aria-describedby={hintId}
          onClick={() => list.openDialog(item.id)}
        >
          <span className="line-clamp-2 break-words">{item.content}</span>
        </Button>
        <span id={hintId} className="sr-only">
          Opens the full issue on {item.asset.title}
        </span>
        {/* Only the count: the photos themselves are in the full issue. */}
        {photoCount > 0 ? (
          <p className="mt-1 flex items-center gap-1 text-sm text-gray-600">
            <ImageIcon className="size-4 shrink-0" aria-hidden="true" />
            {photoCount} {photoCount === 1 ? "photo" : "photos"}
          </p>
        ) : null}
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
          open={list.openReportId === item.id}
          onClose={list.closeDialog}
          returnFocusTo={() =>
            list.returnsFocusOnClose() ? openerRef.current : null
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
