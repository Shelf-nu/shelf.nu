/**
 * Reports Helpers — Server-Side Data Fetching
 *
 * Report-specific data fetching functions. Each report has a dedicated helper
 * that returns a `ReportPayload` with pre-aggregated KPIs, table rows, and
 * optional chart series.
 *
 * These helpers call into the activity-event reports module for event-driven
 * data and query operational tables directly for current-state snapshots.
 *
 * @see {@link file://./types.ts}
 * @see {@link file://../activity-event/reports.server.ts}
 */

import type { ActivityAction, BookingStatus, Currency } from "@prisma/client";
import { AssetStatus, AssetType, Prisma } from "@prisma/client";
import {
  ASSET_DISPLAY_STATE_LABELS,
  toOutOfServiceDateString,
} from "@shelf/labels";
import { DateTime } from "luxon";

import { db } from "~/database/db.server";
import {
  MEASURABLE_BOOKING_STATUSES,
  getLatenessMs,
  isOnTime,
  resolveCheckInAt,
  resolvePlannedEnd,
  resolvePlannedStart,
} from "~/modules/booking/lateness";
import { COUNTS_ON_BOOKING } from "~/modules/consumption-log/constants";
import {
  MOVE_CATEGORY,
  OPENING_BALANCE_CATEGORY,
} from "~/modules/consumption-log/stock-ledger";
import { getAssetTotalValue } from "~/utils/asset-value";
import { formatCurrency } from "~/utils/currency";
import { ShelfError } from "~/utils/error";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";

import {
  describeChange,
  loadReferenceNames,
  type ActivityDescription,
  type DescribableEvent,
  type ReferenceNames,
} from "./asset-activity-description.server";
import { mergeAssetWhere, type ReportAssetFilter } from "./asset-filter";
import { resolveCheckInTimes } from "./check-in-time.server";
import { WITHOUT_LOCATION_ID } from "./filter-params";

import {
  summariseOverdueBooking,
  type OverdueDispositionLog,
} from "./overdue-value-at-risk";
import type {
  AssetActivityRow,
  AssetActivityType,
  AssetDistributionRow,
  AssetInventoryRow,
  AssetUtilizationRow,
  BookingComplianceRow,
  ChartDataPoint,
  ChartSeries,
  ComplianceData,
  ComplianceTrendPoint,
  CustodianPerformanceData,
  CustodySnapshotRow,
  DistributionBreakdown,
  IdleAssetRow,
  MonthlyBookingTrendRow,
  OverdueItemRow,
  ReportKpi,
  ReportPayload,
  ResolvedTimeframe,
  TopBookedAssetRow,
  TopBookedKitRow,
} from "./types";
import { bookingStatusTransitionCounts } from "../activity-event/reports.server";
import { CURRENT_BOOKING_SLICE_FILTER } from "../asset/fields";
import type { ResolvableAssetModelImage } from "../asset/image-resolution";
import { ASSET_MODEL_IMAGE_SELECT } from "../asset/image-select";
import { refreshExpiredAssetImages } from "../asset/service.server";
import {
  OUT_OF_SERVICE_DRILL_DOWN_TITLE,
  OUT_OF_SERVICE_STATUS_FILTER,
  partitionAssetStatusCounts,
  type AssetStatusFilterValue,
} from "../asset/status-filter";
import { getPrimaryLocation } from "../asset/utils";
import { ASSET_CODE_RESOLUTION_SELECT } from "../barcode/display";
import { BOOKING_DISPOSITION_CATEGORIES } from "../booking/checkout-attribution";
import { refreshExpiredKitImages } from "../kit/service.server";
import { getUnitsAtLocation } from "../location/utils";
import { USER_NAME_SELECT } from "../user/fields";

// Re-export timeframe utilities for server use
export { resolveTimeframe } from "./timeframe";

// -----------------------------------------------------------------------------
// Name Formatting
// -----------------------------------------------------------------------------

/**
 * Strip role suffixes from display names.
 * Removes "(Owner)" which is a role indicator added for display, not part of the actual name.
 */
function stripNameSuffix(name: string | null | undefined): string {
  if (!name) return "Unknown";
  return name.replace(/\s*\(Owner\)$/i, "").trim() || "Unknown";
}

// -----------------------------------------------------------------------------
// Money KPI Formatting
// -----------------------------------------------------------------------------

/**
 * Format a money KPI value string in the workspace's currency.
 *
 * KPI value strings are assembled server-side, where no viewer locale is
 * available, so they use the same fixed en-US locale as the CSV export
 * builders (see `~/utils/csv.server.ts`). The workspace currency drives the
 * symbol and decimal digits — on-screen table cells and the PDF renderer
 * format from the same organization setting, so the currency always agrees
 * even though those surfaces apply the viewer's locale.
 */
export function formatKpiCurrency(
  value: number,
  currency: Currency,
  locale = "en-US"
): string {
  return formatCurrency({ value, currency, locale });
}

// -----------------------------------------------------------------------------
// Booking-Status Predicates
// -----------------------------------------------------------------------------

/**
 * Prisma predicate for "this booking was completed and returned".
 *
 * Archiving REWRITES `status` (COMPLETE → ARCHIVED), so matching COMPLETE
 * alone silently drops every completed booking that has aged into the
 * archive. `archivedWithoutCheckin` separates the two archive origins:
 * `false` = archived after a real check-in (a completed use); `true` =
 * archived straight from RESERVED without ever being checked out (never a
 * use).
 */
const RETURNED_BOOKING_WHERE = {
  OR: [
    { status: "COMPLETE" },
    { status: "ARCHIVED", archivedWithoutCheckin: false },
  ],
} satisfies Prisma.BookingWhereInput;

/**
 * Prisma predicate for "this booking really happened", shared by the usage
 * reports (Top Booked Assets and Kits, Monthly Booking Trends, Asset
 * Utilization).
 *
 * A DRAFT is a plan and a CANCELLED booking never happened. A booking archived
 * before any check-out (`archivedWithoutCheckin`: a discarded draft, or a
 * reservation whose end passed unused) never went out either, although its
 * status reads ARCHIVED, so it is left out too.
 */
const REAL_BOOKING_WHERE = {
  status: { notIn: ["DRAFT", "CANCELLED"] },
  archivedWithoutCheckin: false,
} satisfies Prisma.BookingWhereInput;

/**
 * Row-level counterpart of {@link RETURNED_BOOKING_WHERE}: whether an
 * already-fetched booking row represents a completed, returned booking.
 */
function isReturnedBooking(booking: {
  status: BookingStatus;
  archivedWithoutCheckin: boolean;
}): boolean {
  return (
    booking.status === "COMPLETE" ||
    (booking.status === "ARCHIVED" && !booking.archivedWithoutCheckin)
  );
}

// -----------------------------------------------------------------------------
// R2: Booking Compliance Report
// -----------------------------------------------------------------------------

/** Valid sort columns for booking compliance report */
export type BookingComplianceSortColumn =
  | "bookingName"
  | "status"
  | "custodian"
  | "assetCount"
  | "scheduledStart"
  | "scheduledEnd"
  | "returnStatus"; // Computed column - sorts by latenessMs

interface BookingComplianceArgs {
  organizationId: string;
  timeframe: ResolvedTimeframe;
  statusFilter?: BookingStatus[];
  /**
   * Custodian by `TeamMember` id, which is what the filter bar's custodian
   * picker yields. Matches bookings whose custodian is that team member, or
   * the user account behind it.
   */
  custodianTeamMemberId?: string;
  /** Shared asset predicate: keeps bookings holding at least one matching asset. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
  /** Column to sort by */
  sortBy?: BookingComplianceSortColumn;
  /** Sort direction */
  sortOrder?: "asc" | "desc";
  /**
   * IANA timezone of the acting user (from their resolved format prefs).
   *
   * The compliance-trend chart's day/week axis buckets are anchored to
   * `timeframe.from`, which is itself midnight in this same zone. The axis tick
   * labels must therefore read each bucket's day IN THIS ZONE — reading them in
   * UTC renders them off-by-one for east-of-UTC users (a Tokyo "Fri 17" bucket
   * labels as "Thu 16"). Defaults to `"UTC"` when the caller has no resolved
   * prefs, preserving the historical behavior.
   */
  timeZone?: string;
}

/**
 * Timeframe predicate on the PLANNED end of a booking.
 *
 * Extension and check-in both rewrite `to` — to the renegotiated deadline and
 * to the actual return moment respectively — while the planned end stays in
 * `originalTo`. Filtering on `to` alone therefore lets a booking due inside
 * the window escape its own period, and moves it between periods over its
 * lifetime. `originalTo` is null only on rows predating the column, where `to`
 * still is the planned end.
 *
 * This is the SQL form of `resolvePlannedEnd` — the two must stay equivalent,
 * so a row is filtered, displayed, and measured against one date.
 *
 * @param windowStart - Inclusive start of the timeframe.
 * @param windowEnd - Inclusive end of the timeframe.
 * @returns A `where` fragment matching bookings whose planned end is in range.
 */
function plannedEndInWindow(
  windowStart: Date,
  windowEnd: Date
): Prisma.BookingWhereInput {
  return {
    OR: [
      { originalTo: { gte: windowStart, lte: windowEnd } },
      { originalTo: null, to: { gte: windowStart, lte: windowEnd } },
    ],
  };
}

/**
 * Booking predicate for a custodian chosen as a `TeamMember`.
 *
 * A booking records its custodian either as a team member
 * (`custodianTeamMemberId`) or as a user (`custodianUserId`); the filter
 * bar's picker only knows team members, so a user custodian is matched
 * through the team member row that points at that user in this workspace.
 *
 * @param teamMemberId - The chosen `TeamMember` id
 * @param organizationId - The workspace, so a user's membership elsewhere
 *   cannot match
 */
function custodianTeamMemberWhere(
  teamMemberId: string,
  organizationId: string
): Prisma.BookingWhereInput {
  return {
    OR: [
      { custodianTeamMemberId: teamMemberId },
      {
        custodianUser: {
          teamMembers: { some: { id: teamMemberId, organizationId } },
        },
      },
    ],
  };
}

/**
 * Asset predicate for booking reports: the shared filter scoped to the
 * workspace. `null` when the filter does not narrow, so callers add the
 * `bookingAssets: some` join only when there is something to join on.
 */
function bookingAssetFilterWhere(
  organizationId: string,
  assetFilter: ReportAssetFilter | undefined
): Prisma.AssetWhereInput | null {
  if (!assetFilter || assetFilter.isEmpty) return null;
  return mergeAssetWhere({ organizationId }, assetFilter);
}

/**
 * Booking predicate for the filter bar's custodian and asset filters, without
 * any status or date condition. Booking Compliance spreads it into every
 * query it runs (rows, KPIs, rate, trend, custodian table) so each figure
 * describes the same bookings.
 *
 * @returns The narrowing fragment; `{}` when neither filter is set
 */
function bookingFilterWhere({
  organizationId,
  custodianTeamMemberId,
  assetFilter,
}: {
  organizationId: string;
  custodianTeamMemberId: string | undefined;
  assetFilter: ReportAssetFilter | undefined;
}): Prisma.BookingWhereInput {
  const where: Prisma.BookingWhereInput = {};
  if (custodianTeamMemberId) {
    where.AND = [
      custodianTeamMemberWhere(custodianTeamMemberId, organizationId),
    ];
  }
  const bookingAssetWhere = bookingAssetFilterWhere(
    organizationId,
    assetFilter
  );
  if (bookingAssetWhere) {
    where.bookingAssets = { some: { asset: bookingAssetWhere } };
  }
  return where;
}

/**
 * Generate the Booking Compliance report (R2).
 *
 * This report tracks booking lifecycle compliance:
 * - On-time checkouts and check-ins
 * - Late returns
 * - Currently overdue items
 *
 * Every axis of the report — which period a booking belongs to, the end date
 * shown in its row, and how late it was — reads the PLANNED end
 * (`resolvePlannedEnd`), so a booking's period membership and lateness do not
 * change when it is extended or checked in.
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function bookingComplianceReport(
  args: BookingComplianceArgs
): Promise<ReportPayload<BookingComplianceRow>> {
  const {
    organizationId,
    timeframe,
    statusFilter,
    custodianTeamMemberId,
    assetFilter,
    page = 1,
    pageSize = 50,
    sortBy = "scheduledEnd",
    sortOrder = "desc",
    // Pref timezone drives the trend axis day/week labels; UTC keeps parity
    // with the pre-prefs behavior when the caller doesn't resolve prefs.
    timeZone = "UTC",
  } = args;

  const startTime = performance.now();

  try {
    // Build the where clause for bookings
    // Compliance can only be measured on bookings that:
    // 1. Were planned to end within the selected timeframe
    // 2. Have a measurable outcome (COMPLETE, OVERDUE, or ARCHIVED). ARCHIVED
    //    bookings are returned bookings that have aged out of the active list,
    //    so they belong in the table just like COMPLETE rows.
    // Custodian and asset filters. Asset filters match bookings whose pivot
    // rows include at least one asset satisfying them.
    const filterWhere = bookingFilterWhere({
      organizationId,
      custodianTeamMemberId,
      assetFilter,
    });

    // The status filter narrows within the measurable statuses. Together
    // with `filterWhere` it is the narrowing every compliance figure shares.
    const narrowing: Prisma.BookingWhereInput = { ...filterWhere };
    if (statusFilter && statusFilter.length > 0) {
      const measurableStatuses = statusFilter.filter((s) =>
        (MEASURABLE_BOOKING_STATUSES as readonly BookingStatus[]).includes(s)
      );
      if (measurableStatuses.length > 0) {
        narrowing.status = { in: measurableStatuses };
      }
    }

    const where: Prisma.BookingWhereInput = {
      organizationId,
      // Planned end (originalTo ?? to) inside the timeframe.
      ...plannedEndInWindow(timeframe.from, timeframe.to),
      status: {
        in: MEASURABLE_BOOKING_STATUSES as unknown as BookingStatus[],
      },
      // Exclude bookings archived straight from RESERVED (never checked in):
      // they were never returned, so they must not count toward compliance.
      archivedWithoutCheckin: false,
      ...narrowing,
    };

    // The status-transition chart counts events, which carry a booking id but
    // no relation to filter through. Under a custodian or asset filter it is
    // scoped to the ids of the matching bookings; its own subject is status
    // changes, so the status filter does not apply to it.
    const chartBookingIds =
      Object.keys(filterWhere).length > 0
        ? (
            await db.booking.findMany({
              where: { organizationId, ...filterWhere },
              select: { id: true },
            })
          ).map((b) => b.id)
        : undefined;

    // Fetch all data in parallel
    const [
      kpis,
      rowsResult,
      chartData,
      complianceData,
      complianceTrend,
      custodianPerformance,
    ] = await Promise.all([
      computeBookingComplianceKpis(organizationId, timeframe, where),
      fetchBookingComplianceRows(where, page, pageSize, sortBy, sortOrder),
      bookingStatusTransitionCounts({
        organizationId,
        from: timeframe.from,
        to: timeframe.to,
        bookingIds: chartBookingIds,
      }),
      // Compliance rate calculation with prior period comparison
      computeComplianceRate(organizationId, timeframe, narrowing),
      // Weekly compliance trend
      computeComplianceTrend(organizationId, timeframe, timeZone, narrowing),
      // Custodian performance breakdown
      computeCustodianPerformance(organizationId, timeframe, narrowing),
    ]);

    // Transform chart data
    const chartSeries = [
      {
        id: "status-transitions",
        name: "Status Transitions",
        data: chartData.map(
          (d): ChartDataPoint => ({
            date: d.toStatus,
            value: d.count,
            label: formatStatusLabel(d.toStatus as BookingStatus),
          })
        ),
      },
    ];

    const computedMs = Math.round(performance.now() - startTime);

    return {
      report: {
        id: "booking-compliance",
        title: "Booking Compliance",
        description:
          "Track on-time return rates for bookings within the selected timeframe.",
      },
      filters: {
        timeframe,
        filters: [], // TODO: Populate from args
      },
      kpis,
      rows: rowsResult.rows,
      chartSeries,
      // Compliance visualizations data
      complianceData,
      complianceTrend,
      custodianPerformance,
      computedMs,
      totalRows: rowsResult.totalCount,
      page,
      pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Booking Compliance report",
      additionalData: { organizationId, timeframe: timeframe.preset },
    });
  }
}

/**
 * Build the KPI tiles for the Booking Compliance report.
 *
 * Historically this returned four KPIs, two of which (`compliance_rate` and
 * `completed_on_time`) were computed from a placeholder heuristic that did
 * not reflect actual check-in times. They are intentionally dropped here:
 * the compliance rate is now exposed via the dedicated `complianceData`
 * payload (`computeComplianceRate`), which uses the same lateness helper as
 * the table and the trend, so callers see one consistent number.
 *
 * Remaining KPIs:
 * - `total_bookings` — count of measurable bookings (COMPLETE + OVERDUE +
 *   ARCHIVED) whose planned end falls in the timeframe.
 * - `currently_overdue` — count of OVERDUE bookings with a planned end in the
 *   timeframe. Consumed by the PDF generator's hero overdue tile.
 */
async function computeBookingComplianceKpis(
  _organizationId: string,
  _timeframe: ResolvedTimeframe,
  baseWhere: Prisma.BookingWhereInput
): Promise<ReportKpi[]> {
  const [total, overdue] = await Promise.all([
    db.booking.count({ where: baseWhere }),
    db.booking.count({
      where: { ...baseWhere, status: "OVERDUE" },
    }),
  ]);

  return [
    {
      id: "total_bookings",
      label: "Total Bookings",
      value: total.toLocaleString(),
      rawValue: total,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "currently_overdue",
      label: "Overdue",
      value: overdue.toLocaleString(),
      rawValue: overdue,
      format: "number",
      delta: null,
      deltaType: overdue > 0 ? "negative" : "positive",
    },
  ];
}

/**
 * Fetch booking compliance rows with server-side sorting and pagination.
 *
 * For computed columns (returnStatus/latenessMs), we must fetch all rows,
 * compute values, sort in memory, then paginate. This ensures consistent
 * sorting across all pages.
 */
async function fetchBookingComplianceRows(
  where: Prisma.BookingWhereInput,
  page: number,
  pageSize: number,
  sortBy: BookingComplianceSortColumn = "scheduledEnd",
  sortOrder: "asc" | "desc" = "desc"
): Promise<{ rows: BookingComplianceRow[]; totalCount: number }> {
  // Fetch ALL matching bookings (no pagination at DB level)
  // This is necessary for computed column sorting (returnStatus/latenessMs)
  const bookings = await db.booking.findMany({
    where,
    select: {
      id: true,
      name: true,
      status: true,
      from: true,
      to: true,
      // `updatedAt` is a COMPLETE-only fallback when the canonical
      // `BOOKING_STATUS_CHANGED → COMPLETE` ActivityEvent is missing
      // (legacy bookings, partial check-ins that recorded a custom note,
      // or rare event-write failures). See `resolveCheckInAt`.
      updatedAt: true,
      // The planned period. `from`/`to` are rewritten by extension and by
      // check-out/check-in with the adjust-date intent; these two are not.
      originalFrom: true,
      originalTo: true,
      custodianUser: {
        select: USER_NAME_SELECT,
      },
      custodianTeamMember: {
        select: {
          name: true,
        },
      },
      // Phase 3a renamed the implicit `Asset <-> Booking` M2M to the
      // explicit `BookingAsset` pivot. `_count.assets` no longer exists;
      // count the pivot rows instead.
      _count: {
        select: {
          bookingAssets: true,
        },
      },
    },
  });

  // Resolve canonical check-in moments for every booking in one batched query.
  // The resolver returns a `Map<bookingId, Date>` keyed only by bookings that
  // actually emitted a `BOOKING_STATUS_CHANGED → COMPLETE` event. Missing
  // entries fall back via `resolveCheckInAt` (COMPLETE → `updatedAt`,
  // ARCHIVED/other → null and treated as on-time per `isOnTime`).
  const checkInTimes = await resolveCheckInTimes(bookings.map((b) => b.id));

  // Capture a single `now` reference so every OVERDUE row in the result set
  // is measured against the same instant. Without this, two rows fetched in
  // the same request could be measured against slightly different `now`s.
  const now = new Date();

  // Transform to row objects with computed fields
  const allRows: BookingComplianceRow[] = bookings.map((b) => {
    const checkInAt = resolveCheckInAt({
      status: b.status,
      updatedAt: b.updatedAt,
      fromEvent: checkInTimes.get(b.id) ?? null,
    });

    // Compliance asks whether the agreed plan was honoured, so every row is
    // measured against the planned end — the same date `plannedEndInWindow`
    // filtered on and the row displays as `scheduledEnd`.
    // - OVERDUE → `now − plannedEnd`
    // - COMPLETE/ARCHIVED with a recorded check-in → `checkInAt − plannedEnd`
    // - otherwise null (no measurable lateness)
    const latenessMs = getLatenessMs({
      status: b.status,
      scheduledEnd: resolvePlannedEnd(b),
      checkInAt,
      now,
    });

    return {
      id: b.id,
      bookingId: b.id,
      bookingName: b.name || `Booking ${b.id.slice(0, 8)}`,
      status: b.status,
      custodian: b.custodianUser
        ? stripNameSuffix(resolveUserDisplayName(b.custodianUser))
        : b.custodianTeamMember
        ? stripNameSuffix(b.custodianTeamMember.name)
        : null,
      assetCount: b._count.bookingAssets,
      // Both ends of the period the booking was PLANNED to run for — an early
      // check-out rewrites `from` and a check-in rewrites `to`, so the raw
      // columns would label a "scheduled" period with actual moments.
      scheduledStart: resolvePlannedStart(b)!,
      scheduledEnd: resolvePlannedEnd(b)!,
      actualCheckout: null,
      actualCheckin: checkInAt,
      isOnTime: isOnTime({ status: b.status, latenessMs }),
      isOverdue: b.status === "OVERDUE",
      latenessMs,
    };
  });

  // Sort all rows by the requested column
  const sortedRows = sortBookingComplianceRows(allRows, sortBy, sortOrder);

  // Apply pagination
  const paginatedRows = sortedRows.slice(
    (page - 1) * pageSize,
    page * pageSize
  );

  return {
    rows: paginatedRows,
    totalCount: allRows.length,
  };
}

