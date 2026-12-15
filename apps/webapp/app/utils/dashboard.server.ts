import type { AssetStatus } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { ASSET_DISPLAY_STATE_LABELS } from "@shelf/labels";
import { assetStatusColorMap } from "~/components/assets/asset-status-badge";
import { db } from "~/database/db.server";
import type { BookableListScope } from "~/modules/asset/list-scope.server";
import { bookableListScopeSql } from "~/modules/asset/list-scope.server";
import {
  ASSET_STATUS_FILTER_VALUES,
  OUT_OF_SERVICE_STATUS_FILTER,
  partitionAssetStatusCounts,
  type AssetStatusFilterValue,
} from "~/modules/asset/status-filter";
import { defaultUserCategories } from "~/modules/user/service.server";
import { BADGE_COLORS } from "./badge-colors";
import { ShelfError } from "./error";
import type { ImportEligibilityArgs } from "./subscription.server";
import { resolveCanImportAssetsOrFalse } from "./subscription.server";
import type { UserNameFields } from "./user";

// ---------------------------------------------------------------------------
// countActiveAssetsByDisplayStatus: one query for the status partition
// ---------------------------------------------------------------------------

/** One row of the status count: a status, a side of `outOfServiceAt`, a count. */
type AssetStatusCountRow = {
  status: AssetStatus;
  outOfService: boolean;
  count: number;
};

/**
 * Active assets per status filter value under the display rule
 * (`partitionAssetStatusCounts`), in one query grouped by status and by
 * whether the asset is out of service. The web home and the phone's Home
 * read their "Assets by status" from it.
 *
 * @param args.organizationId - The caller's workspace
 * @param args.bookableScope - For a role whose `assets.listScope` is
 *   "bookable", the scope its Assets tab lists (`resolveBookableListScope`);
 *   null to count every active asset
 * @returns A count for every status filter value, zero when none
 */
export async function countActiveAssetsByDisplayStatus({
  organizationId,
  bookableScope,
}: {
  organizationId: string;
  bookableScope: BookableListScope | null;
}): Promise<Record<AssetStatusFilterValue, number>> {
  const scopeCondition = bookableScope
    ? bookableListScopeSql(bookableScope)
    : Prisma.sql`TRUE`;
  const rows = await db.$queryRaw<AssetStatusCountRow[]>`
    SELECT a.status,
           (a."outOfServiceAt" IS NOT NULL) AS "outOfService",
           COUNT(*)::int AS count
    FROM "Asset" a
    WHERE a."organizationId" = ${organizationId}
      AND a."archivedAt" IS NULL
      AND ${scopeCondition}
    GROUP BY a.status, (a."outOfServiceAt" IS NOT NULL)
  `;
  const side = (outOfService: boolean) =>
    rows
      .filter((row) => row.outOfService === outOfService)
      .map(({ status, count }) => ({ status, count }));
  return partitionAssetStatusCounts({
    inService: side(false),
    outOfService: side(true),
  });
}

// ---------------------------------------------------------------------------
// buildAssetsByStatusChart — converts Prisma groupBy result to chart shape
// ---------------------------------------------------------------------------

/** Tremor colour names the "Assets by status" donut draws its segments in. */
type AssetsByStatusChartColor = "green" | "blue" | "purple" | "red";

/**
 * Each segment's donut colour, matching its legend badge. Tremor assigns
 * `colors` by position, so the chart passes one colour per row and a segment
 * keeps its colour whatever order the counts arrive in.
 */
const ASSETS_BY_STATUS_CHART_COLORS: Record<
  AssetStatusFilterValue,
  AssetsByStatusChartColor
> = {
  AVAILABLE: "green",
  IN_CUSTODY: "blue",
  CHECKED_OUT: "purple",
  OUT_OF_SERVICE: "red",
};

/**
 * Builds the home "Assets by status" donut from a display-rule partition
 * (`partitionAssetStatusCounts`): one row per status that has assets, the
 * "Out of service" segment holding the AVAILABLE assets that are out of
 * service, so the segments sum to the active asset total.
 *
 * @param counts - Assets per status filter value
 * @returns The chart rows, in status order, without empty segments
 */
