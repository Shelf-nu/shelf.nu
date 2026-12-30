/**
 * Report filters: request → verified, labelled, query-ready.
 *
 * Two jobs, both scoped to the workspace and to the filters a report declares
 * in the registry:
 *
 * - {@link resolveReportFilters} turns the query string into the predicate the
 *   report functions consume, dropping ids that do not belong to the
 *   workspace (an id from another workspace must filter nothing, never leak)
 *   and labelling each active filter for the chips on screen. The report
 *   page, the CSV export and the PDF export all call this, so the three
 *   surfaces cannot disagree about which filters are in effect.
 * - {@link loadReportFilterOptions} loads the pick-lists the filter bar
 *   renders: the first page of categories, locations, custodians and asset
 *   models (the dropdowns search the rest through `/api/model-filters`), the
 *   status choices, and the custom fields. OPTION and BOOLEAN fields carry
 *   their values; a TEXT field's values are an aggregate over every asset, so
 *   {@link loadCustomFieldValues} reads them only when the picker opens that
 *   field (`api+/reports.custom-field-values.ts`).
 *
 * @see {@link file://./filter-params.ts} the URL grammar
 * @see {@link file://./asset-filter.ts} the predicate builder
 * @see {@link file://../../routes/_layout+/reports.$reportId.tsx}
 */

import type { BookingStatus } from "@prisma/client";
import { type CustomFieldType, Prisma } from "@prisma/client";
import {
  ASSET_DISPLAY_STATE_LABELS,
  BOOKING_STATUS_LABELS,
} from "@shelf/labels";
import { db } from "~/database/db.server";
import {
  ASSET_STATUS_FILTER_VALUES,
  parseAssetStatusFilterValue,
  type AssetStatusFilterValue,
} from "~/modules/asset/status-filter";
import { MEASURABLE_BOOKING_STATUSES } from "~/modules/booking/lateness";
import { ShelfError } from "~/utils/error";
import { findNameSortedPage, sortByName } from "~/utils/sort-by-name";
import { resolveTeamMemberName } from "~/utils/user";
import {
  BOOLEAN_FILTER_VALUES,
  buildReportAssetFilter,
  isReportFilterableCustomFieldType,
  parseBooleanFilterValue,
  type ReportAssetFilter,
  type ResolvedCustomFieldValue,
} from "./asset-filter";
import {
  encodeCustomFieldParam,
  hasActiveReportFilters,
  parseReportFilterParams,
  REPORT_FILTER_PARAM,
  WITHOUT_LOCATION_ID,
  type ReportFilterParams,
} from "./filter-params";
import type {
  ActiveReportFilter,
  FilterType,
  ReportCustomFieldOption,
  ReportDefinition,
  ReportFilterOptions,
  ReportStatusOption,
} from "./types";

/** The query-ready result of {@link resolveReportFilters}. */
export interface ResolvedReportFilters {
  /** Parsed params, narrowed to the filter types the report declares. */
  params: ReportFilterParams;
  /** Predicate for asset-based reports, in Prisma and raw-SQL form. */
  assetFilter: ReportAssetFilter;
  /** Booking statuses for booking reports; empty when none chosen. */
  bookingStatuses: BookingStatus[];
  /** Verified `TeamMember` id when the report declares a custodian filter. */
  teamMemberId: string | null;
  /** Asset id when the report declares an asset filter (not verified here). */
  assetId: string | null;
  /** Labelled chips, in URL order. */
  active: ActiveReportFilter[];
  /**
   * How many requested filter values were left out: ids that no longer exist
   * in the workspace (or never did) and values a field cannot read. The page
   * says so, because a dropped filter otherwise looks like a filtered report.
   */
  ignoredCount: number;
}

/** How many entries a dropdown receives up front; it searches for the rest. */
const PICK_LIST_PAGE_SIZE = 25;

/** Distinct TEXT values loaded per custom field before the bar offers typing. */
const CUSTOM_FIELD_VALUES_LIMIT = 200;

const label = "Report" as const;

