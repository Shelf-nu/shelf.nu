/**
 * Reports Module — Type Definitions
 *
 * Defines the data contracts for the reports system. These types are used by:
 * - Report loaders (server-side data fetching)
 * - Report components (client-side rendering)
 * - Report registry (configuration)
 *
 * @see {@link file://./registry.ts}
 * @see {@link file://./helpers.server.ts}
 */

import type {
  AssetStatus,
  AssetType,
  AuditStatus,
  BookingStatus,
  Currency,
  CustomFieldType,
} from "@prisma/client";
import type { ResolvableAssetModelImage } from "../asset/image-resolution";

// -----------------------------------------------------------------------------
// KPI Types
// -----------------------------------------------------------------------------

/** Format hints for KPI value display */
export type KpiFormat = "number" | "currency" | "percent" | "duration";

/**
 * A single KPI card's data. Pre-aggregated by the loader — components never
 * compute these from row arrays.
 */
export interface ReportKpi {
  /** Unique identifier for the KPI within this report */
  id: string;
  /** Human-readable label (e.g., "Completed on time") */
  label: string;
  /** The main value (already formatted as string for display flexibility) */
  value: string;
  /** Raw numeric value for sorting/comparison (optional) */
  rawValue?: number;
  /** Format hint for the value */
  format: KpiFormat;
  /** Period-over-period delta (e.g., "+12%", "-5") — null if not applicable */
  delta?: string | null;
  /** Whether delta is positive, negative, or neutral */
  deltaType?: "positive" | "negative" | "neutral";
  /** Label for the comparison period (e.g., "vs prior 30d") */
  deltaPeriodLabel?: string;
  /** Optional link destination when KPI is clicked */
  href?: string;
  /** Optional description for tooltips or additional context */
  description?: string;
}

// -----------------------------------------------------------------------------
// Timeframe Types
// -----------------------------------------------------------------------------

/** Preset timeframe options */
export type TimeframePreset =
  | "today"
  | "last_7d"
  | "last_30d"
  | "last_90d"
  | "this_month"
  | "last_month"
  | "this_quarter"
  | "this_year"
  | "all_time"
  | "custom";

/**
 * Resolved timeframe with actual dates. Used by loaders to query data.
 */
export interface ResolvedTimeframe {
  preset: TimeframePreset;
  from: Date;
  to: Date;
  /** Human-readable label (e.g., "Last 30 days", "Jan 1 - Jan 31") */
  label: string;
}

// -----------------------------------------------------------------------------
// Filter Types
// -----------------------------------------------------------------------------

/**
 * Filter types supported by reports. Each one the registry declares for a
 * report is rendered by the filter bar and honoured by the report's loader,
 * CSV and PDF through `resolveReportFilters`.
 *
 * - `custom_field`: "field is value" on the workspace's TEXT, OPTION and
 *   BOOLEAN custom fields.
 * - `asset_model`: assets of the chosen models.
 */
export type FilterType =
  | "status"
  | "location"
  | "category"
  | "team_member"
  | "asset"
  | "booking"
  | "custom_field"
  | "asset_model";

/** A single filter value */
export interface ReportFilter {
  type: FilterType;
  value: string;
  label: string;
}

/**
 * One filter currently applied to a report, labelled for the chip row and
 * removable by deleting exactly `param=value` from the query string.
 */
export interface ActiveReportFilter {
  type: FilterType;
  /** Query key holding this filter (`category`, `cf`, ...). */
  param: string;
  /** Exact query value to delete to remove this one filter. */
  value: string;
  /** What the chip says, e.g. "Category: Cameras". */
  label: string;
}

/** A custom field the filter bar offers, with the values it can take. */
export interface ReportCustomFieldOption {
  id: string;
  name: string;
  type: CustomFieldType;
  /**
   * Values to pick from; OPTION lists its options, BOOLEAN yes/no. Empty
   * when {@link valuesOnDemand} is set.
   */
  values: string[];
  /** True when a TEXT field holds more distinct values than were loaded. */
  hasMoreValues: boolean;
  /**
   * True for TEXT fields: the picker loads their values from
   * `/api/reports/custom-field-values` when the field is opened.
   */
  valuesOnDemand: boolean;
}

