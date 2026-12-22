/**
 * Audit Statistics
 *
 * The statistics row of an audit's overview: one card per figure of the
 * audit's result (Expected, Found, Counted short and Not counted when above
 * 0, Missing or Not scanned, Unexpected), each a button that filters the
 * asset list to the rows it counts, and the units line under them when the
 * audit holds quantity-tracked rows.
 *
 * @see {@link file://./../../routes/_layout+/audits.$auditId.overview.tsx}
 * @see {@link file://./../../modules/audit/quantity.ts}
 */
import type { AuditFilterType } from "~/modules/audit/audit-filter-utils";
import type {
  AuditLineCounts,
  AuditResult,
  AuditResultFigure,
} from "~/modules/audit/quantity";
import {
  auditResultFigures,
  describeAuditUnits,
  summarizeAudit,
} from "~/modules/audit/quantity";
import { tw } from "~/utils/tw";

/**
 * The list filter behind each statistics figure, so each figure's number is
 * the length of the list it opens.
 */
export const STAT_FILTERS: Record<AuditResultFigure["key"], AuditFilterType> = {
  expected: "EXPECTED",
  found: "FULLY_FOUND",
  countedShort: "COUNTED_SHORT",
  notCounted: "NOT_COUNTED",
  missing: "MISSING",
  unexpected: "UNEXPECTED",
};

/**
 * The result the overview shows: the audit layout's result, read from the
 * audit's rows, or, when the layout has none, the session's line counts on
 * their own. Without rows every located line reads as found and there is no
 * units line. The overview labels the result with its own
 * `isAuditCompleted`, the state of the read it comes from.
 *
 * @param args.layoutResult - `auditResult` from the audit layout's loader
 * @param args.counts - the session's counters, for the fallback
 * @param args.isAuditCompleted - whether the audit is completed, for the fallback
 * @returns the result to show
 */
export function auditOverviewResult({
  layoutResult,
  counts,
  isAuditCompleted,
}: {
  layoutResult: AuditResult | null | undefined;
  counts: {
    expectedAssetCount: number | null;
    foundAssetCount: number | null;
    missingAssetCount: number | null;
    unexpectedAssetCount: number | null;
  };
  isAuditCompleted: boolean;
}): AuditResult {
  if (layoutResult) return layoutResult;
  const lines: AuditLineCounts = {
    expected: counts.expectedAssetCount || 0,
    found: counts.foundAssetCount || 0,
    missing: counts.missingAssetCount || 0,
    unexpected: counts.unexpectedAssetCount || 0,
  };
  return summarizeAudit({ lines, rows: [], isAuditCompleted });
}

/**
 * Whether the layout's result and the page's own read disagree on whether the
 * audit is completed: a completion committed between the two reads. The
 * overview then reads both again; completing cannot be undone, so the next
 * pair agrees.
 *
 * @param layoutResult - `auditResult` from the audit layout's loader
 * @param isAuditCompleted - whether the page's own read found it completed
 * @returns true when the two reads straddle a completion
 */
export function readsStraddleCompletion(
  layoutResult: AuditResult | null | undefined,
  isAuditCompleted: boolean
): boolean {
  return !!layoutResult && layoutResult.isAuditCompleted !== isAuditCompleted;
}

/** Props for {@link AuditStatistics}. */
type AuditStatisticsProps = {
  /** The audit's result, from {@link auditOverviewResult}. */
  result: AuditResult;
  /** Whether the audit is completed: unlocated lines read Missing only then. */
  isAuditCompleted: boolean;
  /** The list filter in the URL, which marks its card as active. */
  currentFilter: AuditFilterType | null;
  /** Applies a card's list filter. */
  onSelectFilter: (filter: AuditFilterType) => void;
};

/**
 * The statistics cards and the units line of an audit's overview.
 *
 * @param props - see {@link AuditStatisticsProps}
 */
export function AuditStatistics({
  result,
  isAuditCompleted,
  currentFilter,
  onSelectFilter,
}: AuditStatisticsProps) {
  return (
    <>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        {auditResultFigures(result, { isAuditCompleted }).map((figure) => {
          const filterType = STAT_FILTERS[figure.key];
          return (
            <StatCard
              key={figure.key}
              label={figure.label}
              value={figure.value}
              isActive={currentFilter === filterType}
              onClick={() => onSelectFilter(filterType)}
            />
          );
        })}
      </div>
      {result.units ? (
        <p className="mt-3 text-sm text-gray-600">
          {describeAuditUnits(result.units)}
        </p>
      ) : null}
    </>
  );
}

/** One figure of the statistics row, a button applying its list filter. */
function StatCard({
  label,
  value,
  isActive,
  onClick,
}: {
  label: string;
  value: number;
  isActive: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={isActive}
      className={tw(
        "rounded-lg border p-4 text-left transition-all hover:shadow-md",
        isActive
          ? "border-gray-900 bg-gray-900 text-white"
          : "border-gray-200 bg-white text-gray-900 hover:border-gray-300"
      )}
    >
      <div className="text-sm font-medium">{label}</div>
      <div className="mt-1 text-3xl font-bold">{value}</div>
    </button>
  );
}
