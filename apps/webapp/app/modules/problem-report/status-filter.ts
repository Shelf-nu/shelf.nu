/**
 * Problem Report Status Filter
 *
 * The views of the Problem reports list, as the `status` URL value. Shared by
 * the loader, which reads the value, and the filter control, which writes it.
 *
 * @see {@link file://./list.server.ts}
 * @see {@link file://../../components/problem-report/status-filter.tsx}
 */

/** The views, in the order the filter lists them. */
export const PROBLEM_REPORT_STATUS_FILTERS = [
  "open",
  "resolved",
  "all",
] as const;

/** One view of the Problem reports list. */
export type ProblemReportStatusFilter =
  (typeof PROBLEM_REPORT_STATUS_FILTERS)[number];

/** The view the list opens on: the reports still waiting for someone. */
export const DEFAULT_PROBLEM_REPORT_STATUS_FILTER: ProblemReportStatusFilter =
  "open";

/** The words the filter shows for each view. */
export const PROBLEM_REPORT_STATUS_FILTER_LABELS: Record<
  ProblemReportStatusFilter,
  string
> = {
  open: "Open",
  resolved: "Resolved",
  all: "All reports",
};

/**
 * Reads the `status` URL value. Anything that is not a known view is the
 * default view, so a mistyped URL shows open reports rather than an error.
 *
 * @param raw - The `status` search param
 * @returns The view to show
 */
export function parseProblemReportStatusFilter(
  raw: string | null
): ProblemReportStatusFilter {
  const value = raw?.toLowerCase();
  return (
    PROBLEM_REPORT_STATUS_FILTERS.find((status) => status === value) ??
    DEFAULT_PROBLEM_REPORT_STATUS_FILTER
  );
}