/**
 * What `/api/reports/custom-field-values` answers: one TEXT field's distinct
 * values, most frequent first.
 */
export type ReportCustomFieldValuesPayload = {
  /** The field the values belong to, so a late answer cannot label another. */
  customFieldId: string;
  values: string[];
  /** True when the field holds more values than were returned. */
  hasMore: boolean;
};

/** One selectable status for the status dropdown. */
export interface ReportStatusOption {
  value: string;
  label: string;
}

/**
 * Pick-list payload for the filter bar. Lists stay empty for filter types
 * the report does not declare. The paged lists (`categories`, `locations`,
 * `teamMembers`, `assetModels`) and their totals are spread onto the report
 * loader's top level, where the shared `DynamicDropdown` reads them.
 */
export interface ReportFilterOptions {
  categories: { id: string; name: string; color: string }[];
  totalCategories: number;
  locations: { id: string; name: string }[];
  totalLocations: number;
  teamMembers: {
    id: string;
    name: string;
    user: {
      firstName: string | null;
      lastName: string | null;
      displayName: string | null;
      email: string;
    } | null;
  }[];
  totalTeamMembers: number;
  assetModels: { id: string; name: string }[];
  totalAssetModels: number;
  customFields: ReportCustomFieldOption[];
  statuses: ReportStatusOption[];
}

/** Active filters for a report */
export interface ReportFilters {
  timeframe: ResolvedTimeframe;
  filters: ReportFilter[];
}

// -----------------------------------------------------------------------------
// Chart Types
// -----------------------------------------------------------------------------

/** A single data point for time-series charts */
export interface ChartDataPoint {
  /** ISO date string or formatted label */
  date: string;
  /** The primary metric value */
  value: number;
  /** Optional secondary metric value (for comparison) */
  compareValue?: number;
  /** Optional label for the data point */
  label?: string;
}

/** Series configuration for charts */
export interface ChartSeries {
  id: string;
  name: string;
  data: ChartDataPoint[];
  color?: string;
}

// -----------------------------------------------------------------------------
// Report Payload Types
// -----------------------------------------------------------------------------

/**
 * Standard loader response shape for all reports. Every report loader returns
 * this structure; specific reports extend `rows` with their own row type.
 */
export interface ReportPayload<TRow = Record<string, unknown>> {
  /** Report metadata */
  report: {
    id: string;
    title: string;
    description: string;
  };
  /** Applied filters (echoed back for URL state sync) */
  filters: ReportFilters;
  /** Pre-aggregated KPIs — never compute these client-side */
  kpis: ReportKpi[];
  /** Table rows */
  rows: TRow[];
  /** Optional chart data */
  chartSeries?: ChartSeries[];
  /** Query execution time in milliseconds (for debugging) */
  computedMs: number;
  /** Total row count before pagination (for "showing X of Y") */
  totalRows: number;
  /** Current page (1-indexed) */
  page: number;
  /** Rows per page */
  pageSize: number;

  // Compliance report specific fields (optional - only present for compliance reports)
  /** Compliance rate data with prior period comparison */
  complianceData?: ComplianceData;
  /** Weekly compliance trend data */
  complianceTrend?: ComplianceTrendPoint[];
  /** Custodian performance breakdown */
  custodianPerformance?: CustodianPerformanceData[];

  // Top Booked Assets report specific fields
  /** The #1 most booked asset (independent of pagination) */
  topBookedAsset?: TopBookedAssetRow | null;

  // Top Booked Kits report specific fields
  /** The #1 most booked kit (independent of pagination) */
  topBookedKit?: TopBookedKitRow | null;
}

// -----------------------------------------------------------------------------
// Compliance Visualization Types
// -----------------------------------------------------------------------------

/** Compliance rate data with period comparison */
export interface ComplianceData {
  /** Bookings completed on time */
  onTime: number;
  /** Bookings completed late */
  late: number;
  /** Compliance rate as percentage (0-100), null if no completed bookings */
  rate: number | null;
  /** Comparison to prior period */
  priorPeriod?: {
    rate: number;
    delta: number;
    periodLabel: string;
    /** Prior period start date (for custom ranges) */
    fromDate?: Date;
    /** Prior period end date (for custom ranges) */
    toDate?: Date;
  };
}

