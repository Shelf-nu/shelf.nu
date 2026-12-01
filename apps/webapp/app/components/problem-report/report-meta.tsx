/**
 * Problem Report Meta
 *
 * The small pieces every view of a report shares: who reported it, and the
 * Open or Resolved badge.
 *
 * @see {@link file://./reports-table.tsx}
 * @see {@link file://../assets/asset-problem-reports-card.tsx}
 */
import { Badge } from "~/components/shared/badge";
import { UserBadge } from "~/components/shared/user-badge";
import type { ProblemReportListItem } from "~/modules/problem-report/list.server";
import { BADGE_COLORS } from "~/utils/badge-colors";

/**
 * The reporter as a chip, or plain words when their user row is gone.
 *
 * @param props.reporter - The report's reporter relation
 */
export function ProblemReportReporter({
  reporter,
}: {
  reporter: ProblemReportListItem["reporter"];
}) {
  return reporter ? (
    <UserBadge user={reporter} />
  ) : (
    <span className="text-gray-500">Former member</span>
  );
}

/**
 * Open (amber: waiting for someone) or Resolved (green).
 *
 * @param props.resolved - Whether the report has a `resolvedAt`
 */
export function ProblemReportStatusBadge({ resolved }: { resolved: boolean }) {
  const tone = resolved ? BADGE_COLORS.green : BADGE_COLORS.amber;
  return (
    <Badge color={tone.bg} textColor={tone.text}>
      {resolved ? "Resolved" : "Open"}
    </Badge>
  );
}