/** Whether the registry declares `type` for this report. */
function declares(reportDef: ReportDefinition, type: FilterType): boolean {
  return reportDef.filters.some((f) => f.type === type);
}

/**
 * Status choices differ by what the report counts: booking reports filter
 * bookings by the statuses compliance can measure, asset reports filter
 * assets by their own status plus "Out of service", under the display rule
 * the asset index uses (see `status-filter.ts`).
 */
function statusOptionsFor(reportDef: ReportDefinition): ReportStatusOption[] {
  if (!declares(reportDef, "status")) return [];
  if (reportDef.category === "bookings") {
    return MEASURABLE_BOOKING_STATUSES.map((status) => ({
      value: status,
      label: BOOKING_STATUS_LABELS[status as BookingStatus],
    }));
  }
  return ASSET_STATUS_FILTER_VALUES.map((status) => ({
    value: status,
    label: ASSET_DISPLAY_STATE_LABELS[status],
  }));
}

/** Keeps only the statuses that are valid for the report's status kind. */
function narrowStatuses(
  reportDef: ReportDefinition,
  statuses: string[]
): {
  assetStatuses: AssetStatusFilterValue[];
  bookingStatuses: BookingStatus[];
} {
  if (!declares(reportDef, "status") || statuses.length === 0) {
    return { assetStatuses: [], bookingStatuses: [] };
  }
  if (reportDef.category === "bookings") {
    const allowed = new Set<string>(MEASURABLE_BOOKING_STATUSES);
    return {
      assetStatuses: [],
      bookingStatuses: statuses.filter((s): s is BookingStatus =>
        allowed.has(s)
      ),
    };
  }
  return {
    assetStatuses: statuses.flatMap((s) => {
      const value = parseAssetStatusFilterValue(s);
      return value ? [value] : [];
    }),
    bookingStatuses: [],
  };
}

/**
 * Display text for a custom-field chip value. Reads a boolean through the same
 * parser the predicate uses, so the chip and the rows cannot disagree.
 */
function customFieldValueLabel(type: CustomFieldType, value: string): string {
  if (type !== "BOOLEAN") return value;
  return parseBooleanFilterValue(value) ? "Yes" : "No";
}

/**
 * Verifies the requested filter ids against the workspace and builds the
 * predicate plus the chips.
 *
 * @param args.organizationId - The current workspace
 * @param args.searchParams - The request's query string
 * @param args.reportDef - The report being run; undeclared filters are ignored
 * @returns Query-ready filters
 * @throws {ShelfError} When a lookup query fails
 */