/**
 * Sort booking compliance rows by the specified column.
 */
/**
 * Sort booking compliance rows by the specified column.
 * Null/empty values always sort last, regardless of sort direction.
 */
function sortBookingComplianceRows(
  rows: BookingComplianceRow[],
  sortBy: BookingComplianceSortColumn,
  sortOrder: "asc" | "desc"
): BookingComplianceRow[] {
  const multiplier = sortOrder === "asc" ? 1 : -1;

  return [...rows].sort((a, b) => {
    switch (sortBy) {
      case "bookingName":
        return a.bookingName.localeCompare(b.bookingName) * multiplier;

      case "status":
        return a.status.localeCompare(b.status) * multiplier;

      case "custodian":
        // Null custodians ALWAYS sort last (don't apply multiplier to null handling)
        if (!a.custodian && !b.custodian) return 0;
        if (!a.custodian) return 1; // a (null) always after b
        if (!b.custodian) return -1; // b (null) always after a
        return a.custodian.localeCompare(b.custodian) * multiplier;

      case "assetCount":
        return (a.assetCount - b.assetCount) * multiplier;

      case "scheduledStart":
        return (
          (new Date(a.scheduledStart).getTime() -
            new Date(b.scheduledStart).getTime()) *
          multiplier
        );

      case "scheduledEnd":
        return (
          (new Date(a.scheduledEnd).getTime() -
            new Date(b.scheduledEnd).getTime()) *
          multiplier
        );

      case "returnStatus":
        // Null latenessMs (pending) ALWAYS sort last (don't apply multiplier to null handling)
        if (a.latenessMs === null && b.latenessMs === null) return 0;
        if (a.latenessMs === null) return 1; // a (pending) always after b
        if (b.latenessMs === null) return -1; // b (pending) always after a
        return (a.latenessMs - b.latenessMs) * multiplier;

      default:
        return 0;
    }
  });
}

function formatStatusLabel(status: BookingStatus): string {
  const labels: Record<BookingStatus, string> = {
    DRAFT: "Draft",
    RESERVED: "Reserved",
    ONGOING: "Ongoing",
    OVERDUE: "Overdue",
    COMPLETE: "Complete",
    CANCELLED: "Cancelled",
    ARCHIVED: "Archived",
  };
  return labels[status] || status;
}

// -----------------------------------------------------------------------------
// Compliance Rate Calculation
// -----------------------------------------------------------------------------

/**
 * Calculate the compliance rate for the timeframe, plus the prior period's
 * rate for the trend comparison.
 *
 * A booking counts as on-time when `getLatenessMs` — measured against its
 * planned end — lands within `COMPLIANCE_GRACE_PERIOD_MS`. OVERDUE bookings
 * are never on-time. The same helpers back the table, the trend chart and the
 * custodian breakdown, so every number on the report agrees.
 *
 * @param organizationId - Workspace whose bookings are measured.
 * @param timeframe - Resolved reporting window (planned end must fall inside).
 * @param narrowing - The report's status, custodian and asset filters,
 *   applied to both periods so the comparison is like for like.
 * @returns On-time/late counts, the rate, and the prior-period comparison.
 */
async function computeComplianceRate(
  organizationId: string,
  timeframe: ResolvedTimeframe,
  narrowing: Prisma.BookingWhereInput = {}
): Promise<ComplianceData> {
  // Fetch all measurable bookings (COMPLETE, OVERDUE, ARCHIVED) scheduled to
  // end within the timeframe. We need OVERDUE so currently-late bookings count
  // against compliance, and ARCHIVED so finished-then-archived bookings are
  // not silently dropped from the rate.
  const measurableBookings = await db.booking.findMany({
    where: {
      organizationId,
      status: { in: MEASURABLE_BOOKING_STATUSES as unknown as BookingStatus[] },
      // Exclude never-returned archives (RESERVED→ARCHIVED) from compliance.
      archivedWithoutCheckin: false,
      // Planned end (originalTo ?? to) inside the timeframe.
      ...plannedEndInWindow(timeframe.from, timeframe.to),
      ...narrowing,
    },
    select: {
      id: true,
      from: true,
      to: true,
      status: true,
      // COMPLETE-only fallback when the canonical event is missing.
      updatedAt: true,
      originalTo: true,
    },
  });

  // Resolve canonical check-in times in a single batched query. Bookings
  // missing an event fall back via `resolveCheckInAt` (COMPLETE → `updatedAt`,
  // ARCHIVED/other → null and treated as on-time by `isOnTime`).
  const checkInTimes = await resolveCheckInTimes(
    measurableBookings.map((b) => b.id)
  );

  // Calculate on-time vs late for the current period
  const { onTime, late } = categorizeBookings(measurableBookings, checkInTimes);
  const total = onTime + late;
  // Return null rate when no completed bookings - UI should show "—" instead of misleading "100%"
  const rate = total > 0 ? Math.round((onTime / total) * 100) : null;

  // Calculate prior period for comparison
  const periodLength = timeframe.to.getTime() - timeframe.from.getTime();
  const priorFrom = new Date(timeframe.from.getTime() - periodLength);
  const priorTo = new Date(timeframe.from.getTime() - 1);

  const priorBookings = await db.booking.findMany({
    where: {
      organizationId,
      status: { in: MEASURABLE_BOOKING_STATUSES as unknown as BookingStatus[] },
      // Exclude never-returned archives (RESERVED→ARCHIVED) from compliance.
      archivedWithoutCheckin: false,
      // Planned end (originalTo ?? to), consistent with the main query.
      ...plannedEndInWindow(priorFrom, priorTo),
      ...narrowing,
    },
    select: {
      id: true,
      from: true,
      to: true,
      status: true,
      updatedAt: true,
      originalTo: true,
    },
  });

  const priorCheckInTimes = await resolveCheckInTimes(
    priorBookings.map((b) => b.id)
  );

  const priorResults = categorizeBookings(priorBookings, priorCheckInTimes);
  const priorTotal = priorResults.onTime + priorResults.late;
  const priorRate =
    priorTotal > 0
      ? Math.round((priorResults.onTime / priorTotal) * 100)
      : null;

  // Only show comparison if we have valid rates in both periods
  const priorPeriod =
    rate !== null && priorRate !== null
      ? {
          rate: priorRate,
          delta: rate - priorRate,
          periodLabel: getPriorPeriodLabel(timeframe.preset),
          // Include dates for custom ranges so UI can show them
          fromDate: priorFrom,
          toDate: priorTo,
        }
      : undefined;

  return { onTime, late, rate, priorPeriod };
}

/**
 * Categorize a batch of measurable bookings as on-time vs late using the
 * central lateness helper. Each booking's check-in moment is resolved via
 * `resolveCheckInAt` (canonical event preferred; `updatedAt` fallback for
 * COMPLETE; null for ARCHIVED with no event). Bookings with no signal at all
 * are treated as on-time per `isOnTime`.
 *
 * @param bookings - Measurable bookings (COMPLETE / OVERDUE / ARCHIVED) with
 *   their `id`, planned end (`originalTo`), live end (`to`), `updatedAt`, and
 *   current `status` selected.
 * @param checkInTimes - Map from `bookingId` to the canonical check-in moment
 *   produced by `resolveCheckInTimes`. Missing entries trigger the fallback.
 * @returns Counts of on-time and late bookings; the sum equals `bookings.length`.
 */
function categorizeBookings(
  bookings: {
    id: string;
    to: Date | null;
    originalTo: Date | null;
    status: BookingStatus;
    updatedAt: Date | null;
  }[],
  checkInTimes: Map<string, Date>
): { onTime: number; late: number } {
  let onTime = 0;
  let late = 0;
  const now = new Date();
  for (const booking of bookings) {
    const checkInAt = resolveCheckInAt({
      status: booking.status,
      updatedAt: booking.updatedAt,
      fromEvent: checkInTimes.get(booking.id) ?? null,
    });
    const latenessMs = getLatenessMs({
      status: booking.status,
      scheduledEnd: resolvePlannedEnd(booking),
      checkInAt,
      now,
    });
    if (isOnTime({ status: booking.status, latenessMs })) onTime++;
    else late++;
  }
  return { onTime, late };
}

/**
 * Get human-readable label for the prior period.
 */
function getPriorPeriodLabel(preset: string): string {
  switch (preset) {
    case "last_7d":
      return "prior week";
    case "last_30d":
      return "prior 30 days";
    case "last_90d":
      return "prior quarter";
    case "this_quarter":
      return "last quarter";
    case "last_quarter":
      return "Q before";
    case "this_year":
      return "last year";
    default:
      return "prior period";
  }
}

/**
 * Calculate weekly compliance trend within the timeframe.
 *
 * Breaks the timeframe into weeks and calculates compliance rate for each.
 * This enables the trend visualization showing improvement/decline over time.
 *
 * @param organizationId - Organization whose bookings are measured
 * @param timeframe - Resolved timeframe; its `from` is midnight in `timeZone`
 * @param timeZone - IANA timezone of the acting user. Each bucket start instant
 *   is derived from `timeframe.from` (pref-tz midnight), so the axis labels are
 *   resolved in this same zone to avoid an off-by-one day for east-of-UTC
 *   users. Defaults to `"UTC"`.
 * @param narrowing - The report's status, custodian and asset filters
 */
async function computeComplianceTrend(
  organizationId: string,
  timeframe: ResolvedTimeframe,
  timeZone: string = "UTC",
  narrowing: Prisma.BookingWhereInput = {}
): Promise<ComplianceTrendPoint[]> {
  const periodMs = timeframe.to.getTime() - timeframe.from.getTime();
  const msPerDay = 24 * 60 * 60 * 1000;
  const periodDays = periodMs / msPerDay;

  // Adaptive granularity: daily for short periods, weekly for longer. A ±1h DST
  // drift never flips this threshold, so an ms-based day count is fine HERE.
  const useDailyGranularity = periodDays <= 14;

  // Bucket boundaries are stepped by CALENDAR days/weeks in the acting user's
  // timezone (via Luxon), NOT fixed 24h/7d millisecond intervals. On a DST
  // transition a calendar day is 23h or 25h long; fixed-ms stepping would drift
  // every subsequent boundary off pref-tz midnight (to 23:00 / 01:00) and
  // misclassify due dates near a boundary. Calendar stepping keeps every bucket
  // anchored to pref-tz midnight regardless of DST.
  const fromZoned = DateTime.fromJSDate(timeframe.from).setZone(timeZone);
  const toZoned = DateTime.fromJSDate(timeframe.to).setZone(timeZone);
  /** Start of bucket `n` as a zoned DateTime, calendar-stepped from `from`. */
  const bucketStartAt = (n: number): DateTime =>
    useDailyGranularity
      ? fromZoned.plus({ days: n })
      : fromZoned.plus({ weeks: n });
  // Calendar-aware span → bucket count (DST-correct, unlike periodMs / bucketMs).
  const numBuckets = Math.max(
    1,
    Math.ceil(
      useDailyGranularity
        ? toZoned.diff(fromZoned, "days").days
        : toZoned.diff(fromZoned, "weeks").weeks
    )
  );

  // Fetch all measurable bookings (COMPLETE, OVERDUE, ARCHIVED) with planned end
  // in the timeframe. ARCHIVED is included so finished-then-archived bookings
  // still count toward the trend.
  const measurableBookings = await db.booking.findMany({
    where: {
      organizationId,
      status: { in: MEASURABLE_BOOKING_STATUSES as unknown as BookingStatus[] },
      // Exclude never-returned archives (RESERVED→ARCHIVED) from the trend.
      archivedWithoutCheckin: false,
      // Planned end (originalTo ?? to) inside the timeframe.
      ...plannedEndInWindow(timeframe.from, timeframe.to),
      ...narrowing,
    },
    select: {
      id: true,
      to: true,
      status: true,
      // COMPLETE-only fallback when the canonical event is missing.
      updatedAt: true,
      originalTo: true,
    },
  });

  // Resolve canonical check-in times once for the full set, before bucketing.
  // This avoids one query per bucket and keeps the trend calculation cheap.
  const checkInTimes = await resolveCheckInTimes(
    measurableBookings.map((b) => b.id)
  );

  // Reference "now" — captured once so all buckets agree on the OVERDUE clock.
  const now = new Date();

  // Build time buckets
  const trend: ComplianceTrendPoint[] = [];

  for (let i = 0; i < numBuckets; i++) {
    // Calendar-stepped boundaries (see bucketStartAt): bucket i spans
    // [from + i units, from + (i+1) units) in the pref tz, so DST-transition
    // days don't shift the boundary off midnight. End = the instant just before
    // the next bucket start, clamped to the timeframe end.
    const bucketStart = bucketStartAt(i).toJSDate();
    const bucketEnd = new Date(
      Math.min(bucketStartAt(i + 1).toMillis() - 1, timeframe.to.getTime())
    );

    // Filter bookings whose planned end falls in this bucket
    const bucketBookings = measurableBookings.filter((b) => {
      // Bucket by the planned end, matching the window filter and the table.
      const dueDate = resolvePlannedEnd(b)?.getTime() || 0;
      return dueDate >= bucketStart.getTime() && dueDate <= bucketEnd.getTime();
    });

    // Categorize using the central lateness helper for consistency with the
    // hero compliance rate. `resolveCheckInAt` applies the COMPLETE-only
    // `updatedAt` fallback when no canonical event is recorded.
    let onTime = 0;
    let late = 0;
    for (const b of bucketBookings) {
      const checkInAt = resolveCheckInAt({
        status: b.status,
        updatedAt: b.updatedAt,
        fromEvent: checkInTimes.get(b.id) ?? null,
      });
      const latenessMs = getLatenessMs({
        status: b.status,
        scheduledEnd: resolvePlannedEnd(b),
        checkInAt,
        now,
      });
      if (isOnTime({ status: b.status, latenessMs })) onTime++;
      else late++;
    }
    const total = onTime + late;

    // null rate for empty buckets (no data, not 0% compliance)
    const rate = total > 0 ? Math.round((onTime / total) * 100) : null;

    // Format label based on granularity. The bucket instants are anchored to
    // the pref-tz `timeframe.from`, so the labels are derived in `timeZone`.
    const label = useDailyGranularity
      ? formatDayLabel(bucketStart, timeZone)
      : numBuckets <= 4
      ? `Week ${i + 1}`
      : formatWeekLabel(bucketStart, bucketEnd, timeZone);

    trend.push({
      label,
      weekStart: bucketStart,
      rate,
      onTime,
      late,
      total,
    });
  }

  return trend;
}

/**
 * Format day as "Mon 21" style label.
 *
 * The bucket instant is midnight in the acting user's timezone, so both the
 * weekday name and the day number are resolved in that same `timeZone`. Reading
 * them in UTC would render the tick off-by-one for east-of-UTC users (a Tokyo
 * "Fri 17" bucket labeling as "Thu 16"). Only the ZONE used to pick the day
 * changes — the weekday NAME stays English by design.
 *
 * @param date - The bucket start instant
 * @param timeZone - IANA timezone the bucket day is read in
 * @returns the assembled day label (e.g. "Fri 17")
 */
function formatDayLabel(date: Date, timeZone: string): string {
  // why: weekday NAME kept English on purpose — chart-axis labels read
  // consistently regardless of the viewer's locale or date-format preference;
  // not user-facing prose. Only the zone used to resolve the day is prefs-tz.
  const dayName = date.toLocaleDateString("en-US", {
    weekday: "short",
    timeZone,
  });
  const dayNum = DateTime.fromJSDate(date).setZone(timeZone).day;
  return `${dayName} ${dayNum}`;
}

/**
 * Format week range as "Mar 3-9" style label.
 *
 * The bucket boundary instants are midnight in the acting user's timezone, so
 * month names and day numbers are resolved in that same `timeZone` to keep the
 * tick from rendering off-by-one for east-of-UTC users. The month NAMES stay
 * English by design.
 *
 * @param start - The bucket start instant
 * @param end - The bucket end instant
 * @param timeZone - IANA timezone the bucket days/months are read in
 * @returns the assembled week-range label (e.g. "Mar 3-9" or "Mar 28-Apr 3")
 */
function formatWeekLabel(start: Date, end: Date, timeZone: string): string {
  // why: month NAMES kept English on purpose — chart-axis labels read
  // consistently for consistent report visuals; not affected by the user's
  // display date-format preference. Only the zone used to resolve the day is
  // prefs-tz.
  const startMonth = start.toLocaleDateString("en-US", {
    month: "short",
    timeZone,
  });
  const startDay = DateTime.fromJSDate(start).setZone(timeZone).day;
  const endDay = DateTime.fromJSDate(end).setZone(timeZone).day;

  // If same month, show "Mar 3-9"
  // If different months, show "Mar 28-Apr 3"
  const endMonth = end.toLocaleDateString("en-US", {
    month: "short",
    timeZone,
  });
  if (startMonth === endMonth) {
    return `${startMonth} ${startDay}-${endDay}`;
  }
  return `${startMonth} ${startDay}-${endMonth} ${endDay}`;
}

// -----------------------------------------------------------------------------
// -----------------------------------------------------------------------------
// Custodian Performance
// -----------------------------------------------------------------------------

/**
 * Calculate compliance rate by custodian.
 *
 * Returns custodians sorted by worst performance first (lowest compliance rate).
 * This helps identify team members who may need support or process improvements.
 *
 * @param narrowing - The report's status, custodian and asset filters
 */
async function computeCustodianPerformance(
  organizationId: string,
  timeframe: ResolvedTimeframe,
  narrowing: Prisma.BookingWhereInput = {}
): Promise<CustodianPerformanceData[]> {
  // Fetch all measurable bookings (COMPLETE, OVERDUE, ARCHIVED) with custodian
  // info. Including OVERDUE/ARCHIVED ensures custodians with currently-late or
  // archived bookings are not silently excluded from the breakdown.
  const measurableBookings = await db.booking.findMany({
    where: {
      organizationId,
      status: { in: MEASURABLE_BOOKING_STATUSES as unknown as BookingStatus[] },
      // Exclude never-returned archives (RESERVED→ARCHIVED) from compliance.
      archivedWithoutCheckin: false,
      // Planned end (originalTo ?? to), consistent with the main compliance query.
      ...plannedEndInWindow(timeframe.from, timeframe.to),
      ...narrowing,
    },
    select: {
      id: true,
      to: true,
      status: true,
      // COMPLETE-only fallback when the canonical event is missing.
      updatedAt: true,
      originalTo: true,
      custodianUserId: true,
      custodianUser: {
        select: USER_NAME_SELECT,
      },
      custodianTeamMemberId: true,
      custodianTeamMember: {
        select: {
          name: true,
        },
      },
    },
  });

  // Resolve canonical check-in times in a single batched query.
  const checkInTimes = await resolveCheckInTimes(
    measurableBookings.map((b) => b.id)
  );

  // Reference "now" — captured once so all custodians agree on the OVERDUE clock.
  const now = new Date();

  // Group by custodian
  const custodianMap = new Map<
    string,
    {
      name: string;
      onTime: number;
      late: number;
    }
  >();

  for (const booking of measurableBookings) {
    const key =
      booking.custodianUserId || booking.custodianTeamMemberId || "__none__";
    const name = booking.custodianUser
      ? stripNameSuffix(resolveUserDisplayName(booking.custodianUser))
      : booking.custodianTeamMember
      ? stripNameSuffix(booking.custodianTeamMember.name)
      : "No Custodian";

    if (!custodianMap.has(key)) {
      custodianMap.set(key, { name, onTime: 0, late: 0 });
    }

    const entry = custodianMap.get(key)!;

    // Decide on-time vs late via the central lateness helper for parity with
    // the hero compliance rate and trend chart. `resolveCheckInAt` applies
    // the COMPLETE-only `updatedAt` fallback when no canonical event is
    // recorded.
    const checkInAt = resolveCheckInAt({
      status: booking.status,
      updatedAt: booking.updatedAt,
      fromEvent: checkInTimes.get(booking.id) ?? null,
    });
    const latenessMs = getLatenessMs({
      status: booking.status,
      scheduledEnd: resolvePlannedEnd(booking),
      checkInAt,
      now,
    });
    if (isOnTime({ status: booking.status, latenessMs })) {
      entry.onTime++;
    } else {
      entry.late++;
    }
  }

  // Convert to array and calculate rates
  const results: CustodianPerformanceData[] = [];

  for (const [key, data] of custodianMap) {
    const total = data.onTime + data.late;
    const rate = total > 0 ? Math.round((data.onTime / total) * 100) : 100;

    results.push({
      custodianId: key === "__none__" ? null : key,
      custodianName: data.name,
      onTime: data.onTime,
      late: data.late,
      total,
      rate,
    });
  }

  // Sort by worst performance first (lowest rate), then by most bookings
  results.sort((a, b) => {
    if (a.rate !== b.rate) return a.rate - b.rate;
    return b.total - a.total;
  });

  return results;
}