/** Weekly compliance trend point */
export interface ComplianceTrendPoint {
  /** Period label (e.g., "Mon 21", "Week 1", "Mar 3-9") */
  label: string;
  /** Start of the period */
  weekStart: Date;
  /** Compliance rate for this period (null if no completions) */
  rate: number | null;
  /** Bookings completed on time */
  onTime: number;
  /** Bookings completed late */
  late: number;
  /** Total completions this period */
  total: number;
}

/** At-risk booking data */
export interface AtRiskBookingData {
  id: string;
  name: string;
  custodian: string | null;
  scheduledEnd: Date;
  assetCount: number;
  hoursUntilDue: number;
}

/** Custodian performance data */
export interface CustodianPerformanceData {
  custodianId: string | null;
  custodianName: string;
  onTime: number;
  late: number;
  total: number;
  rate: number;
}

// -----------------------------------------------------------------------------
// R2: Booking Compliance Report Types
// -----------------------------------------------------------------------------

/** Row type for the Booking Compliance report */
export interface BookingComplianceRow {
  id: string;
  bookingId: string;
  bookingName: string;
  status: BookingStatus;
  custodian: string | null;
  assetCount: number;
  scheduledStart: Date;
  scheduledEnd: Date;
  actualCheckout: Date | null;
  actualCheckin: Date | null;
  isOnTime: boolean;
  isOverdue: boolean;
  /** How late the return was in milliseconds (negative = early, positive = late) */
  latenessMs: number | null;
}

/**
 * KPI IDs emitted by the Booking Compliance report.
 *
 * Compliance rate / on-time / late breakdowns are now exposed via the
 * `complianceData` payload (sourced from `computeComplianceRate`) so the
 * KPI list is intentionally minimal.
 */
export type BookingComplianceKpiId = "total_bookings" | "currently_overdue";

// -----------------------------------------------------------------------------
// R6: Overdue Items Report Types
// -----------------------------------------------------------------------------

/** Row type for the Overdue Items report */
export interface OverdueItemRow {
  id: string;
  bookingId: string;
  bookingName: string;
  custodian: string | null;
  custodianId: string | null;
  assetCount: number;
  /**
   * Slices fully settled: every unit sent out was returned, consumed, lost or
   * damaged, or the slice is stamped checked in.
   */
  checkedInCount: number;
  /** Slices not settled: a unit still out, or never sent out. */
  uncheckedCount: number;
  scheduledEnd: Date;
  daysOverdue: number;
  /** Total value of assets in this booking (if available) */
  valueAtRisk: number | null;
}

/** KPI IDs for the Overdue Items report */
export type OverdueItemsKpiId =
  | "total_overdue"
  | "total_assets_at_risk"
  | "total_value_at_risk"
  | "avg_days_overdue"
  | "longest_overdue";

// -----------------------------------------------------------------------------
// R4: Idle Assets Report Types
// -----------------------------------------------------------------------------

/** Row type for the Idle Assets report */
export interface IdleAssetRow {
  id: string;
  assetId: string;
  assetName: string;
  /** Asset thumbnail image URL */
  thumbnailImage: string | null;
  /** The asset's OWN full-size image. Required alongside `thumbnailImage`
   * because `resolveAssetImage` decides the ownership tier from `mainImage`
   * alone — without it an asset that has its own image is indistinguishable
   * from one that has none, and renders its model's cover instead. */
  mainImage: string | null;
  /** Cover image of the asset's model, rendered when the asset has no
   * image of its own. See `~/modules/asset/image-resolution`. */
  assetModel: ResolvableAssetModelImage;
  category: string | null;
  location: string | null;
  /** Date of last booking checkout, null if never booked */
  lastBookedAt: Date | null;
  /** Days since last activity */
  daysSinceLastUse: number;
  /** Current asset status */
  status: string;
  /** Per-unit valuation if set. The displayed "Value" column shows the
   * TOTAL (valuation × quantity) for QT assets; see {@link CurrencyCell}. */
  valuation: number | null;
  /** Asset kind — drives the quantity-aware value breakdown in cells. */
  type: AssetType;
  /** Total stock count; >1 only for QT assets. Nullable to match
   * Prisma's `Asset.quantity` shape; consumers treat `null` as 1
   * (see `getAssetTotalValue` in `~/utils/asset-value`). */
  quantity: number | null;
  /** Optional unit label (e.g. "boxes") used by the value breakdown. */
  unitOfMeasure: string | null;
}