export function buildAssetsByStatusChart(
  counts: Record<AssetStatusFilterValue, number>
) {
  const chartData = ASSET_STATUS_FILTER_VALUES.filter(
    (value) => counts[value] > 0
  ).map((value) => ({
    /** The status filter value, for the asset index `status` filter */
    id: value,
    status: ASSET_DISPLAY_STATE_LABELS[value],
    assets: counts[value],
    color:
      value === OUT_OF_SERVICE_STATUS_FILTER
        ? BADGE_COLORS.red.text
        : assetStatusColorMap(value).text,
    chartColor: ASSETS_BY_STATUS_CHART_COLORS[value],
  }));
  return { chartData };
}

// ---------------------------------------------------------------------------
// buildMonthlyGrowthData — builds cumulative chart data from raw SQL rows
// ---------------------------------------------------------------------------

interface MonthlyGrowthRow {
  month_start: Date;
  assets_created: number;
}

// Fixed-en-US short-month formatter — the SAME mechanism the shared date
// formatter (formatDate) uses for name-months. Constructed once at module
// scope because Intl formatter construction is costly to repeat in a loop.
const SHORT_MONTH_FMT = new Intl.DateTimeFormat("en-US", { month: "short" });

export function buildMonthlyGrowthData(
  monthlyRows: MonthlyGrowthRow[],
  baselineCount: number
) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - 11, 1);

  // Build a lookup: "YYYY-MM" → assetsCreated
  const rowMap = new Map<string, number>();
  for (const row of monthlyRows) {
    const d = new Date(row.month_start);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    rowMap.set(key, Number(row.assets_created));
  }

  // Build the 12-month array with cumulative totals
  let cumulative = baselineCount;
  const months: {
    month: string;
    year: number;
    assetsCreated: number;
    "Total assets": number;
  }[] = [];

  for (let i = 0; i < 12; i++) {
    const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    const assetsCreated = rowMap.get(key) ?? 0;
    cumulative += assetsCreated;

    months.push({
      // why: a monthly chart-axis BUCKET label, not a full date — it uses the
      // same fixed-en-US Intl month rendering as the shared date formatter
      // (short English month, e.g. "Jul"), and deliberately does NOT follow the
      // user's numeric date-format preference (a "07/2026" axis would be worse
      // UX). Kept a short name so a month-name preference stays visually aligned.
      month: SHORT_MONTH_FMT.format(d),
      year: d.getFullYear(),
      assetsCreated,
      "Total assets": cumulative,
    });
  }

  return months;
}

// ---------------------------------------------------------------------------
// getCustodiansOrderedByTotalCustodies — pre-aggregated version
// ---------------------------------------------------------------------------

interface DirectCustodian {
  id: string;
  name: string;
  userId: string | null;
  user:
    | (UserNameFields & { profilePicture: string | null; email: string })
    | null;
  _count: { custodies: number };
}

interface BookingForCustodians {
  custodianUserId: string | null;
  custodianTeamMemberId: string | null;
  custodianTeamMember: {
    id: string;
    name: string;
    userId: string | null;
  } | null;
  custodianUser:
    | (UserNameFields & { profilePicture: string | null; email: string })
    | null;
  /**
   * Count of assets on this booking via the explicit `BookingAsset` pivot.
   * Pre-Phase-3a this field was `_count.assets` (from the implicit M2M);
   * the migration renamed it to `bookingAssets` across the Prisma schema
   * but this interface wasn't updated, which caused `_count.assets` to
   * resolve as `undefined` → NaN in the dashboard "Top custodians" widget.
   */
  _count: { bookingAssets: number };
}