// -----------------------------------------------------------------------------
// R6: Overdue Items Report
// -----------------------------------------------------------------------------

interface OverdueItemsArgs {
  organizationId: string;
  /** Workspace currency the money KPI value strings are formatted in. */
  currency: Currency;
  /** Custodian by `TeamMember` id, as the filter bar's picker yields it. */
  custodianTeamMemberId?: string;
  /** Shared asset predicate: keeps bookings holding at least one matching asset. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Generate the Overdue Items report (R6).
 *
 * This is a live report showing all currently overdue bookings.
 * No timeframe filter - always shows current state.
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function overdueItemsReport(
  args: OverdueItemsArgs
): Promise<ReportPayload<OverdueItemRow>> {
  const {
    organizationId,
    currency,
    custodianTeamMemberId,
    assetFilter,
    page = 1,
    pageSize = 50,
  } = args;

  const startTime = performance.now();

  try {
    // Build where clause
    const where: Prisma.BookingWhereInput = {
      organizationId,
      status: "OVERDUE",
      ...bookingFilterWhere({
        organizationId,
        custodianTeamMemberId,
        assetFilter,
      }),
    };

    // Fetch data in parallel
    const [rows, totalCount, kpis] = await Promise.all([
      fetchOverdueRows(where, page, pageSize),
      db.booking.count({ where }),
      computeOverdueKpis(organizationId, where, currency),
    ]);

    const computedMs = Math.round(performance.now() - startTime);

    // Create a "now" timeframe for display purposes
    const now = new Date();
    const timeframe: ResolvedTimeframe = {
      preset: "today",
      from: now,
      to: now,
      label: "Current",
    };

    return {
      report: {
        id: "overdue-items",
        title: "Overdue Items",
        description:
          "Live view of all currently overdue bookings requiring immediate attention.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows,
      computedMs,
      totalRows: totalCount,
      page,
      pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Overdue Items report",
      additionalData: { organizationId },
    });
  }
}

/**
 * The RETURN / CONSUME / LOSS / DAMAGE units logged on each overdue booking
 * that books a quantity-tracked asset, summed per asset and slice tag: what
 * has come back, or been used up, and so is no longer at risk. An individual
 * asset's value reads its slice markers instead, so a booking with no pool is
 * not asked for.
 *
 * @param bookings - The bookings, already scoped to the workspace
 * @returns The logs, keyed by booking id
 */
async function loadOverdueDispositionLogs(
  bookings: { id: string; bookingAssets: { asset: { type: string } }[] }[]
): Promise<Map<string, OverdueDispositionLog[]>> {
  const logsByBooking = new Map<string, OverdueDispositionLog[]>();
  const bookingIds = bookings
    .filter((b) =>
      b.bookingAssets.some((ba) => ba.asset.type === "QUANTITY_TRACKED")
    )
    .map((b) => b.id);
  if (bookingIds.length === 0) return logsByBooking;

  const rows = await db.consumptionLog.groupBy({
    by: ["bookingId", "assetId", "bookingAssetId"],
    where: {
      ...COUNTS_ON_BOOKING,
      bookingId: { in: bookingIds },
      category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
    },
    _sum: { quantity: true },
  });
  for (const row of rows) {
    if (!row.bookingId) continue;
    const logs = logsByBooking.get(row.bookingId) ?? [];
    logs.push({
      assetId: row.assetId,
      bookingAssetId: row.bookingAssetId,
      quantity: row._sum.quantity ?? 0,
    });
    logsByBooking.set(row.bookingId, logs);
  }
  return logsByBooking;
}

async function fetchOverdueRows(
  where: Prisma.BookingWhereInput,
  page: number,
  pageSize: number
): Promise<OverdueItemRow[]> {
  const now = new Date();

  const bookings = await db.booking.findMany({
    where,
    // Most overdue first (earliest scheduled end); `id` tiebreaker keeps
    // skip/take paging deterministic for bookings sharing the same `to`.
    orderBy: [{ to: "asc" }, { id: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize,
    select: {
      id: true,
      name: true,
      to: true,
      custodianUserId: true,
      custodianUser: {
        select: USER_NAME_SELECT,
      },
      custodianTeamMember: {
        select: {
          name: true,
        },
      },
      // Walk the BookingAsset pivot for valuation and booked units, and
      // count pivot rows for asset count.
      bookingAssets: {
        select: {
          id: true,
          // Booked units: the cap on what a slice can have out (see
          // .claude/rules/quantity-semantics-per-surface.md).
          quantity: true,
          assetKitId: true,
          // Whether, and how many of, the slice's units went out and came
          // back: the record of what is still at risk.
          checkedOutAt: true,
          checkedInAt: true,
          checkedOutQuantity: true,
          // A converted slice's departures are its counter alone.
          sourceAllocation: true,
          asset: {
            select: { id: true, type: true, valuation: true },
          },
        },
      },
      // Checkout sessions: how many units each slice sent out by scanning.
      partialCheckouts: {
        select: {
          assetIds: true,
          quantities: true,
          bookingAssetIds: true,
          checkoutTimestamp: true,
        },
      },
      // Check-in sessions date the returns of individual slices, for the
      // still-out test the completion gate uses.
      partialCheckins: {
        select: { assetIds: true, checkinTimestamp: true },
      },
      _count: {
        select: {
          bookingAssets: true,
        },
      },
    },
  });

  const logsByBooking = await loadOverdueDispositionLogs(bookings);

  return bookings.map((b) => {
    // why: this is a live operational list — "what is late right now, and by
    // how much" — so it measures against the CURRENT deadline. An extension
    // moves that date and this report must follow it. Booking Compliance asks
    // whether the agreed plan was honoured and reads the planned end instead,
    // so the two reports can legitimately disagree for an extended booking.
    const scheduledEnd = b.to!;
    const msOverdue = now.getTime() - scheduledEnd.getTime();
    const daysOverdue = Math.max(
      0,
      Math.ceil(msOverdue / (1000 * 60 * 60 * 24))
    );

    // What is still out, read from each slice's units: the same figures the
    // hero KPIs sum. A pool slice with some units back stays outstanding.
    const { valueAtRisk, slicesOutstanding, slicesBack } =
      summariseOverdueBooking({
        bookingAssets: b.bookingAssets,
        checkoutSessions: b.partialCheckouts,
        checkinSessions: b.partialCheckins,
        dispositionLogs: logsByBooking.get(b.id) ?? [],
      });

    return {
      id: b.id,
      bookingId: b.id,
      bookingName: b.name || `Booking ${b.id.slice(0, 8)}`,
      custodian: b.custodianUser
        ? stripNameSuffix(resolveUserDisplayName(b.custodianUser))
        : b.custodianTeamMember
        ? stripNameSuffix(b.custodianTeamMember.name)
        : null,
      custodianId: b.custodianUserId,
      assetCount: b._count.bookingAssets,
      checkedInCount: slicesBack,
      uncheckedCount: slicesOutstanding,
      scheduledEnd,
      daysOverdue,
      valueAtRisk: valueAtRisk > 0 ? valueAtRisk : null,
    };
  });
}

async function computeOverdueKpis(
  organizationId: string,
  baseWhere: Prisma.BookingWhereInput,
  currency: Currency
): Promise<ReportKpi[]> {
  const now = new Date();

  // Fetch all overdue bookings with their slices and checkout sessions; their
  // disposition logs are read below. Together: what each slice still has out.
  // `organizationId` is spread into the where alongside `baseWhere` as a
  // defense-in-depth guard — if a caller forgets to scope the base where
  // we still won't leak across orgs.
  const overdueBookings = await db.booking.findMany({
    where: { ...baseWhere, organizationId },
    select: {
      id: true,
      to: true,
      bookingAssets: {
        select: {
          id: true,
          // `BookingAsset.quantity` = booked units, the cap on what a slice can
          // have out. Value-at-risk for an overdue booking is the value of
          // what is still out: `valuation × units still out`, NOT
          // `valuation × workspaceStock`.
          quantity: true,
          assetKitId: true,
          // Whether, and how many of, the slice's units went out and came
          // back: the record of what is still at risk.
          checkedOutAt: true,
          checkedInAt: true,
          checkedOutQuantity: true,
          // A converted slice's departures are its counter alone.
          sourceAllocation: true,
          asset: {
            select: { id: true, type: true, valuation: true },
          },
        },
      },
      // Checkout sessions: how many units each slice sent out by scanning.
      partialCheckouts: {
        select: {
          assetIds: true,
          quantities: true,
          bookingAssetIds: true,
          checkoutTimestamp: true,
        },
      },
      // Check-in sessions date the returns of individual slices, for the
      // still-out test the completion gate uses.
      partialCheckins: {
        select: { assetIds: true, checkinTimestamp: true },
      },
      _count: {
        select: {
          bookingAssets: true,
        },
      },
    },
  });

  const totalOverdue = overdueBookings.length;
  const logsByBooking = await loadOverdueDispositionLogs(overdueBookings);

  /**
   * Both figures read each slice's units still out: a slice is outstanding
   * while it has any unit out, and valued at `valuation x units still out`.
   * Using `asset.quantity` (workspace stock) would value a 5-of-100 booked +
   * overdue row at 100 units of risk. See select above.
   */
  let totalAssetsOutstanding = 0;
  let totalValueAtRisk = 0;
  for (const b of overdueBookings) {
    const { valueAtRisk, slicesOutstanding } = summariseOverdueBooking({
      bookingAssets: b.bookingAssets,
      checkoutSessions: b.partialCheckouts,
      checkinSessions: b.partialCheckins,
      dispositionLogs: logsByBooking.get(b.id) ?? [],
    });
    totalAssetsOutstanding += slicesOutstanding;
    totalValueAtRisk += valueAtRisk;
  }

  // Also track total for context in hero subtitle
  const totalAssetsInBookings = overdueBookings.reduce(
    (sum, b) => sum + b._count.bookingAssets,
    0
  );

  // Calculate days overdue
  const daysOverdueList = overdueBookings.map((b) => {
    const scheduledEnd = b.to!;
    const msOverdue = now.getTime() - scheduledEnd.getTime();
    return Math.max(0, Math.ceil(msOverdue / (1000 * 60 * 60 * 24)));
  });

  const avgDaysOverdue =
    daysOverdueList.length > 0
      ? Math.round(
          daysOverdueList.reduce((a, b) => a + b, 0) / daysOverdueList.length
        )
      : 0;

  const longestOverdue =
    daysOverdueList.length > 0 ? Math.max(...daysOverdueList) : 0;

  return [
    {
      id: "total_overdue",
      label: "Overdue Bookings",
      value: totalOverdue.toLocaleString(),
      rawValue: totalOverdue,
      format: "number",
      delta: null,
      deltaType: totalOverdue > 0 ? "negative" : "positive",
    },
    {
      id: "total_assets_at_risk",
      label: "Assets Outstanding",
      value: totalAssetsOutstanding.toLocaleString(),
      rawValue: totalAssetsOutstanding,
      format: "number",
      delta: null,
      deltaType: totalAssetsOutstanding > 0 ? "negative" : "positive",
      // Include total for context: "X outstanding across Y total"
      description: `${totalAssetsOutstanding} still out across ${totalAssetsInBookings} total`,
    },
    {
      id: "total_value_at_risk",
      label: "Value at Risk",
      value:
        totalValueAtRisk > 0
          ? formatKpiCurrency(totalValueAtRisk, currency)
          : "—",
      rawValue: totalValueAtRisk,
      format: "currency",
      delta: null,
      deltaType: totalValueAtRisk > 0 ? "negative" : "neutral",
    },
    {
      id: "avg_days_overdue",
      label: "Avg. Days Overdue",
      value: avgDaysOverdue > 0 ? `${avgDaysOverdue} days` : "—",
      rawValue: avgDaysOverdue,
      format: "number",
      delta: null,
      deltaType:
        avgDaysOverdue > 3
          ? "negative"
          : avgDaysOverdue > 0
          ? "neutral"
          : "positive",
    },
    {
      id: "longest_overdue",
      label: "Longest Overdue",
      value: longestOverdue > 0 ? `${longestOverdue} days` : "—",
      rawValue: longestOverdue,
      format: "number",
      delta: null,
      deltaType:
        longestOverdue > 7
          ? "negative"
          : longestOverdue > 0
          ? "neutral"
          : "positive",
    },
  ];
}

// -----------------------------------------------------------------------------
// R4: Idle Assets Report
// -----------------------------------------------------------------------------

interface IdleAssetsArgs {
  organizationId: string;
  /** Workspace currency the money KPI value strings are formatted in. */
  currency: Currency;
  /** Number of days without activity to consider "idle" (default: 30) */
  idleThresholdDays?: number;
  /** Shared asset predicate from the report filter bar. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Current-inventory snapshot reports (Idle, Distribution, Inventory) count only
 * ACTIVE assets, so their numbers line up with the dashboard's active-inventory
 * view (issue #382). Archived assets are out of circulation, so a "what do I
 * have / how is it distributed / what's idle" snapshot must exclude them.
 *
 * Historical / timeframe reports (Activity, Utilization, Top Booked) deliberately
 * do NOT apply this: an asset's past usage inside a window is real even after the
 * asset is later archived, so those still include archived assets.
 */
const ACTIVE_INVENTORY_ASSET_FILTER: Prisma.AssetWhereInput = {
  archivedAt: null,
};

/**
 * Generate the Idle Assets report (R4).
 *
 * Identifies assets that haven't been booked or checked out recently.
 * Helps with inventory optimization and identifying underutilized assets.
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function idleAssetsReport(
  args: IdleAssetsArgs
): Promise<ReportPayload<IdleAssetRow>> {
  const {
    organizationId,
    currency,
    idleThresholdDays = 30,
    assetFilter,
    page = 1,
    pageSize = 50,
  } = args;

  const startTime = performance.now();

  try {
    // Calculate the cutoff date
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - idleThresholdDays);

    // Build asset where clause (active inventory only, issue #382)
    const assetWhere = mergeAssetWhere(
      { organizationId, ...ACTIVE_INVENTORY_ASSET_FILTER },
      assetFilter
    );

    // Fetch data — `fetchIdleAssetRows` re-signs any expired thumbnail URLs
    // inline (see its body) so we don't need a separate refresh round-trip.
    // The KPI read already loads every idle asset, so its total doubles as
    // the pager's row count.
    const [rows, { kpis, totalIdle }] = await Promise.all([
      fetchIdleAssetRows(
        organizationId,
        assetWhere,
        cutoffDate,
        page,
        pageSize
      ),
      computeIdleAssetsKpis(organizationId, assetWhere, cutoffDate, currency),
    ]);

    const computedMs = Math.round(performance.now() - startTime);

    // Create timeframe for display
    const now = new Date();
    const timeframe: ResolvedTimeframe = {
      preset: "last_30d",
      from: cutoffDate,
      to: now,
      label: `Idle for ${idleThresholdDays}+ days`,
    };

    return {
      report: {
        id: "idle-assets",
        title: "Idle Assets",
        description:
          "Find assets that haven't been booked or checked out recently.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows,
      computedMs,
      totalRows: totalIdle,
      page,
      pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Idle Assets report",
      additionalData: { organizationId, idleThresholdDays },
    });
  }
}

/**
 * A use of an asset: its slice on a returned booking, and only when that
 * slice actually went out. Being listed on a booking is not a use; an asset
 * left behind at check-out never moved. Whether a slice went out is answered
 * by its `checkedOutAt` marker, never by the booking's status.
 *
 * @see {@link file://./../../../../../.claude/rules/booking-checkout-is-recorded-per-slice.md}
 */
const RETURNED_USE_SLICE_WHERE = {
  checkedOutAt: { not: null },
  booking: RETURNED_BOOKING_WHERE,
} satisfies Prisma.BookingAssetWhereInput;

/**
 * The assets the Idle Assets report lists: the caller's asset predicate, not
 * out on a booking right now, and with no use (see `RETURNED_USE_SLICE_WHERE`)
 * on a booking that ended on or after the cutoff. Never-used assets qualify.
 *
 * "Out right now" is the asset's own slice: checked out and not yet checked
 * in on an ONGOING or OVERDUE booking. An asset already checked back in, or
 * never checked out, on a running booking is on the shelf.
 *
 * The rows and the KPIs both query with this one predicate, in the database,
 * so `skip`/`take` page through idle assets only and every page holds as many
 * rows as the pager says.
 *
 * @param organizationId - Workspace scope, enforced here as well as in `assetWhere`
 * @param assetWhere - Active inventory plus the filter bar's predicate
 * @param cutoffDate - A use on a booking ending on or after this is recent
 */
function idleAssetWhere(
  organizationId: string,
  assetWhere: Prisma.AssetWhereInput,
  cutoffDate: Date
): Prisma.AssetWhereInput {
  return {
    AND: [
      assetWhere,
      { organizationId },
      {
        NOT: {
          bookingAssets: { some: CURRENT_BOOKING_SLICE_FILTER.where },
        },
      },
      {
        NOT: {
          bookingAssets: {
            some: {
              AND: [
                RETURNED_USE_SLICE_WHERE,
                { booking: { to: { gte: cutoffDate } } },
              ],
            },
          },
        },
      },
    ],
  };
}

/**
 * Fetch one page of idle asset rows with their last booking date.
 */
async function fetchIdleAssetRows(
  organizationId: string,
  assetWhere: Prisma.AssetWhereInput,
  cutoffDate: Date,
  page: number,
  pageSize: number
): Promise<IdleAssetRow[]> {
  const now = new Date();

  // One page of idle assets (see `idleAssetWhere`), each with its most
  // recent returned booking for the Last Used column. `mainImage`,
  // `mainImageExpiration` and `organizationId` are selected so the assets
  // can go through `refreshExpiredAssetImages` without an extra round-trip.
  const assets = await db.asset.findMany({
    where: idleAssetWhere(organizationId, assetWhere, cutoffDate),
    // Least recently updated first; `id` tiebreaker keeps skip/take paging
    // deterministic for assets sharing an `updatedAt` (bulk operations).
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize,
    select: {
      id: true,
      organizationId: true,
      title: true,
      mainImage: true,
      mainImageExpiration: true,
      thumbnailImage: true,
      // Model cover image for assets with no image of their own
      ...ASSET_MODEL_IMAGE_SELECT,
      status: true,
      valuation: true,
      type: true,
      quantity: true,
      unitOfMeasure: true,
      updatedAt: true,
      category: {
        select: {
          name: true,
        },
      },
      assetLocations: {
        select: {
          location: {
            select: {
              name: true,
            },
          },
        },
      },
      // The most recent use (see `RETURNED_USE_SLICE_WHERE`), by its
      // booking's end, for the Last Used column. Same test as the idle
      // predicate, so a listed asset never shows a use after the cutoff.
      bookingAssets: {
        where: RETURNED_USE_SLICE_WHERE,
        orderBy: { booking: { to: "desc" } },
        take: 1,
        select: {
          booking: { select: { to: true } },
        },
      },
    },
  });

  // Re-sign expired thumbnail signed URLs in place. No-op when URLs are
  // still fresh (the helper checks `mainImageExpiration > now` first).
  const refreshedAssets = await refreshExpiredAssetImages(assets);

  return refreshedAssets.map((asset) => {
    const lastBookedAt = asset.bookingAssets[0]?.booking.to || null;
    const daysSinceLastUse = lastBookedAt
      ? Math.ceil(
          (now.getTime() - lastBookedAt.getTime()) / (1000 * 60 * 60 * 24)
        )
      : Math.ceil(
          (now.getTime() - asset.updatedAt.getTime()) / (1000 * 60 * 60 * 24)
        );

    return {
      id: asset.id,
      assetId: asset.id,
      assetName: asset.title,
      thumbnailImage: asset.thumbnailImage,
      mainImage: asset.mainImage,
      assetModel: asset.assetModel ?? null,
      category: asset.category?.name || null,
      location: getPrimaryLocation(asset)?.name || null,
      lastBookedAt,
      daysSinceLastUse,
      status: asset.status,
      valuation: asset.valuation,
      type: asset.type,
      quantity: asset.quantity,
      unitOfMeasure: asset.unitOfMeasure,
    };
  });
}

/**
 * Compute the Idle Assets KPIs over every idle asset (see `idleAssetWhere`).
 *
 * @returns The KPI cards, and `totalIdle`, the number of idle assets, which
 *   the report also uses as its row count
 */
async function computeIdleAssetsKpis(
  organizationId: string,
  assetWhere: Prisma.AssetWhereInput,
  cutoffDate: Date,
  currency: Currency
): Promise<{ kpis: ReportKpi[]; totalIdle: number }> {
  const now = new Date();

  // Get total asset count for percentage.
  // Archived assets are excluded here too (issue #382): the idle numerator
  // rides on `assetWhere`, which excludes them, so an unfiltered denominator
  // would quietly shrink the "% of Inventory" figure.
  const totalAssets = await db.asset.count({
    where: {
      organizationId,
      ...ACTIVE_INVENTORY_ASSET_FILTER,
    },
  });

  // Every idle asset (see `idleAssetWhere`) with its most recent returned
  // booking, for the value and average-days KPIs.
  const trulyIdle = await db.asset.findMany({
    where: idleAssetWhere(organizationId, assetWhere, cutoffDate),
    select: {
      id: true,
      valuation: true,
      // `quantity` is selected so `totalIdleValue` below can compute
      // valuation × quantity (QT-aware totals).
      quantity: true,
      updatedAt: true,
      bookingAssets: {
        where: RETURNED_USE_SLICE_WHERE,
        orderBy: { booking: { to: "desc" } },
        take: 1,
        select: {
          booking: { select: { to: true } },
        },
      },
    },
  });

  const totalIdle = trulyIdle.length;
  const idlePercentage =
    totalAssets > 0 ? Math.round((totalIdle / totalAssets) * 100) : 0;

  // QT-aware: multiplies valuation × quantity so qty-tracked assets are not silently underreported.
  const totalIdleValue = trulyIdle.reduce(
    (sum, asset) => sum + getAssetTotalValue(asset),
    0
  );

  // Calculate average days idle
  const daysIdleList = trulyIdle.map((asset) => {
    const lastBookedAt = asset.bookingAssets[0]?.booking.to;
    if (!lastBookedAt) {
      return Math.ceil(
        (now.getTime() - asset.updatedAt.getTime()) / (1000 * 60 * 60 * 24)
      );
    }
    return Math.ceil(
      (now.getTime() - lastBookedAt.getTime()) / (1000 * 60 * 60 * 24)
    );
  });

  const avgDaysIdle =
    daysIdleList.length > 0
      ? Math.round(
          daysIdleList.reduce((a, b) => a + b, 0) / daysIdleList.length
        )
      : 0;

  const kpis: ReportKpi[] = [
    {
      id: "total_idle",
      label: "Idle Assets",
      value: totalIdle.toLocaleString(),
      rawValue: totalIdle,
      format: "number",
      delta: null,
      deltaType:
        totalIdle > 10 ? "negative" : totalIdle > 0 ? "neutral" : "positive",
    },
    {
      id: "idle_percentage",
      label: "% of Inventory",
      value: `${idlePercentage}%`,
      rawValue: idlePercentage,
      format: "percent",
      delta: null,
      deltaType:
        idlePercentage > 20
          ? "negative"
          : idlePercentage > 10
          ? "neutral"
          : "positive",
    },
    {
      id: "total_idle_value",
      label: "Idle Value",
      value:
        totalIdleValue > 0 ? formatKpiCurrency(totalIdleValue, currency) : "—",
      rawValue: totalIdleValue,
      format: "currency",
      delta: null,
      deltaType:
        totalIdleValue > 10000
          ? "negative"
          : totalIdleValue > 0
          ? "neutral"
          : "positive",
    },
    {
      id: "avg_days_idle",
      label: "Avg. Days Idle",
      value: avgDaysIdle > 0 ? `${avgDaysIdle} days` : "—",
      rawValue: avgDaysIdle,
      format: "number",
      delta: null,
      deltaType:
        avgDaysIdle > 60
          ? "negative"
          : avgDaysIdle > 30
          ? "neutral"
          : "positive",
    },
  ];

  return { kpis, totalIdle };
}

// -----------------------------------------------------------------------------
// R5: Custody Snapshot Report
// -----------------------------------------------------------------------------

interface CustodySnapshotArgs {
  organizationId: string;
  /** Workspace currency the money KPI value strings are formatted in. */
  currency: Currency;
  teamMemberId?: string;
  /** Shared asset predicate from the report filter bar. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Generate the Custody Snapshot report (R5).
 *
 * Live view of all assets currently in custody.
 * Answers: "Who has what right now?"
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function custodySnapshotReport(
  args: CustodySnapshotArgs
): Promise<ReportPayload<CustodySnapshotRow>> {
  const {
    organizationId,
    currency,
    teamMemberId,
    assetFilter,
    page = 1,
    pageSize = 50,
  } = args;

  const startTime = performance.now();

  try {
    // Build where clause for custody records. Asset filters (including the
    // "without location" choice) operate on the underlying asset.
    const where: Prisma.CustodyWhereInput = {
      asset: mergeAssetWhere({ organizationId }, assetFilter),
    };

    if (teamMemberId) {
      where.teamMemberId = teamMemberId;
    }

    // Fetch data in parallel — `fetchCustodyRows` re-signs expired thumbnail
    // URLs inline (see its body); no separate refresh round-trip.
    const [rows, totalCount, kpis] = await Promise.all([
      fetchCustodyRows(where, page, pageSize),
      db.custody.count({ where }),
      computeCustodyKpis(organizationId, where, currency),
    ]);

    const computedMs = Math.round(performance.now() - startTime);

    // Create a "now" timeframe for display
    const now = new Date();
    const timeframe: ResolvedTimeframe = {
      preset: "today",
      from: now,
      to: now,
      label: "Current",
    };

    return {
      report: {
        id: "custody-snapshot",
        title: "Custody Snapshot",
        description:
          "Live view of all assets currently in custody and their assigned team members.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows,
      computedMs,
      totalRows: totalCount,
      page,
      pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Custody Snapshot report",
      additionalData: { organizationId },
    });
  }
}

async function fetchCustodyRows(
  where: Prisma.CustodyWhereInput,
  page: number,
  pageSize: number
): Promise<CustodySnapshotRow[]> {
  const now = new Date();

  // The nested asset select includes `mainImage`, `mainImageExpiration`,
  // and `organizationId` so we can pipe the assets through
  // `refreshExpiredAssetImages` below without an extra round-trip.
  const custodyRecords = await db.custody.findMany({
    where,
    // `id` tiebreaker keeps skip/take paging deterministic for rows sharing
    // a `createdAt` (bulk operations land in the same millisecond).
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize,
    select: {
      id: true,
      createdAt: true,
      // `Custody.quantity` = units this custodian actually holds (not
      // workspace stock). Drives the row's value breakdown — a custodian
      // holding 5 of a 100-unit pool should see value-for-5, not 100.
      quantity: true,
      custodian: {
        select: {
          id: true,
          name: true,
        },
      },
      asset: {
        select: {
          id: true,
          organizationId: true,
          title: true,
          mainImage: true,
          mainImageExpiration: true,
          thumbnailImage: true,
          // Model cover image for assets with no image of their own
          ...ASSET_MODEL_IMAGE_SELECT,
          valuation: true,
          type: true,
          unitOfMeasure: true,
          category: {
            select: { name: true },
          },
          assetLocations: {
            select: {
              location: {
                select: { name: true },
              },
            },
          },
        },
      },
    },
  });

  // Refresh expired thumbnail signed URLs in place, then look up the fresh
  // URL by asset id when building rows. No-op when URLs are still fresh.
  // Custody records are unique per asset-currently-held, but we dedupe
  // defensively in case a row appears more than once.
  const uniqueAssets = Array.from(
    new Map(custodyRecords.map((c) => [c.asset.id, c.asset])).values()
  );
  const refreshedAssets = await refreshExpiredAssetImages(uniqueAssets);
  const refreshedThumbnailByAssetId = new Map(
    refreshedAssets.map((a) => [a.id, a.thumbnailImage])
  );
  // `refreshExpiredAssetImages` may re-sign BOTH urls; keeping only the
  // thumbnail would hand the row a stale `mainImage`, and the resolver reads
  // `mainImage` to decide the tier.
  const refreshedMainImageByAssetId = new Map(
    refreshedAssets.map((a) => [a.id, a.mainImage])
  );

  return custodyRecords.map((c) => {
    const assignedAt = c.createdAt;
    const daysInCustody = Math.ceil(
      (now.getTime() - assignedAt.getTime()) / (1000 * 60 * 60 * 24)
    );

    return {
      id: c.id,
      assetId: c.asset.id,
      assetName: c.asset.title,
      thumbnailImage:
        refreshedThumbnailByAssetId.get(c.asset.id) ?? c.asset.thumbnailImage,
      mainImage:
        refreshedMainImageByAssetId.get(c.asset.id) ?? c.asset.mainImage,
      assetModel: c.asset.assetModel ?? null,
      category: c.asset.category?.name || null,
      location: getPrimaryLocation(c.asset)?.name || null,
      custodianId: c.custodian.id,
      custodianName: stripNameSuffix(c.custodian.name),
      assignedAt,
      daysInCustody,
      valuation: c.asset.valuation,
      type: c.asset.type,
      // Surfaced as the multiplier for the per-row Value cell — units
      // in this custody, not asset stock. See select comment above.
      quantity: c.quantity,
      unitOfMeasure: c.asset.unitOfMeasure,
    };
  });
}

async function computeCustodyKpis(
  organizationId: string,
  baseWhere: Prisma.CustodyWhereInput,
  currency: Currency
): Promise<ReportKpi[]> {
  const now = new Date();

  // Fetch custody data for KPIs. `Custody` has no direct organizationId
  // column, so we scope through the related asset as a defense-in-depth
  // guard. It is ANDed with `baseWhere`, never spread over it: `baseWhere`
  // carries the filter bar's asset predicate on the same `asset` key.
  const custodyRecords = await db.custody.findMany({
    where: { AND: [baseWhere, { asset: { organizationId } }] },
    select: {
      createdAt: true,
      teamMemberId: true,
      // `Custody.quantity` = units held by this custodian. Multiplied
      // against per-unit valuation below — using `Asset.quantity` (total
      // stock) would value a 5-of-100 custody at 100 units.
      quantity: true,
      asset: {
        select: {
          valuation: true,
        },
      },
    },
  });

  const totalInCustody = custodyRecords.length;

  // Count unique custodians
  const uniqueCustodians = new Set(custodyRecords.map((c) => c.teamMemberId))
    .size;

  // Multiplies per-unit valuation × custody-held units. See select above.
  const totalValue = custodyRecords.reduce(
    (sum, c) => sum + (c.asset.valuation ?? 0) * c.quantity,
    0
  );

  // Calculate average days in custody
  const daysInCustodyList = custodyRecords.map((c) =>
    Math.ceil((now.getTime() - c.createdAt.getTime()) / (1000 * 60 * 60 * 24))
  );
  const avgDaysInCustody =
    daysInCustodyList.length > 0
      ? Math.round(
          daysInCustodyList.reduce((a, b) => a + b, 0) /
            daysInCustodyList.length
        )
      : 0;

  return [
    {
      id: "total_in_custody",
      label: "Assets in Custody",
      value: totalInCustody.toLocaleString(),
      rawValue: totalInCustody,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "total_custodians",
      label: "Team Members",
      value: uniqueCustodians.toLocaleString(),
      rawValue: uniqueCustodians,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "total_custody_value",
      label: "Total Value",
      value: totalValue > 0 ? formatKpiCurrency(totalValue, currency) : "—",
      rawValue: totalValue,
      format: "currency",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "avg_days_in_custody",
      label: "Avg. Days Held",
      value: avgDaysInCustody > 0 ? `${avgDaysInCustody} days` : "—",
      rawValue: avgDaysInCustody,
      format: "number",
      delta: null,
      deltaType: avgDaysInCustody > 30 ? "neutral" : "positive",
    },
  ];
}

// -----------------------------------------------------------------------------
// R3: Top Booked Assets Report
// -----------------------------------------------------------------------------

interface TopBookedAssetsArgs {
  organizationId: string;
  timeframe: ResolvedTimeframe;
  /** Shared asset predicate from the report filter bar. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Generate the Top Booked Assets report (R3).
 *
 * Identifies most frequently booked assets.
 * Answers: "What assets are most in demand?"
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function topBookedAssetsReport(
  args: TopBookedAssetsArgs
): Promise<ReportPayload<TopBookedAssetRow>> {
  const {
    organizationId,
    timeframe,
    assetFilter,
    page = 1,
    pageSize = 50,
  } = args;

  const startTime = performance.now();

  try {
    // Build asset where clause
    const assetWhere = mergeAssetWhere({ organizationId }, assetFilter);

    // Fetch data — `fetchTopBookedAssetRows` re-signs expired thumbnail URLs
    // inline (see its body) for both the paginated rows and the topAsset.
    const [rowsResult, kpis] = await Promise.all([
      fetchTopBookedAssetRows(
        organizationId,
        assetWhere,
        timeframe,
        page,
        pageSize
      ),
      computeTopBookedKpis(organizationId, assetWhere, timeframe),
    ]);
    const rows = rowsResult.rows;
    const topBookedAsset = rowsResult.topAsset;

    const computedMs = Math.round(performance.now() - startTime);

    return {
      report: {
        id: "top-booked-assets",
        title: "Top Booked Assets",
        description:
          "Identify your most frequently booked assets and their utilization patterns.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows,
      computedMs,
      totalRows: rowsResult.totalCount,
      page,
      pageSize,
      topBookedAsset,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Top Booked Assets report",
      additionalData: { organizationId, timeframe: timeframe.preset },
    });
  }
}

async function fetchTopBookedAssetRows(
  organizationId: string,
  assetWhere: Prisma.AssetWhereInput,
  timeframe: ResolvedTimeframe,
  page: number,
  pageSize: number
): Promise<{
  rows: TopBookedAssetRow[];
  totalCount: number;
  topAsset: TopBookedAssetRow | null;
}> {
  // Get all bookings overlapping the timeframe with their assets — Phase 3a:
  // walk the BookingAsset pivot. The `where: assetWhere` on the pivot
  // is expressed as a nested `asset:` filter; the same shape applies to
  // the `select` so we can pick fields off the asset. The nested asset
  // select includes `mainImage`, `mainImageExpiration`, and
  // `organizationId` so we can pipe assets through
  // `refreshExpiredAssetImages` below without an extra round-trip.
  //
  // Interval-overlap predicate (same as the top-booked-kits report): a
  // booking counts if it overlaps the window at all — it starts on/before
  // the window end AND ends on/after the window start. This deliberately
  // covers bookings that span the entire window (start before `from`, end
  // after `to`), which a start-OR-end-in-window test would miss (e.g. a
  // month-long booking viewed with a one-week range).
  const bookings = await db.booking.findMany({
    where: {
      organizationId,
      from: { lte: timeframe.to },
      to: { gte: timeframe.from },
      ...REAL_BOOKING_WHERE,
    },
    select: {
      from: true,
      to: true,
      bookingAssets: {
        where: { asset: assetWhere },
        select: {
          asset: {
            select: {
              id: true,
              organizationId: true,
              title: true,
              mainImage: true,
              mainImageExpiration: true,
              thumbnailImage: true,
              // Model cover image for assets with no image of their own
              ...ASSET_MODEL_IMAGE_SELECT,
              category: { select: { name: true } },
              assetLocations: {
                select: {
                  location: { select: { name: true } },
                },
              },
            },
          },
        },
      },
    },
  });

  // Aggregate by asset
  const assetMap = new Map<
    string,
    {
      asset: {
        id: string;
        title: string;
        thumbnailImage: string | null;
        /**
         * The asset's OWN image. `resolveAssetImage` decides the ownership
         * tier from this alone, so dropping it here would make every asset
         * look like it inherits its model's cover.
         */
        mainImage: string | null;
        assetModel: ResolvableAssetModelImage;
        category: string | null;
        location: string | null;
      };
      bookingCount: number;
      totalDays: number;
    }
  >();

  const periodDays = Math.ceil(
    (timeframe.to.getTime() - timeframe.from.getTime()) / (1000 * 60 * 60 * 24)
  );

  // Collect unique assets keyed by id so we can refresh once per asset even
  // when the same asset appears in many bookings. Walks the Phase 3a
  // BookingAsset pivot.
  const uniqueAssetsById = new Map<
    string,
    (typeof bookings)[number]["bookingAssets"][number]["asset"]
  >();

  for (const booking of bookings) {
    // Days are measured on the booking's overlap with the report window —
    // the overlap predicate admits bookings that extend far beyond it, and
    // an unclamped duration would credit days outside the period. Floors at
    // 1 day (also covering inverted dates).
    const bookingDays =
      booking.from && booking.to
        ? Math.max(
            1,
            Math.ceil(
              (Math.min(booking.to.getTime(), timeframe.to.getTime()) -
                Math.max(booking.from.getTime(), timeframe.from.getTime())) /
                (1000 * 60 * 60 * 24)
            )
          )
        : 1;

    // One booking can hold several pivot rows for the same asset — a
    // standalone slice plus kit-driven slices (the pivot's partial unique
    // indexes allow it) — so bookings and days are counted once per
    // (asset, booking), not once per pivot row.
    const countedAssetIds = new Set<string>();

    for (const ba of booking.bookingAssets) {
      const asset = ba.asset;
      if (!uniqueAssetsById.has(asset.id)) {
        uniqueAssetsById.set(asset.id, asset);
      }
      if (!assetMap.has(asset.id)) {
        assetMap.set(asset.id, {
          asset: {
            id: asset.id,
            title: asset.title,
            thumbnailImage: asset.thumbnailImage,
            mainImage: asset.mainImage,
            assetModel: asset.assetModel ?? null,
            category: asset.category?.name || null,
            location: getPrimaryLocation(asset)?.name || null,
          },
          bookingCount: 0,
          totalDays: 0,
        });
      }

      if (countedAssetIds.has(asset.id)) continue;
      countedAssetIds.add(asset.id);

      const entry = assetMap.get(asset.id)!;
      entry.bookingCount++;
      entry.totalDays += bookingDays;
    }
  }

  // Refresh expired thumbnail signed URLs in place. Builds a map of
  // assetId → fresh URL we use when constructing the final rows below.
  const refreshedAssets = await refreshExpiredAssetImages(
    Array.from(uniqueAssetsById.values())
  );
  const refreshedThumbnailByAssetId = new Map(
    refreshedAssets.map((a) => [a.id, a.thumbnailImage])
  );
  // See the note in the custody-snapshot builder: the re-signed `mainImage`
  // must travel with the thumbnail or the row keeps a stale url.
  const refreshedMainImageByAssetId = new Map(
    refreshedAssets.map((a) => [a.id, a.mainImage])
  );

  // Convert to array and sort by booking count
  const results = Array.from(assetMap.values())
    .map((entry) => ({
      id: entry.asset.id,
      assetId: entry.asset.id,
      assetName: entry.asset.title,
      thumbnailImage:
        refreshedThumbnailByAssetId.get(entry.asset.id) ??
        entry.asset.thumbnailImage,
      mainImage:
        refreshedMainImageByAssetId.get(entry.asset.id) ??
        entry.asset.mainImage,
      assetModel: entry.asset.assetModel,
      category: entry.asset.category,
      location: entry.asset.location,
      bookingCount: entry.bookingCount,
      totalDaysBooked: entry.totalDays,
      timeBookedRate:
        periodDays > 0
          ? Math.min(100, Math.round((entry.totalDays / periodDays) * 100))
          : 0,
    }))
    .sort((a, b) => b.bookingCount - a.bookingCount);

  // The #1 most booked asset (before pagination) - always the first sorted result
  const topAsset = results[0] || null;

  // Apply pagination
  const paginatedRows = results.slice((page - 1) * pageSize, page * pageSize);

  return {
    rows: paginatedRows,
    totalCount: results.length,
    topAsset,
  };
}

async function computeTopBookedKpis(
  organizationId: string,
  assetWhere: Prisma.AssetWhereInput,
  timeframe: ResolvedTimeframe
): Promise<ReportKpi[]> {
  // Get booking counts. Interval-overlap window predicate — identical to the
  // rows query in `fetchTopBookedAssetRows` so the hero and the table
  // measure the same booking set.
  const bookings = await db.booking.findMany({
    where: {
      organizationId,
      from: { lte: timeframe.to },
      to: { gte: timeframe.from },
      ...REAL_BOOKING_WHERE,
      // "Total Bookings" counts the same population the rows aggregate:
      // bookings holding at least one asset matching the report's asset
      // filters. Without this, assetless bookings — and, when
      // category/location filters are active, bookings with only
      // non-matching assets — inflate the hero past what the table shows.
      bookingAssets: { some: { asset: assetWhere } },
    },
    select: {
      bookingAssets: {
        where: { asset: assetWhere },
        select: {
          asset: { select: { id: true, title: true } },
        },
      },
    },
  });

  const totalBookings = bookings.length;

  // Count unique assets booked — Phase 3a: walk the BookingAsset pivot.
  const uniqueAssets = new Set<string>();
  const assetBookingCounts = new Map<string, { name: string; count: number }>();

  for (const booking of bookings) {
    // Mirror of the rows aggregation: a booking can hold several pivot rows
    // for the same asset (standalone + kit-driven slices), so per-asset
    // booking counts increment once per (asset, booking).
    const countedAssetIds = new Set<string>();

    for (const ba of booking.bookingAssets) {
      const asset = ba.asset;
      uniqueAssets.add(asset.id);

      if (countedAssetIds.has(asset.id)) continue;
      countedAssetIds.add(asset.id);

      if (!assetBookingCounts.has(asset.id)) {
        assetBookingCounts.set(asset.id, { name: asset.title, count: 0 });
      }
      assetBookingCounts.get(asset.id)!.count++;
    }
  }

  const uniqueAssetsBooked = uniqueAssets.size;
  const avgBookingsPerAsset =
    uniqueAssetsBooked > 0
      ? Math.round((totalBookings / uniqueAssetsBooked) * 10) / 10
      : 0;

  // Find most booked asset
  let mostBookedAsset = "—";
  let mostBookedCount = 0;
  for (const [, data] of assetBookingCounts) {
    if (data.count > mostBookedCount) {
      mostBookedCount = data.count;
      mostBookedAsset = data.name;
    }
  }

  return [
    {
      id: "total_bookings",
      label: "Total Bookings",
      value: totalBookings.toLocaleString(),
      rawValue: totalBookings,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "unique_assets_booked",
      label: "Assets Booked",
      value: uniqueAssetsBooked.toLocaleString(),
      rawValue: uniqueAssetsBooked,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "avg_bookings_per_asset",
      label: "Avg. per Asset",
      value: avgBookingsPerAsset > 0 ? `${avgBookingsPerAsset}x` : "—",
      rawValue: avgBookingsPerAsset,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "most_booked_asset",
      label: "Most Popular",
      value:
        mostBookedAsset.length > 20
          ? `${mostBookedAsset.slice(0, 20)}...`
          : mostBookedAsset,
      rawValue: mostBookedCount,
      format: "number",
      delta: mostBookedCount > 0 ? `${mostBookedCount}x` : null,
      deltaType: "positive",
    },
  ];
}

// -----------------------------------------------------------------------------
// Top Booked Kits Report
// -----------------------------------------------------------------------------

/**
 * The filter bar's Category and Location choices for a kit report. They match
 * the kit's own category and location, not its members'. Ids must already be
 * verified against the workspace (see `resolveReportFilters`).
 */
export interface ReportKitFilter {
  categoryIds: string[];
  /** Location ids; {@link WITHOUT_LOCATION_ID} selects kits with no location. */
  locationIds: string[];
}

interface TopBookedKitsArgs {
  organizationId: string;
  timeframe: ResolvedTimeframe;
  /** Category and Location from the filter bar. */
  kitFilter?: ReportKitFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Builds the kit `where` for a {@link ReportKitFilter}. Several categories (or
 * locations) match any of them; category and location together must both
 * match. Returns an empty object when nothing is chosen.
 */
function buildReportKitWhere(
  filter: ReportKitFilter | undefined
): Prisma.KitWhereInput {
  const and: Prisma.KitWhereInput[] = [];

  if (filter?.categoryIds.length) {
    and.push({ categoryId: { in: filter.categoryIds } });
  }

  if (filter?.locationIds.length) {
    const realLocationIds = filter.locationIds.filter(
      (id) => id !== WITHOUT_LOCATION_ID
    );
    const or: Prisma.KitWhereInput[] = [];
    if (realLocationIds.length > 0) {
      or.push({ locationId: { in: realLocationIds } });
    }
    if (filter.locationIds.includes(WITHOUT_LOCATION_ID)) {
      or.push({ locationId: null });
    }
    and.push(or.length === 1 ? or[0] : { OR: or });
  }

  return and.length > 0 ? { AND: and } : {};
}

/**
 * Generate the Top Booked Kits report.
 *
 * The kit analogue of {@link topBookedAssetsReport}: identifies the most
 * frequently booked kits. Kits have no direct relation to bookings — a kit is
 * "booked" when a booking holds kit-driven `BookingAsset` slices attributed
 * to it (`sourceKitId` provenance, written when the kit is added to the
 * booking), and kits move atomically (you cannot book a single item out of a
 * kit, see `bookings.$bookingId.overview.manage-assets.tsx`). So each kit is
 * counted **once per booking** it appears in.
 *
 * Answers: "Which kits are most in demand?"
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function topBookedKitsReport(
  args: TopBookedKitsArgs
): Promise<ReportPayload<TopBookedKitRow>> {
  const {
    organizationId,
    timeframe,
    kitFilter,
    page = 1,
    pageSize = 50,
  } = args;

  const startTime = performance.now();

  try {
    // A single booking scan feeds both the rows and the KPIs (the asset report
    // runs two parallel scans; for kits one scan + one kit-hydration query is
    // cheaper and keeps the per-booking dedupe in one place).
    const data = await fetchTopBookedKitData(
      organizationId,
      timeframe,
      buildReportKitWhere(kitFilter),
      page,
      pageSize
    );

    const kpis = buildTopBookedKitsKpis({
      totalKitBookings: data.totalKitBookings,
      uniqueKitsBooked: data.totalCount,
      topKit: data.topKit,
    });

    const computedMs = Math.round(performance.now() - startTime);

    return {
      report: {
        id: "top-booked-kits",
        title: "Top Booked Kits",
        description:
          "Identify your most frequently booked kits and their utilization patterns.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows: data.rows,
      computedMs,
      totalRows: data.totalCount,
      page,
      pageSize,
      topBookedKit: data.topKit,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Top Booked Kits report",
      additionalData: { organizationId, timeframe: timeframe.preset },
    });
  }
}

/**
 * Scans bookings in the timeframe, aggregates booking frequency per kit from
 * each slice's own provenance (deduped once per booking), hydrates kit
 * metadata in a single org-scoped query, and re-signs expired kit image URLs
 * server-side.
 *
 * @param kitWhere - The filter bar's Category and Location as a kit `where`,
 *   applied to the kit lookup so it decides which kits are listed.
 * @returns Paginated rows, total unique-kit count, the #1 kit, and the total
 *   kit-booking incidences (sum of the listed kits' booking counts) for the
 *   KPIs.
 */
async function fetchTopBookedKitData(
  organizationId: string,
  timeframe: ResolvedTimeframe,
  kitWhere: Prisma.KitWhereInput,
  page: number,
  pageSize: number
): Promise<{
  rows: TopBookedKitRow[];
  totalCount: number;
  topKit: TopBookedKitRow | null;
  totalKitBookings: number;
}> {
  // Step 1 — lightweight scan: only each booking's kit-driven slices.
  // Interval-overlap predicate: a booking counts if it overlaps the window at
  // all — it starts on/before the window end AND ends on/after the window
  // start. This deliberately covers bookings that span the entire window
  // (start before `from`, end after `to`), which a naive start-OR-end-in-window
  // test would miss (e.g. a month-long booking viewed with a one-week range).
  const bookings = await db.booking.findMany({
    where: {
      organizationId,
      from: { lte: timeframe.to },
      to: { gte: timeframe.from },
      ...REAL_BOOKING_WHERE,
    },
    select: {
      from: true,
      to: true,
      // Kit attribution comes from the SLICE, not from the asset's current
      // memberships: a standalone booking of an asset that happens to sit in
      // a kit must not credit that kit, and editing a kit's membership must
      // not rewrite booking history. Both provenance columns are plain FK
      // columns (no Prisma relation — see schema.prisma on `BookingAsset`):
      //   - `sourceKitId`: durable provenance, the Kit the slice was booked
      //     under; survives the asset leaving the kit.
      //   - `assetKitId`: the LIVE `AssetKit` membership row; `SET NULL`
      //     when the membership is deleted. Legacy fallback only — used for
      //     rows that predate `sourceKitId`.
      // The `where` keeps only kit-driven slices (either column set).
      bookingAssets: {
        where: {
          OR: [{ sourceKitId: { not: null } }, { assetKitId: { not: null } }],
        },
        select: { sourceKitId: true, assetKitId: true },
      },
    },
  });

  // Legacy slices carry no `sourceKitId`; resolve their kit through the live
  // membership row in one batched query. `organizationId` is enforced
  // explicitly (defence-in-depth per the org-scope rule). A membership that
  // vanished between the two queries simply fails to resolve and the slice
  // is skipped below.
  const unresolvedAssetKitIds = new Set<string>();
  for (const booking of bookings) {
    for (const ba of booking.bookingAssets) {
      if (!ba.sourceKitId && ba.assetKitId) {
        unresolvedAssetKitIds.add(ba.assetKitId);
      }
    }
  }
  const kitIdByAssetKitId = new Map<string, string>();
  if (unresolvedAssetKitIds.size > 0) {
    const memberships = await db.assetKit.findMany({
      where: { id: { in: Array.from(unresolvedAssetKitIds) }, organizationId },
      select: { id: true, kitId: true },
    });
    for (const membership of memberships) {
      kitIdByAssetKitId.set(membership.id, membership.kitId);
    }
  }

  // Aggregate booking count + total days per kit, counting each kit once per
  // booking (kits are atomic in a booking).
  const kitAgg = new Map<string, { bookingCount: number; totalDays: number }>();
  for (const booking of bookings) {
    // Days are measured on the booking's overlap with the report window. The
    // overlap predicate above admits bookings that extend far beyond it, and
    // an unclamped duration would credit days the period never contained —
    // the Total Days column, the Avg Duration derived from it, and
    // `timeBookedRate` all read this one number. Floors at 1 day (also
    // covering inverted dates). Kept identical to the asset report so the
    // same booking contributes the same days to both.
    const bookingDays =
      booking.from && booking.to
        ? Math.max(
            1,
            Math.ceil(
              (Math.min(booking.to.getTime(), timeframe.to.getTime()) -
                Math.max(booking.from.getTime(), timeframe.from.getTime())) /
                (1000 * 60 * 60 * 24)
            )
          )
        : 1;

    // Distinct kitIds present in this booking — counted once each (kits are
    // atomic in a booking). `sourceKitId` is the primary attribution; slices
    // without it resolve through their live membership row.
    const bookingKitIds = new Set<string>();
    for (const ba of booking.bookingAssets) {
      const kitId =
        ba.sourceKitId ??
        (ba.assetKitId ? kitIdByAssetKitId.get(ba.assetKitId) : undefined);
      if (kitId) {
        bookingKitIds.add(kitId);
      }
    }
    for (const kitId of bookingKitIds) {
      if (!kitAgg.has(kitId)) {
        kitAgg.set(kitId, { bookingCount: 0, totalDays: 0 });
      }
      const entry = kitAgg.get(kitId)!;
      entry.bookingCount++;
      entry.totalDays += bookingDays;
    }
  }

  if (kitAgg.size === 0) {
    return { rows: [], totalCount: 0, topKit: null, totalKitBookings: 0 };
  }

  // Step 2: hydrate kit metadata in one org-scoped query, which also applies
  // the filter bar's Category and Location (`kitWhere`). Explicit
  // `organizationId` even though kitIds derive from this org's bookings
  // (defence-in-depth per the org-scope rule). Kits the filter leaves out, or
  // deleted between the two queries, drop out: `results` and every total
  // below are built from the rows we got back.
  const kits = await db.kit.findMany({
    where: {
      id: { in: Array.from(kitAgg.keys()) },
      organizationId,
      ...kitWhere,
    },
    select: {
      id: true,
      organizationId: true,
      name: true,
      image: true,
      imageExpiration: true,
      category: { select: { name: true } },
      location: { select: { name: true } },
    },
  });

  // Re-sign expired kit image signed URLs server-side so the report table
  // doesn't trigger a client-side KitImage refresh storm (render-stability).
  const refreshedKits = await refreshExpiredKitImages(kits);

  const periodDays = Math.ceil(
    (timeframe.to.getTime() - timeframe.from.getTime()) / (1000 * 60 * 60 * 24)
  );

  const results = refreshedKits
    .map((kit) => {
      const agg = kitAgg.get(kit.id)!;
      return {
        id: kit.id,
        kitId: kit.id,
        kitName: kit.name,
        image: kit.image,
        imageExpiration: kit.imageExpiration,
        category: kit.category?.name || null,
        location: kit.location?.name || null,
        bookingCount: agg.bookingCount,
        totalDaysBooked: agg.totalDays,
        timeBookedRate:
          periodDays > 0
            ? Math.min(100, Math.round((agg.totalDays / periodDays) * 100))
            : 0,
      };
    })
    .sort((a, b) => b.bookingCount - a.bookingCount);

  // The #1 most booked kit (before pagination), always the first sorted result.
  const topKit = results[0] || null;

  // Sum over the listed kits only, so the KPI reconciles with the table.
  const totalKitBookings = results.reduce(
    (sum, row) => sum + row.bookingCount,
    0
  );

  const paginatedRows = results.slice((page - 1) * pageSize, page * pageSize);

  return {
    rows: paginatedRows,
    totalCount: results.length,
    topKit,
    totalKitBookings,
  };
}

/**
 * Builds the KPI cards for the Top Booked Kits report from pre-computed
 * aggregates (pure — no DB access).
 *
 * `total_kit_bookings` is the sum of the listed kits' booking counts, so it
 * reconciles exactly with the table's Bookings column (deliberately defined
 * differently from the asset report's raw booking count, which would be
 * inflated here by bookings that contain no kits).
 */
function buildTopBookedKitsKpis({
  totalKitBookings,
  uniqueKitsBooked,
  topKit,
}: {
  totalKitBookings: number;
  uniqueKitsBooked: number;
  topKit: TopBookedKitRow | null;
}): ReportKpi[] {
  const avgBookingsPerKit =
    uniqueKitsBooked > 0
      ? Math.round((totalKitBookings / uniqueKitsBooked) * 10) / 10
      : 0;

  const mostBookedKit = topKit?.kitName ?? "—";
  const mostBookedCount = topKit?.bookingCount ?? 0;

  return [
    {
      id: "total_kit_bookings",
      label: "Total Bookings",
      value: totalKitBookings.toLocaleString(),
      rawValue: totalKitBookings,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "unique_kits_booked",
      label: "Kits Booked",
      value: uniqueKitsBooked.toLocaleString(),
      rawValue: uniqueKitsBooked,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "avg_bookings_per_kit",
      label: "Avg. per Kit",
      value: avgBookingsPerKit > 0 ? `${avgBookingsPerKit}x` : "—",
      rawValue: avgBookingsPerKit,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "most_booked_kit",
      label: "Most Popular",
      value:
        mostBookedKit.length > 20
          ? `${mostBookedKit.slice(0, 20)}...`
          : mostBookedKit,
      rawValue: mostBookedCount,
      format: "number",
      delta: mostBookedCount > 0 ? `${mostBookedCount}x` : null,
      deltaType: "positive",
    },
  ];
}

// -----------------------------------------------------------------------------
// R10: Asset Distribution Report
// -----------------------------------------------------------------------------

interface AssetDistributionArgs {
  organizationId: string;
  /** Workspace currency the money KPI value strings are formatted in. */
  currency: Currency;
  /** Shared asset predicate from the report filter bar. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Generate the Asset Distribution report (R10).
 *
 * Breakdown of assets by category, location, and status.
 * Answers: "How is my inventory distributed?"
 *
 * @param args - Report parameters
 * @returns Complete report payload with distribution breakdowns
 */
export async function assetDistributionReport(
  args: AssetDistributionArgs
): Promise<
  ReportPayload<AssetDistributionRow> & {
    distributionBreakdown: DistributionBreakdown;
  }
> {
  const {
    organizationId,
    currency,
    assetFilter,
    page = 1,
    pageSize = 50,
  } = args;

  const startTime = performance.now();

  try {
    // One asset read feeds all four breakdowns — each bucket builder is a
    // pure reduction over the same rows, so a large inventory is scanned
    // once instead of four times. The filter narrows that read and the
    // headline KPIs together, so every figure describes the same assets.
    const assetWhere = mergeAssetWhere(
      { organizationId, ...ACTIVE_INVENTORY_ASSET_FILTER },
      assetFilter
    );
    const assets = await fetchDistributionAssets(assetWhere);
    const [kpis, byCategory, byLocation, byStatus, byAssetModel] =
      await Promise.all([
        computeDistributionKpis({
          organizationId,
          currency,
          assetWhere,
          assetFilter,
          assets,
        }),
        computeDistributionByCategory(assets, organizationId),
        Promise.resolve(computeDistributionByLocation(assets)),
        Promise.resolve(computeDistributionByStatus(assets)),
        computeDistributionByAssetModel(assets, organizationId),
      ]);

    const computedMs = Math.round(performance.now() - startTime);

    // Create a "now" timeframe for display
    const now = new Date();
    const timeframe: ResolvedTimeframe = {
      preset: "today",
      from: now,
      to: now,
      label: "Current",
    };

    // Use category breakdown as the main rows (most useful for table view)
    // Note: byCategory is already sorted by assetCount descending
    const rows = byCategory.slice((page - 1) * pageSize, page * pageSize);

    return {
      report: {
        id: "distribution",
        title: "Asset Distribution",
        description:
          "Breakdown of assets by category, location, and status for inventory planning.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows,
      distributionBreakdown: {
        byCategory,
        byLocation,
        byStatus,
        byAssetModel,
      },
      computedMs,
      totalRows: byCategory.length, // Count of category rows, not total assets
      page,
      pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Asset Distribution report",
      additionalData: { organizationId },
    });
  }
}

/** The shared asset row every distribution breakdown reduces over. */
export type DistributionAsset = {
  id: string;
  categoryId: string | null;
  assetModelId: string | null;
  status: AssetStatus;
  /** Set while the asset is out of service; decides its status bucket. */
  outOfServiceAt: Date | null;
  valuation: number | null;
  /** Decides how the asset's units at a location are counted. */
  type: AssetType;
  quantity: number | null;
  assetLocations: {
    quantity: number;
    /** Set on a kit-driven row, null on a row placed by hand. */
    assetKitId: string | null;
    location: { id: string; name: string };
  }[];
};

/**
 * One asset read shared by all four distribution breakdowns.
 *
 * Bucket values are per-unit valuation × the surface's quantity, matching
 * the headline Total Value KPI, so the builders need raw rows rather than a
 * database groupBy (which cannot multiply columns).
 *
 * @param where - The asset predicate, workspace scope and report filters included
 */
async function fetchDistributionAssets(
  where: Prisma.AssetWhereInput
): Promise<DistributionAsset[]> {
  return db.asset.findMany({
    where,
    select: {
      id: true,
      categoryId: true,
      assetModelId: true,
      status: true,
      outOfServiceAt: true,
      valuation: true,
      type: true,
      quantity: true,
      assetLocations: {
        select: {
          quantity: true,
          assetKitId: true,
          location: { select: { id: true, name: true } },
        },
      },
    },
  });
}

async function computeDistributionByCategory(
  assets: DistributionAsset[],
  organizationId: string
): Promise<AssetDistributionRow[]> {
  const totalAssets = assets.length;

  const buckets = new Map<
    string,
    { assetCount: number; totalValue: number | null }
  >();
  for (const a of assets) {
    const key = a.categoryId || "uncategorized";
    const bucket = buckets.get(key) ?? { assetCount: 0, totalValue: null };
    bucket.assetCount += 1;
    if (a.valuation !== null) {
      // Per-unit valuation × workspace stock, matching the headline KPI.
      bucket.totalValue =
        (bucket.totalValue ?? 0) + a.valuation * (a.quantity ?? 1);
    }
    buckets.set(key, bucket);
  }

  // Resolve category names for the buckets that have one.
  const categoryIds = Array.from(buckets.keys()).filter(
    (id) => id !== "uncategorized"
  );
  const categories = await db.category.findMany({
    where: { id: { in: categoryIds }, organizationId },
    select: { id: true, name: true },
  });
  const categoryMap = new Map(categories.map((c) => [c.id, c.name]));

  return Array.from(buckets.entries())
    .map(([id, b]) => ({
      id,
      groupName:
        id === "uncategorized"
          ? "Uncategorized"
          : categoryMap.get(id) || "Unknown",
      assetCount: b.assetCount,
      percentage:
        totalAssets > 0 ? Math.round((b.assetCount / totalAssets) * 100) : 0,
      totalValue: b.totalValue,
    }))
    .sort((a, b) => b.assetCount - a.assetCount);
}

function computeDistributionByLocation(
  assets: DistributionAsset[]
): AssetDistributionRow[] {
  // A QUANTITY_TRACKED asset can span multiple locations, so it may
  // contribute to several buckets; value weighs the per-unit valuation by
  // the UNITS AT THAT LOCATION (`getUnitsAtLocation`), where units a manual
  // row and a kit slice share are counted once.
  //
  // "No Location" holds only assets with no placement rows at all: the
  // donut slice drills down to `/assets?location=without-location`, whose
  // filter matches `assetLocations: { none: {} }`, so the bucket must
  // describe exactly that population. Unplaced remainders of partially
  // placed assets are deliberately not attributed here.
  const buckets = new Map<
    string,
    { name: string; assetCount: number; totalValue: number | null }
  >();

  const addToBucket = (key: string, name: string, value: number | null) => {
    const existing = buckets.get(key) ?? {
      name,
      assetCount: 0,
      totalValue: null,
    };
    existing.assetCount += 1;
    if (value !== null) {
      existing.totalValue = (existing.totalValue ?? 0) + value;
    }
    buckets.set(key, existing);
  };

  for (const asset of assets) {
    if (asset.assetLocations.length === 0) {
      addToBucket(
        "without-location",
        "No Location",
        asset.valuation === null
          ? null
          : asset.valuation * (asset.quantity ?? 1)
      );
      continue;
    }
    // One bucket entry per location, not per row: a manual row and a kit
    // slice at the same location can be the same physical units, so
    // `getUnitsAtLocation` counts them from the asset's rows at every
    // location rather than adding them up.
    const placements = asset.assetLocations.map((pivot) => ({
      locationId: pivot.location.id,
      quantity: pivot.quantity,
      assetKitId: pivot.assetKitId,
    }));
    const locationNames = new Map(
      asset.assetLocations.map((pivot) => [
        pivot.location.id,
        pivot.location.name,
      ])
    );
    for (const [locationId, name] of locationNames) {
      const units = getUnitsAtLocation({
        tracksQuantity: asset.type === AssetType.QUANTITY_TRACKED,
        stock: asset.quantity,
        placements,
        locationId,
      });
      addToBucket(
        locationId,
        name,
        asset.valuation === null ? null : asset.valuation * units
      );
    }
  }

  const totalAssets = Array.from(buckets.values()).reduce(
    (sum, b) => sum + b.assetCount,
    0
  );

  return Array.from(buckets.entries())
    .map(([id, b]) => ({
      id,
      groupName: b.name,
      assetCount: b.assetCount,
      percentage:
        totalAssets > 0 ? Math.round((b.assetCount / totalAssets) * 100) : 0,
      totalValue: b.totalValue,
    }))
    .sort((a, b) => b.assetCount - a.assetCount);
}

/**
 * Assets and value per status, under the display rule: an AVAILABLE asset
 * that is out of service counts in the "Out of service" bucket, one in
 * custody or checked out keeps its status, so the buckets sum to the total.
 * Each bucket id is a status filter value, which the legend links to. The
 * "Out of service" filter lists every out-of-service asset, held ones
 * included, so that bucket's link says so in its title, as the home
 * dashboard's does.
 */
function computeDistributionByStatus(
  assets: DistributionAsset[]
): AssetDistributionRow[] {
  const totalAssets = assets.length;

  const statusLabels: Record<AssetStatusFilterValue, string> = {
    AVAILABLE: "Available",
    IN_CUSTODY: "In Custody",
    CHECKED_OUT: "Checked Out",
    OUT_OF_SERVICE: ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
  };

  const buckets = new Map<
    AssetStatusFilterValue,
    { assetCount: number; totalValue: number | null }
  >();
  for (const a of assets) {
    const key: AssetStatusFilterValue =
      a.status === AssetStatus.AVAILABLE && a.outOfServiceAt
        ? OUT_OF_SERVICE_STATUS_FILTER
        : a.status;
    const bucket = buckets.get(key) ?? {
      assetCount: 0,
      totalValue: null,
    };
    bucket.assetCount += 1;
    if (a.valuation !== null) {
      // Per-unit valuation × workspace stock, matching the headline KPI.
      bucket.totalValue =
        (bucket.totalValue ?? 0) + a.valuation * (a.quantity ?? 1);
    }
    buckets.set(key, bucket);
  }

  return Array.from(buckets.entries())
    .map(([status, b]) => ({
      id: status,
      groupName: statusLabels[status] || status,
      assetCount: b.assetCount,
      percentage:
        totalAssets > 0 ? Math.round((b.assetCount / totalAssets) * 100) : 0,
      totalValue: b.totalValue,
      ...(status === OUT_OF_SERVICE_STATUS_FILTER && {
        linkTitle: OUT_OF_SERVICE_DRILL_DOWN_TITLE,
      }),
    }))
    .sort((a, b) => b.assetCount - a.assetCount);
}

/** Bucket id for assets that carry no asset model. */
const NO_ASSET_MODEL_BUCKET_ID = "no-model";

/**
 * Assets and value per asset model. Assets without a model form the
 * "No model" bucket, so the buckets always sum to the asset total.
 * Sorted by asset count, like the other breakdowns.
 */
async function computeDistributionByAssetModel(
  assets: DistributionAsset[],
  organizationId: string
): Promise<AssetDistributionRow[]> {
  const totalAssets = assets.length;

  const buckets = new Map<
    string,
    { assetCount: number; totalValue: number | null }
  >();
  for (const a of assets) {
    const key = a.assetModelId || NO_ASSET_MODEL_BUCKET_ID;
    const bucket = buckets.get(key) ?? { assetCount: 0, totalValue: null };
    bucket.assetCount += 1;
    if (a.valuation !== null) {
      // Per-unit valuation × workspace stock, matching the headline KPI.
      bucket.totalValue =
        (bucket.totalValue ?? 0) + a.valuation * (a.quantity ?? 1);
    }
    buckets.set(key, bucket);
  }

  const modelIds = Array.from(buckets.keys()).filter(
    (id) => id !== NO_ASSET_MODEL_BUCKET_ID
  );
  const models =
    modelIds.length > 0
      ? await db.assetModel.findMany({
          where: { id: { in: modelIds }, organizationId },
          select: { id: true, name: true },
        })
      : [];
  const modelNameById = new Map(models.map((m) => [m.id, m.name]));

  return Array.from(buckets.entries())
    .map(([id, b]) => ({
      id,
      groupName:
        id === NO_ASSET_MODEL_BUCKET_ID
          ? "No model"
          : modelNameById.get(id) || "Unknown",
      assetCount: b.assetCount,
      percentage:
        totalAssets > 0 ? Math.round((b.assetCount / totalAssets) * 100) : 0,
      totalValue: b.totalValue,
    }))
    .sort((a, b) => b.assetCount - a.assetCount);
}

/**
 * Headline KPIs for the distribution report.
 *
 * With a filter active every figure describes the filtered assets: the count
 * and the money sum run the same predicate the rows do (the sum in raw SQL,
 * through the filter's SQL twin), and the category and location counts are
 * the distinct ones among those assets. Unfiltered, the two counts stay the
 * workspace's totals so an empty category still shows up in "Across N
 * categories".
 */
async function computeDistributionKpis({
  organizationId,
  currency,
  assetWhere,
  assetFilter,
  assets,
}: {
  organizationId: string;
  currency: Currency;
  assetWhere: Prisma.AssetWhereInput;
  assetFilter: ReportAssetFilter | undefined;
  assets: DistributionAsset[];
}): Promise<ReportKpi[]> {
  const isFiltered = !!assetFilter && !assetFilter.isEmpty;
  const valueWhereSql = Prisma.join(
    [
      Prisma.sql`"organizationId" = ${organizationId}`,
      Prisma.sql`"archivedAt" IS NULL`,
      ...(assetFilter?.sql ?? []),
    ],
    " AND "
  );

  const [totalAssets, totalValueRows, categoryCount, locationCount] =
    await Promise.all([
      db.asset.count({ where: assetWhere }),
      // QT-aware: multiplies value × quantity so qty-tracked assets are not silently underreported.
      // Prisma's `aggregate({_sum})` cannot express the multiplication, so we drop to `$queryRaw`.
      // Column name is `value` (Asset.valuation is `@map("value")`). COALESCE
      // mirrors `getAssetTotalValue` (null quantity → 1, null value → 0).
      // No `::bigint` cast — it truncated fractional Float valuations.
      // `archivedAt IS NULL` is the raw-SQL twin of ACTIVE_INVENTORY_ASSET_FILTER
      // (issue #382) so this KPI reconciles with the breakdowns above it.
      db.$queryRaw<{ total: number | null }[]>(
        Prisma.sql`
          SELECT COALESCE(SUM(COALESCE(value, 0) * COALESCE(quantity, 1)), 0) AS total
          FROM "Asset"
          WHERE ${valueWhereSql}
        `
      ),
      isFiltered
        ? new Set(assets.map((a) => a.categoryId).filter(Boolean)).size
        : db.category.count({ where: { organizationId } }),
      isFiltered
        ? new Set(
            assets.flatMap((a) => a.assetLocations.map((p) => p.location.id))
          ).size
        : db.location.count({ where: { organizationId } }),
    ]);

  const totalAssetValue = Number(totalValueRows[0]?.total ?? 0);

  return [
    {
      id: "total_assets",
      label: "Total Assets",
      value: totalAssets.toLocaleString(),
      rawValue: totalAssets,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "total_value",
      label: "Total Value",
      value:
        totalAssetValue > 0
          ? formatKpiCurrency(totalAssetValue, currency)
          : "—",
      rawValue: totalAssetValue,
      format: "currency",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "total_categories",
      label: "Categories",
      value: categoryCount.toLocaleString(),
      rawValue: categoryCount,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "total_locations",
      label: "Locations",
      value: locationCount.toLocaleString(),
      rawValue: locationCount,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
  ];
}

// =============================================================================
// R1: Asset Inventory Report
// =============================================================================

interface AssetInventoryArgs {
  organizationId: string;
  /** Workspace currency the money KPI value strings are formatted in. */
  currency: Currency;
  /** Shared asset predicate from the report filter bar. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Generate the Asset Inventory report (R1).
 *
 * Complete snapshot of all assets with filtering and export capabilities.
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function assetInventoryReport(
  args: AssetInventoryArgs
): Promise<ReportPayload<AssetInventoryRow>> {
  const {
    organizationId,
    currency,
    assetFilter,
    page = 1,
    pageSize = 50,
  } = args;

  const startTime = performance.now();

  try {
    // The filter-bar predicate comes in both forms from one builder, so the
    // Prisma `where` the rows use and the SQL fragments the money KPI uses
    // select the same assets. Active inventory only (issue #382).
    const where = mergeAssetWhere(
      { organizationId, ...ACTIVE_INVENTORY_ASSET_FILTER },
      assetFilter
    );
    const filterSql = assetFilter?.sql ?? [];

    // Fetch data in parallel — `fetchInventoryRows` re-signs expired
    // thumbnail URLs inline (see its body); no separate refresh round-trip.
    const [rows, totalCount, kpis] = await Promise.all([
      fetchInventoryRows(where, page, pageSize),
      db.asset.count({ where }),
      computeInventoryKpis(organizationId, where, filterSql, currency),
    ]);

    const computedMs = Math.round(performance.now() - startTime);

    // Create a "now" timeframe for display
    const now = new Date();
    const timeframe: ResolvedTimeframe = {
      preset: "today",
      from: now,
      to: now,
      label: "Current Inventory",
    };

    return {
      report: {
        id: "asset-inventory",
        title: "Asset Inventory",
        description: "Complete snapshot of your asset inventory.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows,
      computedMs,
      totalRows: totalCount,
      page,
      pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Asset Inventory report",
      additionalData: { organizationId },
    });
  }
}

async function fetchInventoryRows(
  where: Prisma.AssetWhereInput,
  page: number,
  pageSize: number
): Promise<AssetInventoryRow[]> {
  // `mainImage`, `mainImageExpiration`, `organizationId` are selected so we
  // can pipe assets through `refreshExpiredAssetImages` below without an
  // extra round-trip.
  const assets = await db.asset.findMany({
    where,
    // `id` tiebreaker keeps skip/take paging deterministic for rows sharing
    // a `createdAt` (bulk operations land in the same millisecond).
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize,
    select: {
      id: true,
      organizationId: true,
      title: true,
      mainImage: true,
      mainImageExpiration: true,
      thumbnailImage: true,
      // Model cover image for assets with no image of their own
      ...ASSET_MODEL_IMAGE_SELECT,
      status: true,
      outOfServiceAt: true,
      outOfServiceReason: true,
      outOfServiceUntil: true,
      valuation: true,
      type: true,
      quantity: true,
      unitOfMeasure: true,
      createdAt: true,
      category: { select: { name: true } },
      assetLocations: {
        select: {
          location: { select: { name: true } },
        },
      },
      custody: {
        select: {
          custodian: { select: { name: true } },
        },
      },
      qrCodes: {
        take: 1,
        select: { id: true },
      },
    },
  });

  // Re-sign expired thumbnail signed URLs in place. No-op when fresh.
  const refreshedAssets = await refreshExpiredAssetImages(assets);

  return refreshedAssets.map((a) => ({
    id: a.id,
    assetId: a.id,
    assetName: a.title,
    thumbnailImage: a.thumbnailImage,
    mainImage: a.mainImage,
    assetModel: a.assetModel ?? null,
    category: a.category?.name || null,
    location: getPrimaryLocation(a)?.name || null,
    status: a.status,
    outOfServiceAt: a.outOfServiceAt,
    outOfServiceReason: a.outOfServiceReason,
    outOfServiceUntil: toOutOfServiceDateString(a.outOfServiceUntil),
    // `Asset.custody` is a `Custody[]` array (a quantity-tracked asset can
    // have several holders), so the first row names the custodian; assets
    // with no custody resolve to `null` through the optional chain.
    custodian: a.custody[0]?.custodian?.name
      ? stripNameSuffix(a.custody[0].custodian.name)
      : null,
    valuation: a.valuation,
    type: a.type,
    quantity: a.quantity,
    unitOfMeasure: a.unitOfMeasure,
    createdAt: a.createdAt,
    qrId: a.qrCodes[0]?.id || null,
  }));
}

/**
 * Headline KPIs for the inventory report.
 *
 * @param organizationId - The workspace
 * @param where - The rows' Prisma predicate, filters included
 * @param filterSql - The same filters as raw-SQL fragments over `"Asset"`,
 *   for the money sum Prisma cannot express (`value × quantity`)
 * @param currency - Workspace currency for the money KPI string
 */
async function computeInventoryKpis(
  organizationId: string,
  where: Prisma.AssetWhereInput,
  filterSql: Prisma.Sql[],
  currency: Currency
): Promise<ReportKpi[]> {
  // Defense-in-depth: enforce organizationId on every query even though
  // callers' `where` already includes it. Cheap to add, prevents an
  // accidental cross-org leak if the where-builder ever regresses.
  const scopedWhere: Prisma.AssetWhereInput = {
    AND: [where, { organizationId }],
  };

  // QT-aware: multiplies valuation × quantity so qty-tracked assets are not silently underreported.
  // Prisma's `aggregate({_sum})` cannot express the multiplication, so we drop
  // to `$queryRaw` with the SQL twin of the rows' filters. `"archivedAt" IS
  // NULL` is the raw-SQL twin of ACTIVE_INVENTORY_ASSET_FILTER, which
  // `scopedWhere` carries, so Total Value and Total Assets describe the same
  // assets.
  const whereSql = Prisma.join(
    [
      Prisma.sql`"organizationId" = ${organizationId}`,
      Prisma.sql`"archivedAt" IS NULL`,
      ...filterSql,
    ],
    " AND "
  );

  // Status counts under the display rule. groupBy cannot split on a nullable
  // timestamp, so one runs per side of `outOfServiceAt`. `archivedAt: null`
  // restates what `scopedWhere` already carries (active inventory).
  const countByStatus = (
    outOfServiceAt: Prisma.AssetWhereInput["outOfServiceAt"]
  ) =>
    db.asset
      .groupBy({
        by: ["status"],
        where: { AND: [scopedWhere, { outOfServiceAt }], archivedAt: null },
        _count: { id: true },
      })
      .then((groups) =>
        groups.map((g) => ({ status: g.status, count: g._count.id }))
      );

  const [totalAssets, totalValueRows, inService, outOfService] =
    await Promise.all([
      db.asset.count({ where: scopedWhere }),
      // Column is `value` (Asset.valuation is `@map("value")`). COALESCE
      // mirrors `getAssetTotalValue`. No `::bigint` cast, which would
      // truncate fractional totals.
      db.$queryRaw<{ total: number | null }[]>(
        Prisma.sql`
          SELECT COALESCE(SUM(COALESCE(value, 0) * COALESCE(quantity, 1)), 0) AS total
          FROM "Asset"
          WHERE ${whereSql}
        `
      ),
      countByStatus(null),
      countByStatus({ not: null }),
    ]);

  const statusCounts = partitionAssetStatusCounts({ inService, outOfService });
  const availableCount = statusCounts.AVAILABLE;
  const inCustodyCount = statusCounts.IN_CUSTODY;
  const outOfServiceCount = statusCounts.OUT_OF_SERVICE;
  const totalAssetValue = Number(totalValueRows[0]?.total ?? 0);

  return [
    {
      id: "total_assets",
      label: "Total Assets",
      value: totalAssets.toLocaleString(),
      rawValue: totalAssets,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "total_value",
      label: "Total Value",
      value:
        totalAssetValue > 0
          ? formatKpiCurrency(totalAssetValue, currency)
          : "—",
      rawValue: totalAssetValue,
      format: "currency",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "available_count",
      label: "Available",
      value: availableCount.toLocaleString(),
      rawValue: availableCount,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      id: "in_custody_count",
      label: "In Custody",
      value: inCustodyCount.toLocaleString(),
      rawValue: inCustodyCount,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
    {
      // Out-of-service assets nobody holds, taken out of Available, so the
      // status counts still sum to the total.
      id: "out_of_service_count",
      label: ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
      value: outOfServiceCount.toLocaleString(),
      rawValue: outOfServiceCount,
      format: "number",
      delta: null,
      deltaType: "neutral",
    },
  ];
}

// =============================================================================
// R9: Monthly Booking Trends Report
// =============================================================================

interface MonthlyBookingTrendsArgs {
  organizationId: string;
  timeframe: ResolvedTimeframe;
  /** Shared asset predicate: keeps bookings holding at least one matching asset. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Generate the Monthly Booking Trends report (R9).
 *
 * Time-series visualization of booking volume with month-over-month comparisons.
 *
 * @param args - Report parameters
 * @returns Complete report payload with chart data
 */
export async function monthlyBookingTrendsReport(
  args: MonthlyBookingTrendsArgs
): Promise<ReportPayload<MonthlyBookingTrendRow>> {
  const {
    organizationId,
    timeframe,
    assetFilter,
    page = 1,
    pageSize = 12,
  } = args;

  const startTime = performance.now();

  try {
    // Asset filters keep the bookings that hold at least one matching asset,
    // the same reading the top-booked reports give them.
    const narrowedAssetWhere =
      assetFilter && !assetFilter.isEmpty
        ? mergeAssetWhere({ organizationId }, assetFilter)
        : null;

    // Fetch all bookings created in the timeframe, limited to real bookings
    // (REAL_BOOKING_WHERE) so "Total Bookings" means the same thing it means
    // in the top-booked reports.
    const bookings = await db.booking.findMany({
      where: {
        organizationId,
        createdAt: {
          gte: timeframe.from,
          lte: timeframe.to,
        },
        ...REAL_BOOKING_WHERE,
        ...(narrowedAssetWhere && {
          bookingAssets: { some: { asset: narrowedAssetWhere } },
        }),
      },
      select: {
        id: true,
        createdAt: true,
        status: true,
        // Distinguishes checked-in archives (completed bookings) from
        // never-checked-out ones — see `isReturnedBooking`.
        archivedWithoutCheckin: true,
        // Pivot asset ids feed each month's unique-assets count. Under an
        // asset filter only the matching assets count: a booking with one
        // matching projector and nine cables adds one asset, not ten.
        bookingAssets: {
          select: { assetId: true },
          ...(narrowedAssetWhere && {
            where: { asset: narrowedAssetWhere },
          }),
        },
      },
    });

    // Group by month
    const monthlyData = new Map<
      string,
      {
        monthStart: Date;
        created: number;
        completed: number;
        assetIds: Set<string>;
      }
    >();

    for (const booking of bookings) {
      // Use UTC methods for consistent grouping regardless of server timezone
      const monthKey = `${booking.createdAt.getUTCFullYear()}-${String(
        booking.createdAt.getUTCMonth() + 1
      ).padStart(2, "0")}`;
      const monthStart = new Date(
        Date.UTC(
          booking.createdAt.getUTCFullYear(),
          booking.createdAt.getUTCMonth(),
          1
        )
      );

      if (!monthlyData.has(monthKey)) {
        monthlyData.set(monthKey, {
          monthStart,
          created: 0,
          completed: 0,
          assetIds: new Set(),
        });
      }

      const data = monthlyData.get(monthKey)!;
      data.created++;
      // Archive-aware: archiving rewrites status, so a checked-in archive
      // still counts as completed.
      if (isReturnedBooking(booking)) {
        data.completed++;
      }
      for (const ba of booking.bookingAssets) {
        data.assetIds.add(ba.assetId);
      }
    }

    // Convert to rows with MoM calculation
    const sortedMonths = Array.from(monthlyData.entries()).sort(
      (a, b) => a[1].monthStart.getTime() - b[1].monthStart.getTime()
    );

    const rows: MonthlyBookingTrendRow[] = sortedMonths.map(
      ([key, data], index) => {
        const prevMonth = index > 0 ? sortedMonths[index - 1][1] : null;
        const momChange =
          prevMonth && prevMonth.created > 0
            ? Math.round(
                ((data.created - prevMonth.created) / prevMonth.created) * 100
              )
            : null;

        return {
          id: key,
          // why: kept ISO/English on purpose — chart-axis month label stays
          // in English for consistent report visuals; not driven by the
          // user's display date-format preference.
          month: data.monthStart.toLocaleDateString("en-US", {
            month: "short",
            year: "numeric",
            timeZone: "UTC", // Match UTC-based grouping
          }),
          monthStart: data.monthStart,
          bookingsCreated: data.created,
          bookingsCompleted: data.completed,
          uniqueAssetsBooked: data.assetIds.size,
          momChange,
        };
      }
    );

    // Calculate KPIs
    const totalBookings = bookings.length;
    const avgMonthly =
      rows.length > 0 ? Math.round(totalBookings / rows.length) : 0;
    // Guard against empty rows - reduce with rows[0] crashes when array is empty
    const peakMonth =
      rows.length > 0
        ? rows.reduce((max, r) =>
            r.bookingsCreated > max.bookingsCreated ? r : max
          )
        : undefined;

    // Trend calculation: compare last two months
    const lastTwoMonths = rows.slice(-2);
    let trendDirection: "up" | "down" | "stable" = "stable";
    let trendChange = 0;
    let trendPrevMonth = "";
    let trendCurrMonth = "";
    let trendPrevValue = 0;
    let trendCurrValue = 0;

    if (lastTwoMonths.length === 2) {
      trendPrevMonth = lastTwoMonths[0].month;
      trendCurrMonth = lastTwoMonths[1].month;
      trendPrevValue = lastTwoMonths[0].bookingsCreated;
      trendCurrValue = lastTwoMonths[1].bookingsCreated;
      trendChange = trendCurrValue - trendPrevValue;
      trendDirection =
        trendChange > 0 ? "up" : trendChange < 0 ? "down" : "stable";
    }

    const kpis: ReportKpi[] = [
      {
        id: "total_bookings",
        label: "Total Bookings",
        value: totalBookings.toLocaleString(),
        rawValue: totalBookings,
        format: "number",
        delta: null,
        deltaType: "neutral",
      },
      {
        id: "avg_monthly_bookings",
        label: "Avg. Monthly",
        value: avgMonthly.toLocaleString(),
        rawValue: avgMonthly,
        format: "number",
        delta: null,
        deltaType: "neutral",
      },
      {
        id: "peak_month",
        label: "Peak Month",
        value: peakMonth?.month || "—",
        rawValue: peakMonth?.bookingsCreated || 0,
        format: "number",
        delta: null,
        deltaType: "neutral",
      },
      {
        id: "trend_direction",
        label: "Trend",
        value:
          trendDirection === "up"
            ? "Increasing"
            : trendDirection === "down"
            ? "Decreasing"
            : "Stable",
        rawValue:
          trendDirection === "up" ? 1 : trendDirection === "down" ? -1 : 0,
        format: "number",
        // Include the actual change as delta for context
        delta: trendChange !== 0 ? String(trendChange) : null,
        deltaType:
          trendDirection === "up"
            ? "positive"
            : trendDirection === "down"
            ? "negative"
            : "neutral",
        // Add metadata for tooltip (stored in description field)
        description:
          lastTwoMonths.length === 2
            ? `${trendCurrMonth}: ${trendCurrValue} vs ${trendPrevMonth}: ${trendPrevValue}`
            : undefined,
      },
    ];

    // Build chart series
    // Order: Completed first (green), Created second (blue) - matches legend display order
    const chartSeries: ChartSeries[] = [
      {
        id: "bookings_completed",
        name: "Bookings Completed",
        data: rows.map((r) => ({
          date: r.month,
          value: r.bookingsCompleted,
          label: r.month,
        })),
        color: "#22c55e",
      },
      {
        id: "bookings_created",
        name: "Bookings Created",
        data: rows.map((r) => ({
          date: r.month,
          value: r.bookingsCreated,
          label: r.month,
        })),
        color: "#3b82f6",
      },
    ];

    const computedMs = Math.round(performance.now() - startTime);

    return {
      report: {
        id: "monthly-booking-trends",
        title: "Monthly Booking Trends",
        description:
          "Booking volume trends over time with month-over-month comparisons.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows: rows.slice((page - 1) * pageSize, page * pageSize),
      chartSeries,
      computedMs,
      totalRows: rows.length,
      page,
      pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Monthly Booking Trends report",
      additionalData: { organizationId },
    });
  }
}

// =============================================================================
// R8: Asset Utilization Report
// =============================================================================

interface AssetUtilizationArgs {
  organizationId: string;
  timeframe: ResolvedTimeframe;
  /** Shared asset predicate from the report filter bar. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
}

/**
 * Total covered milliseconds of a set of `[start, end]` intervals, counting
 * overlapping stretches once (union, not sum). Empty and inverted intervals
 * contribute nothing.
 */
function sumMergedIntervalsMs(
  intervals: Array<{ start: number; end: number }>
): number {
  const sorted = intervals
    .filter((interval) => interval.end > interval.start)
    .sort((a, b) => a.start - b.start);

  let coveredMs = 0;
  let currentStart: number | null = null;
  let currentEnd = 0;

  for (const interval of sorted) {
    if (currentStart === null || interval.start > currentEnd) {
      // Disjoint from the running stretch: bank it and start a new one.
      if (currentStart !== null) coveredMs += currentEnd - currentStart;
      currentStart = interval.start;
      currentEnd = interval.end;
    } else if (interval.end > currentEnd) {
      // Overlaps/touches the running stretch: extend it.
      currentEnd = interval.end;
    }
  }
  if (currentStart !== null) coveredMs += currentEnd - currentStart;

  return coveredMs;
}

/**
 * Represents a booking slice associated with a quantity-tracked asset pool.
 * `quantity` specifies how many units were booked in this slice (defaults to 1 if omitted/null).
 */
export interface QuantityBookingSlice {
  quantity?: number | null;
  booking: {
    id: string;
    from: Date | null;
    to: Date | null;
  };
}

/**
 * One stock change from the pool's ledger, used to rebuild its stock over time.
 * Callers pass only rows that change the pool total: no `MOVE` or
 * `OPENING_BALANCE` rows, and no zero changes.
 */
export interface QuantityLedgerRow {
  createdAt: Date;
  stockChange: number;
}

/**
 * The pool's stock history, split around the report period.
 *
 * Both parts are needed to rebuild the stock at the period start from the live
 * quantity: the live quantity includes every change up to now, so changes after
 * the period must be subtracted too, not only the ones inside it.
 */
export interface QuantityUtilizationLedger {
  /** Stock changes strictly inside `(windowStart, windowEnd)`, oldest first. */
  inPeriodLogs?: QuantityLedgerRow[];
  /** Net stock change of every row at or after `windowEnd`. */
  postPeriodStockChange?: number;
}

/**
 * Arguments for the pure quantity-tracked utilization calculation.
 * @property windowStart - Millisecond epoch timestamp for the period start.
 * @property windowEnd - Millisecond epoch timestamp for the period end.
 * @property liveQuantity - Current live stock of the asset pool.
 * @property slices - Booking slices clamped and swept over the timeline.
 * @property ledger - Stock changes inside the period and the net change after it.
 */
export interface ComputeQuantityUtilizationArgs {
  windowStart: number;
  windowEnd: number;
  liveQuantity: number | null | undefined;
  slices: QuantityBookingSlice[];
  ledger?: QuantityUtilizationLedger;
}

/**
 * Output metrics computed for a quantity-tracked asset pool.
 */
export interface QuantityUtilizationResult {
  daysInUse: number;
  utilizationRate: number;
  bookingCount: number;
}

/**
 * Pure helper to compute daysInUse and utilizationRate for quantity-tracked assets.
 * Reconstructs historical capacity from the stock ledger and sweeps timeline
 * alongside clamped bookings, capping instantaneous usage at capacity.
 */
export function computeQuantityUtilization({
  windowStart,
  windowEnd,
  liveQuantity,
  slices,
  ledger,
}: ComputeQuantityUtilizationArgs): QuantityUtilizationResult {
  const dayMs = 1000 * 60 * 60 * 24;
  const liveQty =
    typeof liveQuantity === "number" ? Math.max(0, liveQuantity) : 0;

  const bookingQuantities = new Map<
    string,
    { start: number; end: number; quantity: number }
  >();
  const bookingIds = new Set<string>();

  for (const ba of slices) {
    const booking = ba.booking;
    if (!booking.from || !booking.to) continue;
    bookingIds.add(booking.id);

    const start = Math.max(booking.from.getTime(), windowStart);
    const end = Math.min(booking.to.getTime(), windowEnd);
    if (end <= start) continue;

    const sliceQty = ba.quantity ?? 1;
    const existing = bookingQuantities.get(booking.id);
    if (existing) {
      existing.quantity += sliceQty;
    } else {
      bookingQuantities.set(booking.id, {
        start,
        end,
        quantity: sliceQty,
      });
    }
  }

  const inPeriodLogs = ledger?.inPeriodLogs ?? [];
  const postPeriodStockChange = ledger?.postPeriodStockChange ?? 0;

  let totalUnitMsAvailable = 0;
  let totalUnitMsInUse = 0;

  if (windowEnd > windowStart) {
    let capacityAtStart = liveQty - postPeriodStockChange;
    const events: Array<{
      time: number;
      bookingDelta: number;
      capacityDelta: number;
    }> = [
      { time: windowStart, bookingDelta: 0, capacityDelta: 0 },
      { time: windowEnd, bookingDelta: 0, capacityDelta: 0 },
    ];

    for (const log of inPeriodLogs) {
      const delta = log.stockChange;
      const logTime = log.createdAt.getTime();
      capacityAtStart -= delta;
      events.push({
        time: logTime,
        bookingDelta: 0,
        capacityDelta: delta,
      });
    }

    for (const { start, end, quantity } of bookingQuantities.values()) {
      if (quantity <= 0) continue;
      events.push({
        time: start,
        bookingDelta: quantity,
        capacityDelta: 0,
      });
      events.push({
        time: end,
        bookingDelta: -quantity,
        capacityDelta: 0,
      });
    }

    events.sort((a, b) => a.time - b.time);

    let currentCapacity = capacityAtStart;
    let activeUnits = 0;
    let prevTime = windowStart;
    for (const ev of events) {
      if (ev.time > prevTime) {
        const dt = ev.time - prevTime;
        const effectiveCapacity = Math.max(0, currentCapacity);
        totalUnitMsAvailable += dt * effectiveCapacity;
        if (activeUnits > 0 && effectiveCapacity > 0) {
          totalUnitMsInUse += dt * Math.min(activeUnits, effectiveCapacity);
        }
        prevTime = ev.time;
      }
      activeUnits += ev.bookingDelta;
      currentCapacity += ev.capacityDelta;
    }
  }

  const daysInUse = Math.ceil(
    sumMergedIntervalsMs([...bookingQuantities.values()]) / dayMs
  );

  // The rate divides exact unit-time, with no rounding to whole days first:
  // rounding both sides up to unit-days hides how many units a short booking
  // took (1 unit and 14 units booked for an hour would both read as one
  // unit-day). In-use time is capped at stock on every step of the sweep, so
  // the rate stays within 0-100.
  const utilizationRate =
    totalUnitMsAvailable > 0
      ? Math.round((totalUnitMsInUse / totalUnitMsAvailable) * 100)
      : 0;

  return {
    daysInUse,
    utilizationRate,
    bookingCount: bookingIds.size,
  };
}

/**
 * Generate the Asset Utilization report (R8).
 *
 * Measures how effectively assets are being used based on booking time.
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function assetUtilizationReport(
  args: AssetUtilizationArgs
): Promise<ReportPayload<AssetUtilizationRow>> {
  const {
    organizationId,
    timeframe,
    assetFilter,
    page = 1,
    pageSize = 50,
  } = args;

  const startTime = performance.now();

  try {
    // Build asset where clause
    const assetWhere = mergeAssetWhere({ organizationId }, assetFilter);

    // Calculate total days in period (clamped to >= 0 for reversed custom ranges)
    const totalDays = Math.max(
      0,
      Math.ceil(
        (timeframe.to.getTime() - timeframe.from.getTime()) /
          (1000 * 60 * 60 * 24)
      )
    );

    // Fetch assets with their bookings in the timeframe — Phase 3a:
    // walk the BookingAsset pivot. Filter pivot rows by their related
    // booking's date window so utilization only counts in-window
    // bookings, and by status so only bookings representing real usage
    // count — a DRAFT booking is a plan and a CANCELLED one never
    // happened (same exclusion as the top-booked reports). `mainImage`,
    // `mainImageExpiration`, `organizationId` are selected so we can pipe
    // assets through `refreshExpiredAssetImages` below without an extra
    // round-trip.
    const assets = await db.asset.findMany({
      where: assetWhere,
      select: {
        id: true,
        organizationId: true,
        title: true,
        mainImage: true,
        mainImageExpiration: true,
        thumbnailImage: true,
        // Model cover image for assets with no image of their own
        ...ASSET_MODEL_IMAGE_SELECT,
        valuation: true,
        type: true,
        quantity: true,
        unitOfMeasure: true,
        category: { select: { name: true } },
        assetLocations: {
          select: {
            location: { select: { name: true } },
          },
        },
        bookingAssets: {
          where: {
            booking: {
              from: { lte: timeframe.to },
              to: { gte: timeframe.from },
              ...REAL_BOOKING_WHERE,
            },
          },
          select: {
            quantity: true,
            booking: {
              select: {
                id: true,
                from: true,
                to: true,
              },
            },
          },
        },
      },
    });

    const quantityAssets = assets.filter((a) => a.type === "QUANTITY_TRACKED");
    const quantityAssetIds = quantityAssets.map((a) => a.id);

    const inPeriodLogsByAssetId = new Map<string, QuantityLedgerRow[]>();
    const postPeriodStockChangeByAssetId = new Map<string, number>();

    if (quantityAssetIds.length > 0) {
      const [inPeriodLogs, postPeriodSums] = await Promise.all([
        db.consumptionLog.findMany({
          where: {
            assetId: { in: quantityAssetIds },
            createdAt: {
              gt: timeframe.from,
              lt: timeframe.to,
            },
            stockChange: { not: 0 },
            category: { notIn: [MOVE_CATEGORY, OPENING_BALANCE_CATEGORY] },
          },
          select: {
            assetId: true,
            createdAt: true,
            stockChange: true,
          },
          orderBy: { createdAt: "asc" },
        }),
        db.consumptionLog.groupBy({
          by: ["assetId"],
          where: {
            assetId: { in: quantityAssetIds },
            createdAt: { gte: timeframe.to },
            stockChange: { not: 0 },
            category: { notIn: [MOVE_CATEGORY, OPENING_BALANCE_CATEGORY] },
          },
          _sum: {
            stockChange: true,
          },
        }),
      ]);

      for (const log of inPeriodLogs) {
        if (typeof log.stockChange !== "number") continue;
        const row: QuantityLedgerRow = {
          createdAt: log.createdAt,
          stockChange: log.stockChange,
        };
        const list = inPeriodLogsByAssetId.get(log.assetId);
        if (list) {
          list.push(row);
        } else {
          inPeriodLogsByAssetId.set(log.assetId, [row]);
        }
      }

      for (const group of postPeriodSums) {
        postPeriodStockChangeByAssetId.set(
          group.assetId,
          group._sum.stockChange ?? 0
        );
      }
    }

    // Index raw assets by id so we can refresh only the paginated subset
    // below; saves work for large workspaces with many idle assets.
    const rawAssetsById = new Map(assets.map((a) => [a.id, a]));

    // Calculate utilization for each asset
    const rows: AssetUtilizationRow[] = assets.map((asset) => {
      let daysInUse: number;
      let utilizationRate: number;
      let bookingCount: number;

      if (asset.type === "QUANTITY_TRACKED") {
        const res = computeQuantityUtilization({
          windowStart: timeframe.from.getTime(),
          windowEnd: timeframe.to.getTime(),
          liveQuantity: asset.quantity,
          slices: asset.bookingAssets,
          ledger: {
            inPeriodLogs: inPeriodLogsByAssetId.get(asset.id) ?? [],
            postPeriodStockChange:
              postPeriodStockChangeByAssetId.get(asset.id) ?? 0,
          },
        });
        daysInUse = res.daysInUse;
        utilizationRate = res.utilizationRate;
        bookingCount = res.bookingCount;
      } else {
        const bookingIds = new Set<string>();
        const inUseIntervals: Array<{ start: number; end: number }> = [];

        for (const ba of asset.bookingAssets) {
          const booking = ba.booking;
          if (!booking.from || !booking.to) continue;
          if (bookingIds.has(booking.id)) continue;
          bookingIds.add(booking.id);

          inUseIntervals.push({
            start: Math.max(booking.from.getTime(), timeframe.from.getTime()),
            end: Math.min(booking.to.getTime(), timeframe.to.getTime()),
          });
        }

        daysInUse = Math.ceil(
          sumMergedIntervalsMs(inUseIntervals) / (1000 * 60 * 60 * 24)
        );

        utilizationRate =
          totalDays > 0 ? Math.round((daysInUse / totalDays) * 100) : 0;
        bookingCount = bookingIds.size;
      }

      return {
        id: asset.id,
        assetId: asset.id,
        assetName: asset.title,
        thumbnailImage: asset.thumbnailImage,
        mainImage: asset.mainImage,
        assetModel: asset.assetModel ?? null,
        category: asset.category?.name || null,
        location: getPrimaryLocation(asset)?.name || null,
        totalDays,
        daysInUse,
        utilizationRate,
        bookingCount,
        valuation: asset.valuation,
        type: asset.type,
        quantity: asset.quantity,
        unitOfMeasure: asset.unitOfMeasure,
      };
    });

    // Sort by utilization rate descending
    rows.sort((a, b) => b.utilizationRate - a.utilizationRate);

    // Calculate KPIs
    const avgUtilization =
      rows.length > 0
        ? Math.round(
            rows.reduce((sum, r) => sum + r.utilizationRate, 0) / rows.length
          )
        : 0;
    const highlyUtilized = rows.filter((r) => r.utilizationRate >= 70).length;
    const underutilized = rows.filter((r) => r.utilizationRate < 30).length;
    const totalBookingDays = rows.reduce((sum, r) => sum + r.daysInUse, 0);

    const kpis: ReportKpi[] = [
      {
        id: "avg_utilization",
        label: "Avg. Utilization",
        value: `${avgUtilization}%`,
        rawValue: avgUtilization,
        format: "percent",
        delta: null,
        deltaType:
          avgUtilization >= 50
            ? "positive"
            : avgUtilization >= 30
            ? "neutral"
            : "negative",
      },
      {
        id: "highly_utilized_count",
        label: "Highly Utilized (>70%)",
        value: highlyUtilized.toLocaleString(),
        rawValue: highlyUtilized,
        format: "number",
        delta: null,
        deltaType: "positive",
      },
      {
        id: "underutilized_count",
        label: "Underutilized (<30%)",
        value: underutilized.toLocaleString(),
        rawValue: underutilized,
        format: "number",
        delta: null,
        deltaType: underutilized > 0 ? "negative" : "neutral",
      },
      {
        id: "total_booking_days",
        label: "Total Booking Days",
        value: totalBookingDays.toLocaleString(),
        rawValue: totalBookingDays,
        format: "number",
        delta: null,
        deltaType: "neutral",
      },
    ];

    // Re-sign expired thumbnails on just the page slice we're returning,
    // not the full pre-pagination set. Look the raw assets back up by id
    // (we saved them in `rawAssetsById` above) so the refresh helper has
    // the `mainImage` / `mainImageExpiration` fields it needs.
    const pageRows = rows.slice((page - 1) * pageSize, page * pageSize);
    const pageAssets = pageRows
      .map((r) => rawAssetsById.get(r.assetId))
      .filter((a): a is NonNullable<typeof a> => a !== undefined);
    const refreshedPageAssets = await refreshExpiredAssetImages(pageAssets);
    const refreshedThumbnailByAssetId = new Map(
      refreshedPageAssets.map((a) => [a.id, a.thumbnailImage])
    );
    // See the note in the custody-snapshot builder.
    const refreshedMainImageByAssetId = new Map(
      refreshedPageAssets.map((a) => [a.id, a.mainImage])
    );
    const pagedRows = pageRows.map((r) => ({
      ...r,
      thumbnailImage:
        refreshedThumbnailByAssetId.get(r.assetId) ?? r.thumbnailImage,
      mainImage: refreshedMainImageByAssetId.get(r.assetId) ?? r.mainImage,
    }));

    const computedMs = Math.round(performance.now() - startTime);

    return {
      report: {
        id: "asset-utilization",
        title: "Asset Utilization",
        description:
          "Measure how effectively assets are being used based on booking time.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows: pagedRows,
      computedMs,
      totalRows: rows.length,
      page,
      pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Asset Utilization report",
      additionalData: { organizationId },
    });
  }
}

// =============================================================================
// R7: Asset Activity Summary Report
// =============================================================================

interface AssetActivityArgs {
  organizationId: string;
  timeframe: ResolvedTimeframe;
  assetId?: string;
  /** Shared asset predicate; narrows events to the matching assets. */
  assetFilter?: ReportAssetFilter;
  page?: number;
  pageSize?: number;
  /**
   * Read every event in the timeframe instead of one page, for the CSV
   * export: in batches of {@link ACTIVITY_EXPORT_BATCH_SIZE}, up to
   * {@link ACTIVITY_EXPORT_MAX_ROWS}, without re-signing thumbnails. Ignores
   * `page` and `pageSize`.
   */
  allRows?: boolean;
}

/**
 * Generate the Asset Activity Summary report (R7).
 *
 * Comprehensive activity history for assets including notes and custody changes.
 *
 * @param args - Report parameters
 * @returns Complete report payload
 */
export async function assetActivityReport(
  args: AssetActivityArgs
): Promise<ReportPayload<AssetActivityRow>> {
  const {
    organizationId,
    timeframe,
    assetId,
    assetFilter,
    page = 1,
    pageSize = 50,
    allRows = false,
  } = args;

  const startTime = performance.now();

  try {
    // Asset-related actions we care about
    const assetActions: ActivityAction[] = [
      "ASSET_CREATED",
      "ASSET_NAME_CHANGED",
      "ASSET_DESCRIPTION_CHANGED",
      "ASSET_CATEGORY_CHANGED",
      "ASSET_MODEL_CHANGED",
      "ASSET_LOCATION_CHANGED",
      "ASSET_STATUS_CHANGED",
      "ASSET_VALUATION_CHANGED",
      "ASSET_QUANTITY_CHANGED",
      "ASSET_MIN_QUANTITY_CHANGED",
      "ASSET_TAGS_CHANGED",
      "ASSET_CUSTOM_FIELD_CHANGED",
      "ASSET_AVAILABLE_TO_BOOK_CHANGED",
      "CUSTODY_ASSIGNED",
      "CUSTODY_RELEASED",
      "BOOKING_CHECKED_OUT",
      "BOOKING_CHECKED_IN",
      // A scanned or selected batch records its own departures and returns;
      // the full check-out and check-in record only the rest.
      "BOOKING_PARTIAL_CHECKOUT",
      "BOOKING_PARTIAL_CHECKIN",
      "ASSET_ARCHIVED",
      "ASSET_UNARCHIVED",
      "ASSET_OUT_OF_SERVICE",
      "ASSET_BACK_IN_SERVICE",
    ];

    // An export ends when it starts: a range ending later today would
    // otherwise count events the batches never reach, and the file would not
    // match its own count.
    const readTimeframe = allRows
      ? {
          ...timeframe,
          to: new Date(Math.min(timeframe.to.getTime(), Date.now())),
        }
      : timeframe;

    /**
     * Reads one page of events, with as much of the summary as `summary` asks.
     * Export batches pass `after`, the last event already read.
     */
    const readEvents = (
      pageNumber: number,
      size: number,
      summary: SummaryNeed,
      after?: ActivityEventCursor
    ) => {
      const query = {
        organizationId,
        timeframe: readTimeframe,
        actions: assetActions,
        assetId,
        page: pageNumber,
        pageSize: size,
        summary,
        after,
      };
      return assetFilter && !assetFilter.isEmpty
        ? fetchFilteredActivityEvents({ ...query, assetFilter })
        : fetchActivityEvents(query);
    };

    /** The asset fields every row reads, on the page and in a file. */
    const rowAssetSelect = {
      id: true,
      title: true,
      unitOfMeasure: true,
    } as const satisfies Prisma.AssetSelect;

    /**
     * Assets for the page: the row fields plus images, re-signed when expired.
     * `organizationId` and `mainImageExpiration` feed the re-signing.
     */
    const readPageAssets = async (assetIds: string[]) =>
      (
        await refreshExpiredAssetImages(
          await db.asset.findMany({
            // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: Activity is a history report; events on archived assets still render their asset
            where: { id: { in: assetIds }, organizationId },
            select: {
              ...rowAssetSelect,
              organizationId: true,
              mainImage: true,
              mainImageExpiration: true,
              thumbnailImage: true,
              // Model cover image for assets with no image of their own
              ...ASSET_MODEL_IMAGE_SELECT,
            },
          })
        )
      ).map((asset) => ({
        ...asset,
        // The page has no SAM ID or QR code column; only a file writes them.
        sequentialId: null,
        qrCodes: [] as { id: string }[],
      }));

    /**
     * Assets for a file: only the fields it writes, including SAM ID and the
     * first QR code in the order every other surface shows them. Image URLs
     * run to hundreds of characters each, and an export holds up to
     * {@link ACTIVITY_EXPORT_MAX_ROWS} rows, so it never reads them.
     */
    const readExportAssets = async (assetIds: string[]) => {
      const assets = await db.asset.findMany({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: Activity is a history report; events on archived assets still name their asset
        where: { id: { in: assetIds }, organizationId },
        select: {
          ...rowAssetSelect,
          // The shared code fragment's SAM ID and QR parts, without its
          // barcode list, which a file never writes.
          sequentialId: ASSET_CODE_RESOLUTION_SELECT.sequentialId,
          qrCodes: ASSET_CODE_RESOLUTION_SELECT.qrCodes,
        },
      });
      return assets.map((asset) => ({
        ...asset,
        mainImage: null,
        thumbnailImage: null,
        assetModel: null,
      }));
    };

    /** Names loaded by earlier export batches, so each is read only once. */
    let knownNames: ReferenceNames | undefined;

    /** Turns a batch of events into rows. */
    const toRows = async (
      events: ActivityEventRecord[]
    ): Promise<AssetActivityRow[]> => {
      const assetIds = [
        ...new Set(events.map((e) => e.assetId).filter(Boolean)),
      ] as string[];
      const [assets, referenceNames] = await Promise.all([
        allRows ? readExportAssets(assetIds) : readPageAssets(assetIds),
        loadReferenceNames(organizationId, events, knownNames),
      ]);
      const assetMap = new Map(assets.map((a) => [a.id, a]));
      knownNames = referenceNames;

      return events.map((event) => {
        const asset = event.assetId ? assetMap.get(event.assetId) : null;
        const actorSnapshot = event.actorSnapshot as UserNameFields | null;
        const { description, changedFrom, changedTo } =
          buildActivityDescription(event, referenceNames, asset?.unitOfMeasure);

        return {
          id: event.id,
          assetId: event.assetId || "",
          samId: asset?.sequentialId ?? null,
          qrId: asset?.qrCodes[0]?.id ?? null,
          assetName: asset?.title || "Unknown Asset",
          thumbnailImage: asset?.thumbnailImage || null,
          mainImage: asset?.mainImage || null,
          assetModel: asset?.assetModel ?? null,
          activityType: mapActionToActivityType(event.action),
          description,
          // Only a file shows the two sides; the page shows the sentence.
          changedFrom: allRows ? changedFrom : null,
          changedTo: allRows ? changedTo : null,
          occurredAt: event.occurredAt,
          performedBy: actorSnapshot
            ? stripNameSuffix(resolveUserDisplayName(actorSnapshot))
            : null,
          context: null,
        };
      });
    };

    const batchSize = allRows
      ? Math.min(ACTIVITY_EXPORT_BATCH_SIZE, ACTIVITY_EXPORT_MAX_ROWS)
      : pageSize;
    // A file needs only the total, for its row-count note; the page needs
    // everything its KPIs show.
    const first = await readEvents(
      allRows ? 1 : page,
      batchSize,
      allRows ? "count" : "full"
    );
    const { totalCount, actionCounts, mostActive } =
      first.summary ?? NO_ACTIVITY_SUMMARY;
    const rows = await toRows(first.events);

    // The export reads on until a short batch ends the timeframe. Each batch
    // starts after the last event read rather than at an offset, so an asset
    // that joins or leaves the filter mid-export cannot repeat or skip rows
    // of other assets.
    let batch = first.events;
    // Each read asks for at most the rows left under the ceiling, so the file
    // never passes ACTIVITY_EXPORT_MAX_ROWS whatever the two constants are.
    let requested = batchSize;
    while (
      allRows &&
      batch.length === requested &&
      rows.length < ACTIVITY_EXPORT_MAX_ROWS
    ) {
      const last = batch[batch.length - 1];
      requested = Math.min(
        ACTIVITY_EXPORT_BATCH_SIZE,
        ACTIVITY_EXPORT_MAX_ROWS - rows.length
      );
      batch = (
        await readEvents(1, requested, "none", {
          occurredAt: last.occurredAt,
          id: last.id,
        })
      ).events;
      rows.push(...(await toRows(batch)));
    }

    const custodyChanges =
      (actionCounts.get("CUSTODY_ASSIGNED") || 0) +
      (actionCounts.get("CUSTODY_RELEASED") || 0);
    const bookingActivities =
      (actionCounts.get("BOOKING_CHECKED_OUT") || 0) +
      (actionCounts.get("BOOKING_CHECKED_IN") || 0) +
      (actionCounts.get("BOOKING_PARTIAL_CHECKOUT") || 0) +
      (actionCounts.get("BOOKING_PARTIAL_CHECKIN") || 0);

    let mostActiveName = "—";
    if (mostActive) {
      const mostActiveAsset = await db.asset.findFirst({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: Activity is a history report; the most active asset may be archived since
        where: { id: mostActive.assetId, organizationId },
        select: { title: true },
      });
      mostActiveName = mostActiveAsset?.title || "—";
    }

    const kpis: ReportKpi[] = [
      {
        id: "total_activities",
        label: "Total Activities",
        value: totalCount.toLocaleString(),
        rawValue: totalCount,
        format: "number",
        delta: null,
        deltaType: "neutral",
      },
      {
        id: "custody_changes",
        label: "Custody Changes",
        value: custodyChanges.toLocaleString(),
        rawValue: custodyChanges,
        format: "number",
        delta: null,
        deltaType: "neutral",
      },
      {
        id: "booking_activities",
        label: "Booking Activities",
        value: bookingActivities.toLocaleString(),
        rawValue: bookingActivities,
        format: "number",
        delta: null,
        deltaType: "neutral",
      },
      {
        id: "most_active_asset",
        label: "Most Active",
        value: mostActiveName,
        rawValue: mostActive?.count ?? 0,
        format: "number",
        delta: null,
        deltaType: "neutral",
      },
    ];

    // `toRows` re-signs thumbnails as it builds page rows, so they need no
    // separate refresh here. Export rows keep whatever URL is stored.
    const computedMs = Math.round(performance.now() - startTime);

    return {
      report: {
        id: "asset-activity",
        title: "Asset Activity Summary",
        description: "Comprehensive activity history for assets.",
      },
      filters: {
        timeframe,
        filters: [],
      },
      kpis,
      rows,
      computedMs,
      totalRows: totalCount,
      page: allRows ? 1 : page,
      pageSize: allRows ? rows.length : pageSize,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label: "Report",
      message: "Failed to generate Asset Activity Summary report",
      additionalData: { organizationId },
    });
  }
}

/**
 * Events read per query while building an export. Each batch's asset and
 * name lookups pass at most this many ids, well under Postgres' bind limit.
 */
const ACTIVITY_EXPORT_BATCH_SIZE = 5000;

/**
 * Most rows one Activity Summary export writes: about three times the busiest
 * workspace's whole history. The export holds every row and the CSV text in
 * memory at once (about 220 MB at this ceiling when a tenth of the rows are
 * long description edits), so raise it only after timing it. A file that
 * reaches it says so in its last line.
 */
export const ACTIVITY_EXPORT_MAX_ROWS = 100_000;

/** Arguments shared by the two Asset Activity event readers. */
interface ActivityEventQueryArgs {
  organizationId: string;
  timeframe: ResolvedTimeframe;
  actions: ActivityAction[];
  /** One asset chosen in the URL; otherwise every asset's events. */
  assetId: string | undefined;
  page: number;
  pageSize: number;
  /**
   * What to count across every page: nothing, the total only (an export), or
   * everything the KPIs read (the page).
   */
  summary: SummaryNeed;
  /** Read the page that follows this event in report order; ignores `page`. */
  after?: ActivityEventCursor;
}

/** An event's place in report order (`occurredAt` desc, then `id` asc). */
interface ActivityEventCursor {
  occurredAt: Date;
  id: string;
}

type ActivityEventRecord = Prisma.ActivityEventGetPayload<object>;

/** Counts across every page of the timeframe, which the KPIs read. */
interface ActivitySummary {
  totalCount: number;
  /** Event count per action across every page. */
  actionCounts: Map<ActivityAction, number>;
  /** The asset with the most events, or `null` when there are none. */
  mostActive: { assetId: string; count: number } | null;
}

/** How much of the timeframe's summary a read needs. */
type SummaryNeed = "none" | "count" | "full";

/** One page of Asset Activity events, with the summary when asked for. */
interface ActivityEventPage {
  events: ActivityEventRecord[];
  summary: ActivitySummary | null;
}

const NO_ACTIVITY_SUMMARY: ActivitySummary = {
  totalCount: 0,
  actionCounts: new Map(),
  mostActive: null,
};

/**
 * Reads one page of asset events, unfiltered by asset attributes, through
 * Prisma.
 */
async function fetchActivityEvents({
  organizationId,
  timeframe,
  actions,
  assetId,
  page,
  pageSize,
  summary: summaryNeed,
  after,
}: ActivityEventQueryArgs): Promise<ActivityEventPage> {
  const where: Prisma.ActivityEventWhereInput = {
    organizationId,
    occurredAt: { gte: timeframe.from, lte: timeframe.to },
    action: { in: actions },
    assetId: assetId ? assetId : { not: null },
  };

  const readSummary = async (): Promise<ActivitySummary> => {
    if (summaryNeed === "count") {
      return {
        ...NO_ACTIVITY_SUMMARY,
        totalCount: await db.activityEvent.count({ where }),
      };
    }
    const [totalCount, byAction, byAsset] = await Promise.all([
      db.activityEvent.count({ where }),
      db.activityEvent.groupBy({
        by: ["action"],
        where,
        _count: { id: true },
      }),
      db.activityEvent.groupBy({
        by: ["assetId"],
        where,
        _count: { id: true },
        orderBy: { _count: { id: "desc" } },
        take: 1,
      }),
    ]);
    const top = byAsset[0];
    return {
      totalCount,
      actionCounts: new Map(byAction.map((g) => [g.action, g._count.id])),
      mostActive: top?.assetId
        ? { assetId: top.assetId, count: top._count.id }
        : null,
    };
  };

  const [events, summary] = await Promise.all([
    db.activityEvent.findMany({
      where: after
        ? {
            AND: [
              where,
              // The plain bound lets the (organizationId, occurredAt) index
              // start at the cursor; the OR settles same-instant events.
              { occurredAt: { lte: after.occurredAt } },
              {
                OR: [
                  { occurredAt: { lt: after.occurredAt } },
                  { occurredAt: after.occurredAt, id: { gt: after.id } },
                ],
              },
            ],
          }
        : where,
      // `id` tiebreaker keeps paging deterministic for events sharing an
      // `occurredAt` (bulk mutations emit same-instant events).
      orderBy: [{ occurredAt: "desc" }, { id: "asc" }],
      skip: after ? 0 : (page - 1) * pageSize,
      take: pageSize,
    }),
    summaryNeed === "none" ? null : readSummary(),
  ]);

  return { events, summary };
}

/**
 * Reads one page of asset events for the assets matching the filter bar.
 *
 * Events carry an asset id but no relation to filter through, and the
 * matching assets can number in the tens of thousands, so they are never
 * loaded as an id list: the asset predicate's SQL form runs as a subquery.
 * Only the page's own event ids (at most `pageSize`) go back through Prisma.
 */
async function fetchFilteredActivityEvents({
  organizationId,
  timeframe,
  actions,
  assetId,
  assetFilter,
  page,
  pageSize,
  summary: summaryNeed,
  after,
}: ActivityEventQueryArgs & {
  assetFilter: ReportAssetFilter;
}): Promise<ActivityEventPage> {
  // Activity is a history report: archived assets keep their events, so the
  // subquery does not exclude them.
  const assetWhereSql = Prisma.join(
    [Prisma.sql`"organizationId" = ${organizationId}`, ...assetFilter.sql],
    " AND "
  );
  const eventWhereSql = Prisma.sql`
    e."organizationId" = ${organizationId}
    AND e."occurredAt" >= ${timeframe.from}
    AND e."occurredAt" <= ${timeframe.to}
    AND e.action::text = ANY(${actions})
    AND e."assetId" IN (SELECT id FROM "Asset" WHERE ${assetWhereSql})
    ${assetId ? Prisma.sql`AND e."assetId" = ${assetId}` : Prisma.empty}
  `;

  const readSummary = async (): Promise<ActivitySummary> => {
    if (summaryNeed === "count") {
      const [row] = await db.$queryRaw<{ count: number }[]>(Prisma.sql`
        SELECT COUNT(*)::int AS count
        FROM "ActivityEvent" e
        WHERE ${eventWhereSql}
      `);
      return { ...NO_ACTIVITY_SUMMARY, totalCount: row?.count ?? 0 };
    }
    const [byAction, byAsset] = await Promise.all([
      db.$queryRaw<{ action: ActivityAction; count: number }[]>(Prisma.sql`
        SELECT e.action::text AS action, COUNT(*)::int AS count
        FROM "ActivityEvent" e
        WHERE ${eventWhereSql}
        GROUP BY e.action
      `),
      db.$queryRaw<{ assetId: string; count: number }[]>(Prisma.sql`
        SELECT e."assetId" AS "assetId", COUNT(*)::int AS count
        FROM "ActivityEvent" e
        WHERE ${eventWhereSql}
        GROUP BY e."assetId"
        ORDER BY count DESC
        LIMIT 1
      `),
    ]);
    // Every event matched one of `actions`, so the per-action counts sum to
    // the total.
    const top = byAsset[0];
    return {
      totalCount: byAction.reduce((sum, row) => sum + row.count, 0),
      actionCounts: new Map(byAction.map((row) => [row.action, row.count])),
      mostActive: top ? { assetId: top.assetId, count: top.count } : null,
    };
  };

  const [pageRows, summary] = await Promise.all([
    db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT e.id
      FROM "ActivityEvent" e
      WHERE ${eventWhereSql}
      ${
        after
          ? Prisma.sql`AND e."occurredAt" <= ${after.occurredAt} AND (e."occurredAt" < ${after.occurredAt} OR (e."occurredAt" = ${after.occurredAt} AND e.id > ${after.id}))`
          : Prisma.empty
      }
      ORDER BY e."occurredAt" DESC, e.id ASC
      LIMIT ${pageSize} OFFSET ${after ? 0 : (page - 1) * pageSize}
    `),
    summaryNeed === "none" ? null : readSummary(),
  ]);

  const events =
    pageRows.length > 0
      ? await db.activityEvent.findMany({
          where: { id: { in: pageRows.map((r) => r.id) }, organizationId },
          orderBy: [{ occurredAt: "desc" }, { id: "asc" }],
        })
      : [];

  return { events, summary };
}

/** Map ActivityAction enum to the report's activity type */
function mapActionToActivityType(action: ActivityAction): AssetActivityType {
  switch (action) {
    case "ASSET_CREATED":
      return "CREATED";
    case "ASSET_CATEGORY_CHANGED":
      return "CATEGORY_CHANGED";
    case "ASSET_LOCATION_CHANGED":
      return "LOCATION_CHANGED";
    case "CUSTODY_ASSIGNED":
      return "CUSTODY_ASSIGNED";
    case "CUSTODY_RELEASED":
      return "CUSTODY_RELEASED";
    // A batch's departure or return is a check-out or check-in all the same;
    // its description says it was partial.
    case "BOOKING_CHECKED_OUT":
    case "BOOKING_PARTIAL_CHECKOUT":
      return "BOOKING_CHECKED_OUT";
    case "BOOKING_CHECKED_IN":
    case "BOOKING_PARTIAL_CHECKIN":
      return "BOOKING_CHECKED_IN";
    case "ASSET_ARCHIVED":
      return "ARCHIVED";
    case "ASSET_UNARCHIVED":
      return "REINSTATED";
    case "ASSET_OUT_OF_SERVICE":
      return "OUT_OF_SERVICE";
    case "ASSET_BACK_IN_SERVICE":
      return "BACK_IN_SERVICE";
    default:
      return "UPDATED";
  }
}

/**
 * Describes an activity event in plain words, with record ids replaced by the
 * names in `names`.
 */
function buildActivityDescription(
  event: DescribableEvent,
  names: ReferenceNames,
  unitOfMeasure?: string | null
): ActivityDescription {
  const actionLabels: Record<string, string> = {
    ASSET_CREATED: "Asset created",
    ASSET_NAME_CHANGED: "Name changed",
    ASSET_DESCRIPTION_CHANGED: "Description updated",
    ASSET_CATEGORY_CHANGED: "Category changed",
    ASSET_MODEL_CHANGED: "Asset model changed",
    ASSET_LOCATION_CHANGED: "Location changed",
    ASSET_STATUS_CHANGED: "Status changed",
    ASSET_VALUATION_CHANGED: "Valuation changed",
    ASSET_QUANTITY_CHANGED: "Quantity changed",
    ASSET_MIN_QUANTITY_CHANGED: "Min quantity changed",
    ASSET_TAGS_CHANGED: "Tags updated",
    ASSET_CUSTOM_FIELD_CHANGED: "Custom field updated",
    ASSET_AVAILABLE_TO_BOOK_CHANGED: "Available for bookings changed",
    CUSTODY_ASSIGNED: "Custody assigned",
    CUSTODY_RELEASED: "Custody released",
    BOOKING_CHECKED_OUT: "Checked out",
    BOOKING_CHECKED_IN: "Checked in",
    BOOKING_PARTIAL_CHECKOUT: "Partially checked out",
    BOOKING_PARTIAL_CHECKIN: "Partially checked in",
    ASSET_ARCHIVED: "Archived",
    ASSET_UNARCHIVED: "Reinstated",
    ASSET_OUT_OF_SERVICE: "Out of service",
    ASSET_BACK_IN_SERVICE: "Back in service",
  };

  const label =
    actionLabels[event.action] || event.action.replace(/_/g, " ").toLowerCase();

  return describeChange(label, event, names, unitOfMeasure);
}