/** KPI IDs for the Idle Assets report */
export type IdleAssetsKpiId =
  | "total_idle"
  | "idle_percentage"
  | "total_idle_value"
  | "avg_days_idle";

// -----------------------------------------------------------------------------
// R5: Custody Snapshot Report Types
// -----------------------------------------------------------------------------

/** Row type for the Custody Snapshot report */
export interface CustodySnapshotRow {
  id: string;
  assetId: string;
  assetName: string;
  /** Asset thumbnail image URL */
  thumbnailImage: string | null;
  /** The asset's OWN full-size image. Required alongside `thumbnailImage`
   * because `resolveAssetImage` decides the ownership tier from `mainImage`
   * alone — without it an asset that has its own image is indistinguishable
   * from one that has none, and renders its model's cover instead. */
  mainImage: string | null;
  /** Cover image of the asset's model, rendered when the asset has no
   * image of its own. See `~/modules/asset/image-resolution`. */
  assetModel: ResolvableAssetModelImage;
  category: string | null;
  location: string | null;
  custodianId: string;
  custodianName: string;
  /** When custody was assigned */
  assignedAt: Date;
  /** Days in custody */
  daysInCustody: number;
  /** Per-unit valuation if set. The displayed "Value" column shows the
   * TOTAL (valuation × quantity-in-custody) for QT; see {@link CurrencyCell}. */
  valuation: number | null;
  /** Asset kind — drives the quantity-aware value breakdown in cells. */
  type: AssetType;
  /** **Units held in this custody** (`Custody.quantity`), NOT workspace
   * stock. Drives the per-row Value cell multiplier — a custodian holding
   * 5 of a 100-unit QT pool reports value-for-5, not 100. Typed as
   * `number | null` for `CurrencyCell` compatibility; `Custody.quantity`
   * is non-null at the DB layer (Int @default(1)). */
  quantity: number | null;
  /** Optional unit label (e.g. "boxes") used by the value breakdown. */
  unitOfMeasure: string | null;
}

/** KPI IDs for the Custody Snapshot report */
export type CustodySnapshotKpiId =
  | "total_in_custody"
  | "total_custodians"
  | "total_custody_value"
  | "avg_days_in_custody";

// -----------------------------------------------------------------------------
// R3: Top Booked Assets Report Types
// -----------------------------------------------------------------------------

/** Row type for the Top Booked Assets report */
export interface TopBookedAssetRow {
  id: string;
  assetId: string;
  assetName: string;
  /** Asset thumbnail image URL */
  thumbnailImage: string | null;
  /** The asset's OWN full-size image. Required alongside `thumbnailImage`
   * because `resolveAssetImage` decides the ownership tier from `mainImage`
   * alone — without it an asset that has its own image is indistinguishable
   * from one that has none, and renders its model's cover instead. */
  mainImage: string | null;
  /** Cover image of the asset's model, rendered when the asset has no
   * image of its own. See `~/modules/asset/image-resolution`. */
  assetModel: ResolvableAssetModelImage;
  category: string | null;
  location: string | null;
  /** Number of times booked in the timeframe */
  bookingCount: number;
  /** Total days booked */
  totalDaysBooked: number;
  /** Time booked percentage (days booked / days in period) */
  timeBookedRate: number;
}

/** KPI IDs for the Top Booked Assets report */
export type TopBookedAssetsKpiId =
  | "total_bookings"
  | "unique_assets_booked"
  | "avg_bookings_per_asset"
  | "most_booked_asset";

