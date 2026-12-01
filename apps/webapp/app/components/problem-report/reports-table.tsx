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
import { useRef, useState } from "react";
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
import { ProblemReportDetailsDialog } from "./report-details-dialog";
import { ProblemReportReporter, ProblemReportStatusBadge } from "./report-meta";
import { ProblemReportStatusButton } from "./status-button";
import { ProblemReportStatusFilter } from "./status-filter";
import {
  ProblemReportStatusRegion,
  useProblemReportStatusRegion,
} from "./status-region";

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

/** The list with its filters. Reads the route's loader data. */
export function ProblemReportsTable() {
  const { status } = useLoaderData<typeof loader>();
  // Scoped to the filters in the URL: the message goes when the member
  // changes the view, the search or the page.
  const { search } = useLocation();
  const { message, regionRef, announce } = useProblemReportStatusRegion(search);
  const emptyState = EMPTY_STATES[status];

  return (
    <ListContentWrapper className="mb-4">
      <Filters slots={{ "right-of-search": <ProblemReportStatusFilter /> }} />

      <ProblemReportStatusRegion
        message={message}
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
            <Th>Asset</Th>
            <Th>Reported by</Th>
            <Th>Reported</Th>
            <Th>Status</Th>
            <Th>
              <span className="sr-only">Action</span>
            </Th>
          </>
        }
        extraItemComponentProps={{ announce }}
      />
    </ListContentWrapper>
  );
}

/**
 * One report: its text (truncated, opens the full report), the asset, the
 * reporter, the date, the status and the status button.
 */
function ReportRow({
  item,
  extraProps,
}: {
  item: ProblemReportListItem;
  extraProps: { announce: (message: string) => void };
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  /** The text button that opens the full report; focus returns to it. */
  const openerRef = useRef<HTMLElement>(null);
  const resolved = item.resolvedAt !== null;

  return (
    <>
      <Td className="w-full min-w-48 max-w-0 whitespace-normal">
        <Button
          ref={openerRef}
          type="button"
          variant="link-gray"
          className="block w-full text-left font-normal hover:underline"
          aria-label={`Open report: ${item.content}`}
          onClick={() => setDetailsOpen(true)}
        >
          <span className="line-clamp-2 break-words">{item.content}</span>
        </Button>
        <ProblemReportDetailsDialog
          report={item}
          open={detailsOpen}
          onClose={() => setDetailsOpen(false)}
          returnFocusTo={() => openerRef.current}
          onChanged={(message) => {
            setDetailsOpen(false);
            extraProps.announce(message);
          }}
        />
      </Td>
      <Td>
        <div className="flex items-center gap-2">
          <Button
            className="hover:underline"
            to={`/assets/${item.asset.id}/overview`}
            variant="link-gray"
          >
            {item.asset.title}
          </Button>
          {item.asset.archivedAt ? <ArchivedBadge /> : null}
        </div>
      </Td>
      <Td>
        <ProblemReportReporter reporter={item.reporter} />
      </Td>
      <Td>
        <DateS date={item.createdAt} includeTime />
      </Td>
      <Td>
        <ProblemReportStatusBadge resolved={resolved} />
      </Td>
      <Td>
        <ProblemReportStatusButton
          reportId={item.id}
          resolved={resolved}
          reportLabel={item.asset.title}
          onChanged={extraProps.announce}
        />
      </Td>
    </>
  );
}