export async function resolveReportFilters({
  organizationId,
  searchParams,
  reportDef,
}: {
  organizationId: string;
  searchParams: URLSearchParams;
  reportDef: ReportDefinition;
}): Promise<ResolvedReportFilters> {
  const raw = parseReportFilterParams(searchParams);

  // Narrow to what this report declares before any lookup runs.
  const params: ReportFilterParams = {
    categoryIds: declares(reportDef, "category") ? raw.categoryIds : [],
    locationIds: declares(reportDef, "location") ? raw.locationIds : [],
    teamMemberId: declares(reportDef, "team_member") ? raw.teamMemberId : null,
    statuses: declares(reportDef, "status") ? raw.statuses : [],
    assetModelIds: declares(reportDef, "asset_model") ? raw.assetModelIds : [],
    assetId: declares(reportDef, "asset") ? raw.assetId : null,
    customFieldValues: declares(reportDef, "custom_field")
      ? raw.customFieldValues
      : [],
  };

  const { assetStatuses, bookingStatuses } = narrowStatuses(
    reportDef,
    params.statuses
  );

  if (!hasActiveReportFilters(params)) {
    return {
      params,
      assetFilter: buildReportAssetFilter({}),
      bookingStatuses: [],
      teamMemberId: null,
      assetId: null,
      active: [],
      ignoredCount: 0,
    };
  }

  try {
    const realLocationIds = params.locationIds.filter(
      (id) => id !== WITHOUT_LOCATION_ID
    );
    const customFieldIds = params.customFieldValues.map((f) => f.customFieldId);

    const [categories, locations, assetModels, teamMember, customFields] =
      await Promise.all([
        params.categoryIds.length > 0
          ? db.category.findMany({
              where: { id: { in: params.categoryIds }, organizationId },
              select: { id: true, name: true },
            })
          : [],
        realLocationIds.length > 0
          ? db.location.findMany({
              where: { id: { in: realLocationIds }, organizationId },
              select: { id: true, name: true },
            })
          : [],
        params.assetModelIds.length > 0
          ? db.assetModel.findMany({
              where: { id: { in: params.assetModelIds }, organizationId },
              select: { id: true, name: true },
            })
          : [],
        params.teamMemberId
          ? db.teamMember.findFirst({
              // Links written before the filter bar (Overdue Items'
              // `custodian=`) carry the custodian's USER id; both resolve to
              // the workspace's team member.
              where: {
                organizationId,
                OR: [
                  { id: params.teamMemberId },
                  { userId: params.teamMemberId },
                ],
              },
              select: {
                id: true,
                name: true,
                user: {
                  select: {
                    firstName: true,
                    lastName: true,
                    displayName: true,
                    email: true,
                  },
                },
              },
            })
          : null,
        customFieldIds.length > 0
          ? db.customField.findMany({
              where: {
                id: { in: customFieldIds },
                organizationId,
                deletedAt: null,
              },
              select: { id: true, name: true, type: true },
            })
          : [],
      ]);

    const categoryById = new Map(categories.map((c) => [c.id, c.name]));
    const locationById = new Map(locations.map((l) => [l.id, l.name]));
    const assetModelById = new Map(assetModels.map((m) => [m.id, m.name]));
    const customFieldById = new Map(customFields.map((f) => [f.id, f]));

    // Only ids that exist in this workspace survive; the chips mirror that.
    const categoryIds = params.categoryIds.filter((id) => categoryById.has(id));
    const locationIds = params.locationIds.filter(
      (id) => id === WITHOUT_LOCATION_ID || locationById.has(id)
    );
    const assetModelIds = params.assetModelIds.filter((id) =>
      assetModelById.has(id)
    );
    const customFieldValues: ResolvedCustomFieldValue[] = [];
    for (const filter of params.customFieldValues) {
      const field = customFieldById.get(filter.customFieldId);
      if (!field || !isReportFilterableCustomFieldType(field.type)) continue;
      // The predicate ignores a boolean it cannot read; so does the chip.
      if (
        field.type === "BOOLEAN" &&
        parseBooleanFilterValue(filter.value) === null
      ) {
        continue;
      }
      customFieldValues.push({ ...filter, type: field.type });
    }

    const active: ActiveReportFilter[] = [];
    for (const id of categoryIds) {
      active.push({
        type: "category",
        param: REPORT_FILTER_PARAM.category,
        value: id,
        label: `Category: ${categoryById.get(id)}`,
      });
    }
    for (const id of locationIds) {
      active.push({
        type: "location",
        param: REPORT_FILTER_PARAM.location,
        value: id,
        label: `Location: ${
          id === WITHOUT_LOCATION_ID ? "Without location" : locationById.get(id)
        }`,
      });
    }
    if (teamMember && params.teamMemberId) {
      active.push({
        type: "team_member",
        param: REPORT_FILTER_PARAM.teamMember,
        // The value the URL holds (a user id on a legacy link), so removing
        // the chip removes it.
        value: params.teamMemberId,
        label: `Custodian: ${resolveTeamMemberName(teamMember)}`,
      });
    }
    const statusOptions = statusOptionsFor(reportDef);
    for (const status of [...assetStatuses, ...bookingStatuses]) {
      active.push({
        type: "status",
        param: REPORT_FILTER_PARAM.status,
        value: status,
        label: `Status: ${
          statusOptions.find((o) => o.value === status)?.label ?? status
        }`,
      });
    }
    for (const id of assetModelIds) {
      active.push({
        type: "asset_model",
        param: REPORT_FILTER_PARAM.assetModel,
        value: id,
        label: `Model: ${assetModelById.get(id)}`,
      });
    }
    for (const filter of customFieldValues) {
      const field = customFieldById.get(filter.customFieldId)!;
      active.push({
        type: "custom_field",
        param: REPORT_FILTER_PARAM.customField,
        value: encodeCustomFieldParam(filter),
        label: `${field.name}: ${customFieldValueLabel(
          filter.type,
          filter.value
        )}`,
      });
    }

    return {
      params: {
        ...params,
        categoryIds,
        locationIds,
        assetModelIds,
        teamMemberId: teamMember?.id ?? null,
        customFieldValues,
      },
      assetFilter: buildReportAssetFilter({
        categoryIds,
        locationIds,
        assetModelIds,
        statuses: assetStatuses,
        customFieldValues,
      }),
      bookingStatuses,
      teamMemberId: teamMember?.id ?? null,
      assetId: params.assetId,
      active,
      ignoredCount:
        params.categoryIds.length -
        categoryIds.length +
        (params.locationIds.length - locationIds.length) +
        (params.assetModelIds.length - assetModelIds.length) +
        (params.teamMemberId && !teamMember ? 1 : 0) +
        (params.customFieldValues.length - customFieldValues.length),
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to resolve the report filters",
      additionalData: { organizationId, reportId: reportDef.id },
      label,
    });
  }
}