/**
 * Row type for the Top Booked Kits report.
 *
 * Kits have no direct relation to bookings — a kit is "booked" when its
 * member assets (which carry its `kitId`) are added to a booking, and kits
 * move atomically (you cannot book a single item out of a kit). So
 * `bookingCount` is the number of distinct bookings the kit appeared in
 * within the timeframe, deduped per booking. Mirrors {@link TopBookedAssetRow}.
 */
export interface TopBookedKitRow {
  id: string;
  kitId: string;
  kitName: string;
  /** Kit image URL (server-refreshed if the signed URL had expired) */
  image: string | null;
  /** Kit image signed-URL expiration, passed through for client-side fallback */
  imageExpiration: Date | string | null;
  category: string | null;
  location: string | null;
  /** Number of distinct bookings the kit appeared in during the timeframe */
  bookingCount: number;
  /** Total days booked (summed booking durations, counted once per booking) */
  totalDaysBooked: number;
  /** Time booked percentage (days booked / days in period) */
  timeBookedRate: number;
}

/** KPI IDs for the Top Booked Kits report */
export type TopBookedKitsKpiId =
  | "total_kit_bookings"
  | "unique_kits_booked"
  | "avg_bookings_per_kit"
  | "most_booked_kit";

// -----------------------------------------------------------------------------
// R10: Asset Distribution Report Types
// -----------------------------------------------------------------------------

/** Row type for the Asset Distribution report (by category) */
export interface AssetDistributionRow {
  id: string;
  /** Group name (category, location, or status) */
  groupName: string;
  /** Number of assets in this group */
  assetCount: number;
  /** Percentage of total assets */
  percentage: number;
  /** Total value of assets in this group */
  totalValue: number | null;
  /**
   * The title of the group's link to the asset index, when the list it opens
   * is not exactly the group (the "Out of service" status bucket).
   */
  linkTitle?: string;
}

/** Distribution breakdown data */
export interface DistributionBreakdown {
  /** Breakdown by category */
  byCategory: AssetDistributionRow[];
  /** Breakdown by location */
  byLocation: AssetDistributionRow[];
  /** Breakdown by status */
  byStatus: AssetDistributionRow[];
  /** Breakdown by asset model; assets without a model form one bucket. */
  byAssetModel: AssetDistributionRow[];
}

/** KPI IDs for the Asset Distribution report */
export type AssetDistributionKpiId =
  | "total_assets"
  | "total_value"
  | "total_categories"
  | "total_locations";

// -----------------------------------------------------------------------------
// R1: Asset Inventory Report Types
// -----------------------------------------------------------------------------

/** Row type for the Asset Inventory report */
export interface AssetInventoryRow {
  id: string;
  assetId: string;
  assetName: string;
  /** Asset thumbnail image URL */
  thumbnailImage: string | null;
  /** The asset's OWN full-size image. Required alongside `thumbnailImage`
   * because `resolveAssetImage` decides the ownership tier from `mainImage`
   * alone — without it an asset that has its own image is indistinguishable
   * from one that has none, and renders its model's cover instead. */
  mainImage: string | null;
  /** Cover image of the asset's model, rendered when the asset has no
   * image of its own. See `~/modules/asset/image-resolution`. */
  assetModel: ResolvableAssetModelImage;
  category: string | null;
  location: string | null;
  /** The raw `AssetStatus`; render it through `assetDisplayState` with `outOfServiceAt`. */
  status: AssetStatus;
  /** When the asset was taken out of service, null while it is in service. */
  outOfServiceAt: Date | null;
  /** Why the asset is out of service, null while it is in service. */
  outOfServiceReason: string | null;
  /** Expected-back date as a bare `YYYY-MM-DD`, null when none was given. */
  outOfServiceUntil: string | null;
  custodian: string | null;
  /** Per-unit valuation if set. The displayed "Value" column shows the
   * TOTAL (valuation × quantity) for QT assets; see {@link CurrencyCell}. */
  valuation: number | null;
  /** Asset kind — drives the quantity-aware value breakdown in cells. */
  type: AssetType;
  /** Total stock count; >1 only for QT assets. Nullable to match
   * Prisma's `Asset.quantity` shape; consumers treat `null` as 1
   * (see `getAssetTotalValue` in `~/utils/asset-value`). */
  quantity: number | null;
  /** Optional unit label (e.g. "boxes") used by the value breakdown. */
  unitOfMeasure: string | null;
  /** Date asset was created */
  createdAt: Date;
  /** QR code ID if assigned */
  qrId: string | null;
}

