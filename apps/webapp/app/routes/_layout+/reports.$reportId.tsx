/**
 * Report Runner Route
 *
 * Dynamic route that renders a specific report based on the reportId param.
 * The route owns three concerns:
 *   1. Permission, plan and data loading via the per-report `*Report` server
 *      helpers. A workspace whose plan has no reports goes to the unlock page.
 *   2. The page chrome (header, footer).
 *   3. Stitching together the small set of composition primitives
 *      (`ReportExportActions`, `ReportFilterBar`, `ReportContentSwitch`)
 *      that live under `~/components/reports/`.
 *
 * Each piece below — including the row-click handlers (`useReportRowHandlers`)
 * and the CSV export flow (`useCsvExport`) — lives in its own module so
 * the page component stays a thin wiring layer.
 *
 * @see {@link file://../../modules/reports/registry.ts}
 * @see {@link file://../../modules/reports/helpers.server.ts}
 * @see {@link file://../../components/reports/index.ts}
 */

import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { data, redirect, useLoaderData, useNavigation } from "react-router";

import Header from "~/components/layout/header";
import {
  ReportContentSwitch,
  ReportExportActions,
  ReportFilterBar,
  ReportFooter,
  useCsvExport,
  useReportRowHandlers,
} from "~/components/reports";
import { auditCompletionReport } from "~/modules/reports/audit-completion.server";
import { canonicalReportFilterSearch } from "~/modules/reports/filter-params";
import {
  loadReportFilterOptions,
  resolveReportFilters,
} from "~/modules/reports/filters.server";
import {
  resolveTimeframe,
  bookingComplianceReport,
  overdueItemsReport,
  idleAssetsReport,
  custodySnapshotReport,
  topBookedAssetsReport,
  topBookedKitsReport,
  assetDistributionReport,
  assetInventoryReport,
  monthlyBookingTrendsReport,
  assetUtilizationReport,
  assetActivityReport,
  type BookingComplianceSortColumn,
} from "~/modules/reports/helpers.server";
import { getReportById } from "~/modules/reports/registry";
import type {
  ChartSeries,
  ComplianceData,
  DistributionBreakdown,
  ReportPayload,
  TimeframePreset,
  TopBookedAssetRow,
  TopBookedKitRow,
} from "~/modules/reports/types";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { getClientHint } from "~/utils/client-hints";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { error, safeRedirect } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import { getIntParam } from "~/utils/search-params-number";
import { workspaceCanUseReports } from "~/utils/subscription.server";
import { tw } from "~/utils/tw";

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: appendToMetaTitle(data?.report?.title || "Report") },
];

/**
 * Adds the report-specific name to the breadcrumb trail (e.g.
 * "Reports > Top Booked Assets"). The parent `reports.tsx` layout supplies
 * the leading "Reports" crumb.
 */
export const handle = {
  breadcrumb: (match: { data?: { report?: { title?: string } } }) =>
    match?.data?.report?.title || "Report",
};

/**
 * Resolves the requested report and runs it with the filters in the query
 * string: timeframe, category, location, custodian, threshold and page.
 * Numeric parameters that are missing or unreadable fall back to their
 * defaults rather than reaching the report as `NaN`.
 *
 * Reports are part of the Plus and Team plans: when the workspace's plan does
 * not include them, the loader redirects to `/reports`, the unlock page. A
 * filter link in a legacy or comma-joined spelling redirects to the same
 * report in the form the filter bar edits.
 *
 * @returns The report's data for the current filters, its id, and the page
 *   header; or a redirect to `/reports` when the plan does not include
 *   reports, or to the canonical filter link
 * @throws A route error response carrying the failure's status: 404 for an
 *   unknown report; 403 for one not yet enabled, or when the caller lacks
 *   `reports: read`
 */
