/**
 * Asset Problem Reports Card
 *
 * The open problem reports on this asset, on its overview: the text, who
 * reported it, when, and "Mark resolved". Shown to members who may read
 * reports; for everyone else the loader sends `null` and the card renders
 * nothing, so no report text reaches their browser.
 *
 * The card disappears when the asset has no open reports. After the last one
 * is resolved it stays for the rest of the visit, holding the line that says
 * so, because that line has keyboard focus.
 *
 * @see {@link file://../../routes/_layout+/assets.$assetId.overview.tsx}
 * @see {@link file://../problem-report/status-button.tsx}
 */
import type { CSSProperties } from "react";
import { useCallback } from "react";
import { useLoaderData } from "react-router";
import type { ProblemReportListItem } from "~/modules/problem-report/list.server";
import type { loader } from "~/routes/_layout+/assets.$assetId.overview";
import { tw } from "~/utils/tw";
import { ProblemReportReporter } from "../problem-report/report-meta";
import { ProblemReportStatusButton } from "../problem-report/status-button";
import {
  ProblemReportStatusRegion,
  useProblemReportStatusRegion,
} from "../problem-report/status-region";
import { useProblemReportStatusRequest } from "../problem-report/status-request";
import { Button } from "../shared/button";
import { DateS } from "../shared/date";

/** Props for {@link AssetProblemReportsCard}. */
type AssetProblemReportsCardProps = {
  className?: string;
  style?: CSSProperties;
};

/**
 * The card. Reads `asset` and `openProblemReports` from the overview loader.
 *
 * @param props.className - Extra classes for the card
 * @param props.style - Inline style for the card
 */
export function AssetProblemReportsCard({
  className,
  style,
}: AssetProblemReportsCardProps) {
  const { asset, openProblemReports } = useLoaderData<typeof loader>();
  // Scoped to the asset: a message never follows the member to another one.
  const { message, tone, regionRef, announce } = useProblemReportStatusRegion(
    asset.id
  );
  const announceRefusal = useCallback(
    (refusal: string) => announce(refusal, "refused"),
    [announce]
  );

  // `null`: this member may not read reports.
  if (!openProblemReports) return null;

  const { reports, total } = openProblemReports;
  const hasReports = reports.length > 0;
  const hidden = total - reports.length;

  // The region stays mounted, even while the card shows nothing, so the
  // first message is announced and can take focus.
  if (!hasReports && !message) {
    return <ProblemReportStatusRegion message={null} regionRef={regionRef} />;
  }

  return (
    <section
      aria-label="Open problem reports"
      className={tw("rounded border bg-white", className)}
      style={style}
    >
      <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
        <h5>Open problem reports{hasReports ? ` (${total})` : ""}</h5>

        <Button
          to="/problem-reports"
          variant="block-link-gray"
          className="!mt-0"
        >
          View all
        </Button>
      </div>

      <ProblemReportStatusRegion
        message={message}
        tone={tone}
        regionRef={regionRef}
        className="border-b px-4 py-3"
      />

      <ul>
        {reports.map((report) => (
          <OpenReportItem
            key={report.id}
            report={report}
            assetTitle={asset.title}
            onChanged={announce}
            onRefused={announceRefusal}
          />
        ))}
      </ul>

      {hidden > 0 ? (
        <p className="border-t px-4 py-3 text-sm text-gray-600">
          {hidden} more open {hidden === 1 ? "report" : "reports"} on this
          asset. See {hidden === 1 ? "it" : "them"} in{" "}
          {/* Opens the list searched by this asset's name, in the open view. */}
          <Button
            to={`/problem-reports?s=${encodeURIComponent(asset.title)}`}
            variant="link"
          >
            Problem reports
          </Button>
          .
        </p>
      ) : null}
    </section>
  );
}

/**
 * One open report in the card: its text, who reported it and when, and "Mark
 * resolved". It owns the report's request state for as long as it is listed.
 *
 * @param props.report - The report
 * @param props.assetTitle - Names the report for screen readers
 * @param props.onChanged - Called with the sentence for an accepted change
 * @param props.onRefused - Called with the refusal for a refused one
 */
function OpenReportItem({
  report,
  assetTitle,
  onChanged,
  onRefused,
}: {
  report: ProblemReportListItem;
  assetTitle: string;
  onChanged: (message: string) => void;
  onRefused: (message: string) => void;
}) {
  const request = useProblemReportStatusRequest({ onChanged, onRefused });

  return (
    <li className="border-b px-4 py-3 last:border-b-0">
      <p className="mb-2 whitespace-pre-wrap break-words text-sm text-gray-900">
        {report.content}
      </p>
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-gray-600">
        <ProblemReportReporter reporter={report.reporter} />
        <DateS date={report.createdAt} includeTime />
      </p>
      <ProblemReportStatusButton
        reportId={report.id}
        resolved={false}
        reportLabel={assetTitle}
        request={request}
      />
    </li>
  );
}