/** KPI IDs for the Asset Inventory report */
export type AssetInventoryKpiId =
  | "total_assets"
  | "total_value"
  | "available_count"
  | "in_custody_count"
  | "out_of_service_count";

// -----------------------------------------------------------------------------
// R9: Monthly Booking Trends Report Types
// -----------------------------------------------------------------------------

/** Row type for the Monthly Booking Trends report (monthly aggregates) */
export interface MonthlyBookingTrendRow {
  id: string;
  /** Month label (e.g., "Jan 2024") */
  month: string;
  /** Start of the month */
  monthStart: Date;
  /** Number of bookings created */
  bookingsCreated: number;
  /** Number of bookings completed */
  bookingsCompleted: number;
  /** Number of unique assets booked */
  uniqueAssetsBooked: number;
  /** Month-over-month change percentage */
  momChange: number | null;
}

/** KPI IDs for the Monthly Booking Trends report */
export type MonthlyBookingTrendsKpiId =
  | "total_bookings"
  | "avg_monthly_bookings"
  | "peak_month"
  | "trend_direction";

// -----------------------------------------------------------------------------
// R8: Asset Utilization Report Types
// -----------------------------------------------------------------------------

/** Row type for the Asset Utilization report */
export interface AssetUtilizationRow {
  id: string;
  assetId: string;
  assetName: string;
  /** Asset thumbnail image URL */
  thumbnailImage: string | null;
  /** The asset's OWN full-size image. Required alongside `thumbnailImage`
   * because `resolveAssetImage` decides the ownership tier from `mainImage`
   * alone — without it an asset that has its own image is indistinguishable
   * from one that has none, and renders its model's cover instead. */
  mainImage: string | null;
  /** Cover image of the asset's model, rendered when the asset has no
   * image of its own. See `~/modules/asset/image-resolution`. */
  assetModel: ResolvableAssetModelImage;
  category: string | null;
  location: string | null;
  /** Total days in the period */
  totalDays: number;
  /** Booked time in the period, rounded up to whole days */
  daysInUse: number;
  /** Utilization percentage (0-100); weighted by booked unit-days over historical pool capacity for quantity-tracked assets */
  utilizationRate: number;
  /** Number of bookings in the period */
  bookingCount: number;
  /** Per-unit valuation if set. The displayed "Value" column shows the
   * TOTAL (valuation × quantity) for QT assets; see {@link CurrencyCell}. */
  valuation: number | null;
  /** Asset kind — drives the quantity-aware value breakdown in cells. */
  type: AssetType;
  /** Total stock count; >1 only for QT assets. Nullable to match
   * Prisma's `Asset.quantity` shape; consumers treat `null` as 1
   * (see `getAssetTotalValue` in `~/utils/asset-value`). */
  quantity: number | null;
  /** Optional unit label (e.g. "boxes") used by the value breakdown. */
  unitOfMeasure: string | null;
}

/** KPI IDs for the Asset Utilization report */
export type AssetUtilizationKpiId =
  | "avg_utilization"
  | "highly_utilized_count"
  | "underutilized_count"
  | "total_booking_days";

// -----------------------------------------------------------------------------
// R7: Asset Activity Summary Report Types
// -----------------------------------------------------------------------------

/** Activity type for asset activity report */
export type AssetActivityType =
  | "CREATED"
  | "UPDATED"
  | "CUSTODY_ASSIGNED"
  | "CUSTODY_RELEASED"
  | "BOOKING_CHECKED_OUT"
  | "BOOKING_CHECKED_IN"
  | "LOCATION_CHANGED"
  | "CATEGORY_CHANGED"
  | "ARCHIVED"
  | "REINSTATED"
  | "OUT_OF_SERVICE"
  | "BACK_IN_SERVICE";