export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  // Read outside the try so the catch can name the report.
  const { reportId } = params;

  try {
    if (!reportId) {
      throw new ShelfError({
        cause: null,
        message: "Report ID is required",
        label: "Report",
      });
    }

    // Validate report exists and is enabled
    const reportDef = getReportById(reportId);
    if (!reportDef) {
      throw new ShelfError({
        cause: null,
        message: `Report "${reportId}" not found`,
        label: "Report",
        status: 404,
      });
    }

    if (!reportDef.enabled) {
      throw new ShelfError({
        cause: null,
        message: `Report "${reportDef.title}" is not yet available`,
        label: "Report",
        status: 403,
      });
    }

    // Check permissions. `currentOrganization` supplies the workspace currency
    // for the reports whose KPI strings carry money values.
    const { organizationId, organizations, currentOrganization, access } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.reports,
        action: PermissionAction.read,
      });

    // Reports are part of the Plus and Team plans. A workspace without them
    // goes to the reports index, which explains that and offers the upgrade,
    // rather than to an error screen.
    if (!(await workspaceCanUseReports({ organizationId, organizations }))) {
      return redirect("/reports");
    }

    // Parse search params for filters
    const url = new URL(request.url);

    // Chips and pickers add and remove single `key=value` pairs, so a link in
    // a legacy spelling (`statuses=a,b`, `custodian=`) is first rewritten to
    // the form they edit.
    const canonicalSearch = canonicalReportFilterSearch(url.searchParams);
    if (canonicalSearch) {
      const query = canonicalSearch.toString();
      return redirect(
        safeRedirect(
          query ? `${url.pathname}?${query}` : url.pathname,
          "/reports"
        )
      );
    }

    const timeframePreset =
      (url.searchParams.get("timeframe") as TimeframePreset) || "last_30d";
    const customFrom = url.searchParams.get("from");
    const customTo = url.searchParams.get("to");

    // Resolve the acting user's date/time formatting preferences so timeframe
    // labels (e.g. custom ranges) render in their configured format. The
    // filters are verified against the workspace and the pick-lists loaded in
    // the same round so the page renders in one pass.
    const [formatPrefs, reportFilters, filterOptions] = await Promise.all([
      resolveUserFormatPrefsById(userId, getClientHint(request)),
      resolveReportFilters({
        organizationId,
        searchParams: url.searchParams,
        reportDef,
      }),
      loadReportFilterOptions({ organizationId, reportDef }),
    ]);

    const timeframe = resolveTimeframe(
      timeframePreset,
      customFrom ? new Date(customFrom) : undefined,
      customTo ? new Date(customTo) : undefined,
      formatPrefs
    );

    // Load report data based on report ID
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let reportData: ReportPayload<any>;

    switch (reportId) {
      case "booking-compliance": {
        // Parse sort params for server-side sorting
        const sortBy = (url.searchParams.get("sortBy") ||
          "scheduledEnd") as BookingComplianceSortColumn;
        const sortOrder = (url.searchParams.get("sortOrder") || "desc") as
          | "asc"
          | "desc";
        reportData = await bookingComplianceReport({
          organizationId,
          timeframe,
          // Anchor trend-chart axis labels in the acting user's timezone.
          timeZone: formatPrefs.timeZone,
          statusFilter:
            reportFilters.bookingStatuses.length > 0
              ? reportFilters.bookingStatuses
              : undefined,
          custodianTeamMemberId: reportFilters.teamMemberId ?? undefined,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
          sortBy,
          sortOrder,
        });
        break;
      }

      case "overdue-items":
        reportData = await overdueItemsReport({
          organizationId,
          currency: currentOrganization.currency,
          custodianTeamMemberId: reportFilters.teamMemberId ?? undefined,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "idle-assets":
        reportData = await idleAssetsReport({
          organizationId,
          currency: currentOrganization.currency,
          // A threshold below one day puts the cutoff at or after now, which
          // marks every asset idle.
          idleThresholdDays: getIntParam(url.searchParams, "days", 30, {
            min: 1,
          }),
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "custody-snapshot":
        reportData = await custodySnapshotReport({
          organizationId,
          currency: currentOrganization.currency,
          teamMemberId: reportFilters.teamMemberId ?? undefined,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "top-booked-assets":
        reportData = await topBookedAssetsReport({
          organizationId,
          timeframe,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "top-booked-kits":
        reportData = await topBookedKitsReport({
          organizationId,
          timeframe,
          kitFilter: {
            categoryIds: reportFilters.params.categoryIds,
            locationIds: reportFilters.params.locationIds,
          },
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "distribution":
        reportData = await assetDistributionReport({
          organizationId,
          currency: currentOrganization.currency,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "asset-inventory":
        reportData = await assetInventoryReport({
          organizationId,
          currency: currentOrganization.currency,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "monthly-booking-trends":
        reportData = await monthlyBookingTrendsReport({
          organizationId,
          timeframe,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 12),
        });
        break;

      case "asset-utilization":
        reportData = await assetUtilizationReport({
          organizationId,
          timeframe,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "asset-activity":
        reportData = await assetActivityReport({
          organizationId,
          timeframe,
          assetId: reportFilters.assetId ?? undefined,
          assetFilter: reportFilters.assetFilter,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      case "audit-completion":
        reportData = await auditCompletionReport({
          organizationId,
          userId,
          assignedOnly: !access.audits.seeAll,
          timeframe,
          page: getIntParam(url.searchParams, "page", 1),
          pageSize: getIntParam(url.searchParams, "pageSize", 50),
        });
        break;

      default:
        throw new ShelfError({
          cause: null,
          message: `Report "${reportId}" is not implemented`,
          label: "Report",
          status: 500,
        });
    }

    return data({
      ...reportData,
      reportId,
      // Standard header object for the app's Header component
      header: {
        title: reportData.report.title,
        subHeading: reportData.report.description,
      },
      // Filter bar inputs. The paged pick-lists and their totals are spread
      // onto the top level because the shared `DynamicDropdown` reads them
      // from the route's loader data by key (`categories`/`totalCategories`).
      ...filterOptions,
      filterOptions,
      filterConfigs: reportDef.filters,
      activeFilters: reportFilters.active,
      ignoredFilterCount: reportFilters.ignoredCount,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, reportId });
    throw data(error(reason), { status: reason.status });
  }
}

export default function ReportPage() {
  const loaderData = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const handlers = useReportRowHandlers();

  // Show loading state when navigating (timeframe change, pagination, etc.)
  const isLoading = navigation.state === "loading";

  const {
    reportId,
    kpis,
    rows,
    filters,
    computedMs,
    totalRows,
    page,
    pageSize,
    complianceData,
    topBookedAsset,
    topBookedKit,
    distributionBreakdown,
    chartSeries,
    filterOptions,
    filterConfigs,
    activeFilters,
    ignoredFilterCount,
  } = loaderData as typeof loaderData & {
    complianceData?: ComplianceData;
    topBookedAsset?: TopBookedAssetRow | null;
    topBookedKit?: TopBookedKitRow | null;
    distributionBreakdown?: DistributionBreakdown;
    chartSeries?: ChartSeries[];
  };

  const { isExporting, handleExport } = useCsvExport(
    reportId,
    filters.timeframe.preset
  );

  const hasData = rows.length > 0;

  return (
    <>
      <Header>
        <ReportExportActions
          reportId={reportId}
          timeframe={filters.timeframe}
          hasData={hasData}
          isExporting={isExporting}
          onCsvExport={handleExport}
        />
      </Header>

      <div className="flex flex-1 flex-col gap-2 px-4 pb-4 md:mt-4 md:px-0">
        <ReportFilterBar
          reportId={reportId}
          timeframe={filters.timeframe}
          isLoading={isLoading}
          filterConfigs={filterConfigs}
          activeFilters={activeFilters}
          ignoredFilterCount={ignoredFilterCount}
          filterOptions={filterOptions}
        />

        <div className={tw("transition-opacity", isLoading && "opacity-60")}>
          <ReportContentSwitch
            reportId={reportId}
            rows={rows}
            kpis={kpis}
            totalRows={totalRows}
            timeframe={filters.timeframe}
            complianceData={complianceData}
            topBookedAsset={topBookedAsset}
            topBookedKit={topBookedKit}
            distributionBreakdown={distributionBreakdown}
            chartSeries={chartSeries}
            handlers={handlers}
            hasActiveFilters={activeFilters.length > 0}
          />
        </div>

        <div className="rounded border border-gray-200 bg-white px-4 py-2">
          <ReportFooter
            computedMs={computedMs}
            totalRows={totalRows}
            page={page}
            pageSize={pageSize}
            hideRowCount={
              reportId === "distribution" ||
              reportId === "monthly-booking-trends"
            }
          />
        </div>
      </div>
    </>
  );
}