export function getCustodiansOrderedByTotalCustodies({
  directCustodians,
  bookings,
}: {
  directCustodians: DirectCustodian[];
  bookings: BookingForCustodians[];
}) {
  // Map keyed by (userId || teamMemberId)
  const countMap = new Map<
    string,
    {
      count: number;
      custodian: {
        id: string;
        name: string;
        userId: string | null;
        user: (UserNameFields & { profilePicture: string | null }) | null;
      };
    }
  >();

  // Add direct custodies
  for (const tm of directCustodians) {
    const key = tm.userId ?? tm.id;
    const existing = countMap.get(key);
    if (existing) {
      existing.count += tm._count.custodies;
    } else {
      countMap.set(key, {
        count: tm._count.custodies,
        custodian: {
          id: tm.id,
          name: tm.name,
          userId: tm.userId,
          user: tm.user,
        },
      });
    }
  }

  // Add booking custodies
  for (const booking of bookings) {
    const assetCount = booking._count.bookingAssets;
    if (assetCount === 0) continue;

    if (booking.custodianTeamMemberId && booking.custodianTeamMember) {
      const key =
        booking.custodianTeamMember.userId ?? booking.custodianTeamMemberId;
      const existing = countMap.get(key);
      if (existing) {
        existing.count += assetCount;
      } else {
        countMap.set(key, {
          count: assetCount,
          custodian: {
            id: booking.custodianTeamMemberId,
            name: booking.custodianTeamMember.name,
            userId: booking.custodianTeamMember.userId,
            user: null,
          },
        });
      }
    } else if (booking.custodianUserId && booking.custodianUser) {
      const key = booking.custodianUserId;
      const existing = countMap.get(key);
      if (existing) {
        existing.count += assetCount;
      } else {
        countMap.set(key, {
          count: assetCount,
          custodian: {
            id: booking.custodianUserId,
            name: "",
            userId: booking.custodianUserId,
            user: booking.custodianUser,
          },
        });
      }
    }
  }

  // Sort by count desc, then by id for stable order
  const sorted = [...countMap.entries()]
    .sort(
      ([aKey, a], [bKey, b]) => b.count - a.count || aKey.localeCompare(bKey)
    )
    .slice(0, 5);

  return sorted.map(([id, { count, custodian }]) => ({
    id,
    count,
    custodian,
  }));
}

// ---------------------------------------------------------------------------
// checklistOptions
// ---------------------------------------------------------------------------

/**
 * Computes the count-backed onboarding checklist booleans.
 *
 * `hasAssets` and `hasCustodies` are composed at the call site (the home
 * loader) from queries it already runs, so they are deliberately not
 * re-counted here — see the `checklistOptions` object it builds.
 *
 * @param args.organizationId - The workspace to compute the checklist for
 * @returns Checklist booleans keyed by onboarding step
 * @throws {ShelfError} If any count query fails
 */
export async function checklistOptions({
  organizationId,
}: {
  organizationId: string;
}) {
  try {
    const [categoriesCount, tagsCount, teamMembersCount, customFieldsCount] =
      await Promise.all([
        db.category.count({
          where: {
            organizationId,
            name: {
              notIn: defaultUserCategories.map((uc) => uc.name),
            },
          },
        }),

        db.tag.count({
          where: { organizationId },
        }),

        db.teamMember.count({
          where: { organizationId },
        }),

        db.customField.count({
          where: {
            organizationId,
            deletedAt: null,
          },
        }),
      ]);

    return {
      hasCategories: categoriesCount > 0,
      hasTags: tagsCount > 0,
      hasTeamMembers: teamMembersCount > 0,
      hasCustomFields: customFieldsCount > 0,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while loading checklist options. Please try again or contact support.",
      additionalData: { organizationId },
      label: "Dashboard",
    });
  }
}

/**
 * Decides what the home page's onboarding checklist shows.
 *
 * The checklist is on screen until the member skips it or every item is done.
 * It offers the spreadsheet import only while the workspace has no assets: once
 * one exists, the member has already started, so the item is dropped rather
 * than ticked. The import eligibility lookup runs only when the item could
 * appear, and a failed lookup reads as "cannot import".
 *
 * @param args.checklistOptions - Every checklist item, `true` when done
 * @param args.skipOnboardingChecklist - Whether the member skipped the checklist
 * @param args.importEligibility - What `resolveCanImportAssetsOrFalse` needs
 * @returns Whether the checklist shows, and whether it offers the import
 */
export async function resolveOnboardingChecklist({
  checklistOptions,
  skipOnboardingChecklist,
  importEligibility,
}: {
  checklistOptions: Record<string, boolean> & { hasAssets: boolean };
  skipOnboardingChecklist: boolean;
  importEligibility: ImportEligibilityArgs;
}): Promise<{ showsChecklist: boolean; canImportAssets: boolean }> {
  const showsChecklist =
    !skipOnboardingChecklist && !Object.values(checklistOptions).every(Boolean);

  const offersImport = showsChecklist && !checklistOptions.hasAssets;
  const canImportAssets = offersImport
    ? await resolveCanImportAssetsOrFalse(importEligibility)
    : false;

  return { showsChecklist, canImportAssets };
}