/** Row type for the Asset Activity Summary report */
export interface AssetActivityRow {
  id: string;
  assetId: string;
  /** The asset's sequential id (e.g. "SAM-0042"), the one people read */
  samId: string | null;
  /** Id of the asset's QR code, as printed on its label */
  qrId: string | null;
  assetName: string;
  /** Asset thumbnail image URL */
  thumbnailImage: string | null;
  /** The asset's OWN full-size image. Required alongside `thumbnailImage`
   * because `resolveAssetImage` decides the ownership tier from `mainImage`
   * alone — without it an asset that has its own image is indistinguishable
   * from one that has none, and renders its model's cover instead. */
  mainImage: string | null;
  /** Cover image of the asset's model, rendered when the asset has no
   * image of its own. See `~/modules/asset/image-resolution`. */
  assetModel: ResolvableAssetModelImage;
  /** Type of activity */
  activityType: AssetActivityType;
  /** Human-readable description, with names instead of record ids */
  description: string;
  /** Readable value before the change; filled for export rows only */
  changedFrom: string | null;
  /** Readable value after the change; filled for export rows only */
  changedTo: string | null;
  /** When the activity occurred */
  occurredAt: Date;
  /** User who performed the action (if applicable) */
  performedBy: string | null;
  /** Additional context (e.g., booking name, custodian name) */
  context: string | null;
}

/** KPI IDs for the Asset Activity Summary report */
export type AssetActivityKpiId =
  | "total_activities"
  | "custody_changes"
  | "booking_activities"
  | "most_active_asset";

// -----------------------------------------------------------------------------
// Audit Completion Report Types
// -----------------------------------------------------------------------------

/**
 * Row type for the Audit Completion report: one audit session.
 *
 * `status` is the raw enum for badge rendering; whether the session is
 * *finished* is answered by `completedAt`, never by the status column,
 * because archiving rewrites `status` while leaving the timestamps intact.
 */
export interface AuditCompletionRow {
  /** The audit session id. Row clicks navigate to `/audits/{id}`. */
  id: string;
  /** Session name as entered by the creator. */
  name: string;
  /** Raw status enum, rendered as a badge. Not a completion signal: see
   * the interface doc, archiving rewrites this column. */
  status: AuditStatus;
  /** Assets the session expected to find. */
  expectedAssetCount: number;
  /** Expected assets actually scanned. */
  foundAssetCount: number;
  /** Expected assets never scanned. Null until the session completes: the
   * counter counts down while scanning, so before completion it means "not
   * yet scanned", not "lost". */
  missingAssetCount: number | null;
  /** Scanned assets that were not expected. */
  unexpectedAssetCount: number;
  /** Whether the session was cancelled (`cancelledAt` set). Stays true after
   * archiving, which rewrites `status`. */
  isCancelled: boolean;
  /** found/expected as a whole percentage (0-100). Null until the session
   * completes, and when it expected 0 assets (nothing to be accurate
   * against). Null renders as an empty cell, never 0%. */
  accuracy: number | null;
  /** Display name of the user who created the session. */
  createdByName: string;
  /** When scanning began; null while the session is still pending. */
  startedAt: Date | null;
  /** Deadline for the session; null when none was set. */
  dueDate: Date | null;
  /** When the session finished; null while unfinished. The authoritative
   * completion signal for this report. */
  completedAt: Date | null;
}

/** KPI IDs for the Audit Completion report */
export type AuditCompletionKpiId =
  | "total_audits"
  | "completed_audits"
  | "completion_rate"
  | "overdue_audits"
  | "assets_missing";

// -----------------------------------------------------------------------------
// PDF Export Types
// -----------------------------------------------------------------------------

/** Base fields common to all report PDFs */
export interface ReportPdfMetaBase {
  reportId: string;
  reportTitle: string;
  reportDescription: string;
  organizationName: string;
  organizationImageId: string | null;
  organizationUpdatedAt: Date;
  generatedAt: string;
  totalCount: number;
  /**
   * ISO 4217 currency code of the workspace whose data the PDF is rendering.
   * Used by the PDF renderer to format monetary values via `formatCurrency`.
   */
  currency: Currency;
  /**
   * BCP 47 locale tag (e.g. `"en-GB"`, `"fr-FR"`) resolved from the request's
   * client hints. Drives currency + number formatting in the PDF.
   */
  locale: string;
}