/** A distinct stored value of a TEXT custom field, ranked by frequency. */
type CustomFieldValueRow = {
  value: string;
  rowNumber: number;
};

/**
 * Loads the distinct `raw` values one TEXT custom field holds in the
 * workspace, most frequent first, for the filter bar's value picker.
 *
 * Reads one row past {@link CUSTOM_FIELD_VALUES_LIMIT} so the caller can tell
 * that more exist and offer an exact-text input. Values are returned
 * verbatim, spaces included, because the filter compares them exactly.
 *
 * @param args.organizationId - The current workspace
 * @param args.customFieldId - The field the picker opened
 * @returns The values; empty when the field is not an active TEXT field of
 *   this workspace
 * @throws {ShelfError} When a query fails
 */
export async function loadCustomFieldValues({
  organizationId,
  customFieldId,
}: {
  organizationId: string;
  customFieldId: string;
}): Promise<{ values: string[]; hasMore: boolean }> {
  try {
    const field = await db.customField.findFirst({
      where: {
        id: customFieldId,
        organizationId,
        type: "TEXT",
        active: true,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!field) return { values: [], hasMore: false };

    // Scoped through `Asset.organizationId` as well: a field id belongs to
    // one workspace already, and the join keeps it that way.
    const rows = await db.$queryRaw<CustomFieldValueRow[]>(Prisma.sql`
      SELECT value, "rowNumber"
      FROM (
        SELECT
          v.value->>'raw' AS value,
          ROW_NUMBER() OVER (
            ORDER BY COUNT(*) DESC, v.value->>'raw' ASC
          )::int AS "rowNumber"
        FROM "AssetCustomFieldValue" v
        JOIN "Asset" a ON a.id = v."assetId"
        WHERE a."organizationId" = ${organizationId}
          AND v."customFieldId" = ${field.id}
          AND NULLIF(TRIM(v.value->>'raw'), '') IS NOT NULL
        GROUP BY v.value->>'raw'
      ) ranked
      WHERE "rowNumber" <= ${CUSTOM_FIELD_VALUES_LIMIT + 1}
      ORDER BY "rowNumber"
    `);

    return {
      values: rows
        .filter((row) => row.rowNumber <= CUSTOM_FIELD_VALUES_LIMIT)
        .map((row) => row.value),
      hasMore: rows.some((row) => row.rowNumber > CUSTOM_FIELD_VALUES_LIMIT),
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to load the custom field values",
      additionalData: { organizationId, customFieldId },
      label,
    });
  }
}

/**
 * Loads the pick-lists for the filters a report declares.
 *
 * @param args.organizationId - The current workspace
 * @param args.reportDef - The report whose filter bar is being rendered
 * @returns Lists for the declared filter types; empty lists for the rest
 * @throws {ShelfError} When a lookup query fails
 */
export async function loadReportFilterOptions({
  organizationId,
  reportDef,
}: {
  organizationId: string;
  reportDef: ReportDefinition;
}): Promise<ReportFilterOptions> {
  const empty: ReportFilterOptions = {
    categories: [],
    totalCategories: 0,
    locations: [],
    totalLocations: 0,
    teamMembers: [],
    totalTeamMembers: 0,
    assetModels: [],
    totalAssetModels: 0,
    customFields: [],
    statuses: statusOptionsFor(reportDef),
  };

  try {
    const [
      categories,
      totalCategories,
      locations,
      totalLocations,
      teamMembers,
      totalTeamMembers,
      assetModels,
      totalAssetModels,
      customFieldDefs,
    ] = await Promise.all([
      declares(reportDef, "category")
        ? findNameSortedPage({
            readNames: () =>
              db.category.findMany({
                where: { organizationId },
                select: { id: true, name: true },
              }),
            readRows: (ids) =>
              db.category.findMany({
                where: { organizationId, id: { in: ids } },
                select: { id: true, name: true, color: true },
              }),
            take: PICK_LIST_PAGE_SIZE,
          })
        : [],
      declares(reportDef, "category")
        ? db.category.count({ where: { organizationId } })
        : 0,
      declares(reportDef, "location")
        ? db.location.findMany({
            where: { organizationId },
            orderBy: { name: "asc" },
            take: PICK_LIST_PAGE_SIZE,
            select: { id: true, name: true },
          })
        : [],
      declares(reportDef, "location")
        ? db.location.count({ where: { organizationId } })
        : 0,
      declares(reportDef, "team_member")
        ? db.teamMember.findMany({
            where: { organizationId, deletedAt: null },
            orderBy: { name: "asc" },
            take: PICK_LIST_PAGE_SIZE,
            select: {
              id: true,
              name: true,
              user: {
                select: {
                  firstName: true,
                  lastName: true,
                  displayName: true,
                  email: true,
                },
              },
            },
          })
        : [],
      declares(reportDef, "team_member")
        ? db.teamMember.count({ where: { organizationId, deletedAt: null } })
        : 0,
      declares(reportDef, "asset_model")
        ? db.assetModel.findMany({
            where: { organizationId },
            orderBy: { name: "asc" },
            take: PICK_LIST_PAGE_SIZE,
            select: { id: true, name: true },
          })
        : [],
      declares(reportDef, "asset_model")
        ? db.assetModel.count({ where: { organizationId } })
        : 0,
      declares(reportDef, "custom_field")
        ? db.customField.findMany({
            where: { organizationId, active: true, deletedAt: null },
            select: { id: true, name: true, type: true, options: true },
          })
        : [],
    ]);

    const filterableFields = sortByName(customFieldDefs).filter((f) =>
      isReportFilterableCustomFieldType(f.type)
    );

    const customFields: ReportCustomFieldOption[] = filterableFields.map(
      (field) => {
        if (field.type === "OPTION") {
          return {
            id: field.id,
            name: field.name,
            type: field.type,
            values: field.options,
            hasMoreValues: false,
            valuesOnDemand: false,
          };
        }
        if (field.type === "BOOLEAN") {
          return {
            id: field.id,
            name: field.name,
            type: field.type,
            values: [BOOLEAN_FILTER_VALUES.yes, BOOLEAN_FILTER_VALUES.no],
            hasMoreValues: false,
            valuesOnDemand: false,
          };
        }
        return {
          id: field.id,
          name: field.name,
          type: field.type,
          values: [],
          hasMoreValues: false,
          valuesOnDemand: true,
        };
      }
    );

    return {
      ...empty,
      categories,
      totalCategories,
      locations,
      totalLocations,
      teamMembers,
      totalTeamMembers,
      assetModels,
      totalAssetModels,
      customFields,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to load the report filter options",
      additionalData: { organizationId, reportId: reportDef.id },
      label,
    });
  }
}