/** Data structure for compliance report PDF generation */
export interface CompliancePdfMeta extends ReportPdfMetaBase {
  reportId: "booking-compliance";
  timeframeLabel: string;
  timeframeFrom: string;
  timeframeTo: string;
  complianceRate: number;
  onTimeCount: number;
  lateCount: number;
  overdueCount: number;
  priorPeriod?: {
    rate: number;
    delta: number;
    periodLabel: string;
  };
  custodianPerformance: Array<{
    /**
     * TeamMember id when available — used as the row key in PDF tables.
     * Falls back to `custodianName` only for legacy rows where the id is
     * missing; names are NOT unique in the schema and shouldn't be the
     * primary key.
     */
    custodianId: string | null;
    custodianName: string;
    rate: number;
    onTime: number;
    late: number;
    total: number;
  }>;
  rows: Array<{
    bookingId: string;
    bookingName: string;
    status: string;
    custodian: string | null;
    assetCount: number;
    scheduledStart: string;
    scheduledEnd: string;
    isOnTime: boolean;
    returnStatus: string;
  }>;
}

/** Data structure for asset inventory report PDF */
export interface AssetInventoryPdfMeta extends ReportPdfMetaBase {
  reportId: "asset-inventory";
  totalValuation: number;
  /** Assets per status under the display rule; the four sum to the rows. */
  statusBreakdown: {
    available: number;
    inCustody: number;
    checkedOut: number;
    /** Out-of-service assets nobody holds (taken out of `available`). */
    outOfService: number;
  };
  rows: Array<{
    assetId: string;
    assetName: string;
    status: AssetStatus;
    /** ISO time the asset went out of service, null while in service. */
    outOfServiceAt: string | null;
    category: string | null;
    location: string | null;
    custodian: string | null;
    valuation: number | null;
    /** Workspace stock; null means one unit. The PDF value column and the
     * total multiply by it, matching the on-screen quantity-aware math. */
    quantity: number | null;
    qrId: string | null;
  }>;
}

/** Data structure for custody snapshot report PDF */
export interface CustodySnapshotPdfMeta extends ReportPdfMetaBase {
  reportId: "custody-snapshot";
  totalAssetsInCustody: number;
  totalCustodians: number;
  totalValuation: number;
  rows: Array<{
    assetId: string;
    assetName: string;
    category: string | null;
    location: string | null;
    custodianName: string;
    assignedAt: string;
    daysInCustody: number;
    valuation: number | null;
    /** Units held in this custody row (`Custody.quantity`); null means one.
     * The PDF value column and the total multiply by it. */
    quantity: number | null;
  }>;
}

/** Union type for all report PDF metadata */
export type ReportPdfMeta =
  | CompliancePdfMeta
  | AssetInventoryPdfMeta
  | CustodySnapshotPdfMeta;

// -----------------------------------------------------------------------------
// Report Definition Types
// -----------------------------------------------------------------------------

/** Supported filter types for a report */
export type ReportFilterConfig = {
  type: FilterType;
  label: string;
  multi?: boolean;
};

/**
 * Report definition in the registry. Describes a report's metadata and
 * capabilities without containing any runtime logic.
 */
export interface ReportDefinition {
  /** Unique report identifier (URL-safe slug) */
  id: string;
  /** Human-readable title */
  title: string;
  /** Short description shown in the reports index */
  description: string;
  /** Category for grouping in the index */
  category: "bookings" | "assets" | "custody" | "audits" | "overview";
  /** Icon name from Lucide */
  icon: string;
  /** Whether the report is available (false = "Coming soon") */
  enabled: boolean;
  /** Supported filters */
  filters: ReportFilterConfig[];
  /** Whether the report includes charts */
  hasChart: boolean;
  /** Whether CSV export is available */
  exportable: boolean;
  /** Required permission action (defaults to "read") */
  requiredAction?: "read" | "export";
}
