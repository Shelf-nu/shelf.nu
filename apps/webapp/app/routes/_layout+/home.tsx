/**
 * Dashboard (`/` after auth).
 *
 * Server-side aggregates the workspace KPIs surfaced on the landing tile
 * grid: asset count, total inventory value (QT-aware: `value × quantity`
 * via raw SQL since Prisma's `aggregate({_sum})` can't multiply), assets
 * by category / status, locations, team members, recent activity, and
 * onboarding state. Renders the dashboard hero, KPI tiles, the asset-
 * by-status donut, and the onboarding checklist; tile clicks navigate
 * into the corresponding index page or report.
 */
import { Prisma } from "@prisma/client";
import type {
  MetaFunction,
  LoaderFunctionArgs,
  LinksFunction,
} from "react-router";
import { data, Link, useLoaderData } from "react-router";
import AnnouncementBar from "~/components/dashboard/announcement-bar";
import AssetsByStatusChart from "~/components/dashboard/assets-by-status-chart";
import OnboardingChecklist from "~/components/dashboard/checklist";
import CustodiansList from "~/components/dashboard/custodians";
import InventoryValueChart from "~/components/dashboard/inventory-value-chart";
import NewestAssets from "~/components/dashboard/newest-assets";
import { ErrorContent } from "~/components/errors";
import ActiveBookings from "~/components/home/active-bookings";
import AssetGrowthChart from "~/components/home/asset-growth-chart";
import KpiCards from "~/components/home/kpi-cards";
import LocationDistribution from "~/components/home/location-distribution";
import OverdueBookings from "~/components/home/overdue-bookings";
import UpcomingBookings from "~/components/home/upcoming-bookings";
import UpcomingReminders from "~/components/home/upcoming-reminders";
import Header from "~/components/layout/header";
import type { HeaderData } from "~/components/layout/header/types";
import { db } from "~/database/db.server";
import { ASSET_MODEL_IMAGE_SELECT } from "~/modules/asset/image-select";
import { partitionAssetStatusCounts } from "~/modules/asset/status-filter";
import { getUpcomingRemindersForHomePage } from "~/modules/asset-reminder/service.server";
import { getBookings } from "~/modules/booking/service.server";

import styles from "~/styles/layout/skeleton-loading.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { getLocale } from "~/utils/client-hints";
import { userPrefs } from "~/utils/cookies.server";
import {
  buildAssetsByStatusChart,
  buildMonthlyGrowthData,
  checklistOptions,
  getCustodiansOrderedByTotalCustodies,
  resolveOnboardingChecklist,
} from "~/utils/dashboard.server";
import { ShelfError, makeShelfError } from "~/utils/error";
import { payload, error } from "~/utils/http.server";
import { parseMarkdownToReact } from "~/utils/md";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

export async function loader({ context, request }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    const { organizationId, currentOrganization, organizations, role } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.dashboard,
        action: PermissionAction.read,
      });

    const twelveMonthsAgo = new Date();
    twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 11);
    twelveMonthsAgo.setDate(1);
    twelveMonthsAgo.setHours(0, 0, 0, 0);

    // Fetch all data in parallel — targeted queries instead of loading all assets
    const [
      // 1a. Aggregated asset stats
      assetAggregation,
      valueKnownAssets,
      // 1b. Assets by status
      statusCounts,
      // 1c. Monthly growth data
      monthlyRows,
      baselineCount,
      // 1d. Top custodians (direct custody)
      directCustodians,
      // 1d. Bookings for custodian merge (ongoing + overdue)
      { bookings: ongoingAndOverdueBookings },
      // Upcoming bookings
      { bookings: upcomingBookings },
      // Overdue bookings
      { bookings: overdueBookings },
      // Active/ongoing bookings
      { bookings: activeBookings },
      // 1e. Newest 5 assets
      newAssets,
      // Upcoming reminders
      upcomingReminders,
      // Announcement
      announcement,
      // KPI counts
      teamMembersCount,
      locationDistribution,
      locationsCount,
      categoriesCount,
      // Onboarding checklist booleans
      checklistData,
      // Cookie
      cookieResult,
    ] = await Promise.all([
      // 1a. Asset count + total valuation
      // QT-aware: multiplies valuation × quantity so qty-tracked assets are not silently underreported.
      // `aggregate({_sum: { valuation }})` would only sum the per-unit price; QT assets with
      // quantity > 1 would silently underreport. `$queryRaw` lets us express the multiplication.
      // Archived assets are excluded from both halves (issue #382) — the dashboard
      // reflects active inventory, mirroring the default-hide on the asset index.
      Promise.all([
        db.asset
          .aggregate({
            where: { organizationId, archivedAt: null },
            _count: { _all: true },
          })
          .catch((cause) => {
            throw new ShelfError({
              cause,
              message: "Failed to load asset aggregation",
              additionalData: { userId, organizationId },
              label: "Dashboard",
            });
          }),
        db
          // `Asset.valuation` is mapped to the DB column `value` (@map),
          // so raw SQL must reference `value`. `COALESCE(quantity, 1)`
          // mirrors `getAssetTotalValue` (which treats nullable quantity
          // as 1, matching the INDIVIDUAL default). No `::bigint` cast —
          // it truncated fractional Float valuations. SUM on a Float ×
          // Int returns `double precision`, which arrives as a JS number.
          .$queryRaw<{ total: number | null }[]>(
            Prisma.sql`
            SELECT COALESCE(SUM(COALESCE(value, 0) * COALESCE(quantity, 1)), 0) AS total
            FROM "Asset"
            WHERE "organizationId" = ${organizationId}
              AND "archivedAt" IS NULL
          `
          )
          .catch((cause) => {
            throw new ShelfError({
              cause,
              message: "Failed to load asset total valuation",
              additionalData: { userId, organizationId },
              label: "Dashboard",
            });
          }),
      ]).then(([countResult, valuationRows]) => ({
        _count: countResult._count,
        totalValuation: Number(valuationRows[0]?.total ?? 0),
      })),

      // 1a. Count of assets with known valuation
      db.asset.count({
        where: { organizationId, valuation: { not: null }, archivedAt: null },
      }),

      // 1b. Assets by status under the display rule. groupBy cannot split on
      // a nullable timestamp, so one runs per side of `outOfServiceAt` and
      // partitionAssetStatusCounts combines them.
      Promise.all([
        db.asset.groupBy({
          by: ["status"],
          where: { organizationId, archivedAt: null, outOfServiceAt: null },
          _count: { _all: true },
        }),
        db.asset.groupBy({
          by: ["status"],
          where: {
            organizationId,
            archivedAt: null,
            outOfServiceAt: { not: null },
          },
          _count: { _all: true },
        }),
      ]).then(([inService, outOfService]) =>
        partitionAssetStatusCounts({
          inService: inService.map((g) => ({
            status: g.status,
            count: g._count._all,
          })),
          outOfService: outOfService.map((g) => ({
            status: g.status,
            count: g._count._all,
          })),
        })
      ),

      // 1c. Monthly asset creation counts (last 12 months)
      // Archived assets count here (issue #382): the chart says when assets
      // were added, so archiving one must not rewrite a past month. Its last
      // point can sit above the active-assets KPI beside it, by design.
      db.$queryRaw<{ month_start: Date; assets_created: number }[]>`
        SELECT date_trunc('month', "createdAt") AS month_start,
               COUNT(*)::int AS assets_created
        FROM "Asset"
        WHERE "organizationId" = ${organizationId}
          AND "createdAt" >= ${twelveMonthsAgo}
        GROUP BY 1
        ORDER BY 1`,

      // 1c. Baseline count (assets before the 12-month window)
      db.asset.count({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: growth history counts every asset ever added, archived included, so past months stay fixed
        where: {
          organizationId,
          createdAt: { lt: twelveMonthsAgo },
        },
      }),

      // 1d. Team members with direct custody counts
      db.teamMember.findMany({
        where: { organizationId, custodies: { some: {} } },
        include: {
          user: {
            select: {
              firstName: true,
              lastName: true,
              displayName: true,
              profilePicture: true,
              email: true,
            },
          },
          _count: { select: { custodies: true } },
        },
        orderBy: { custodies: { _count: "desc" } },
        take: 20,
      }),

      // 1d. Ongoing + overdue bookings for custodian merge
      // The four booking calls below render booking scalars, the custodian and
      // `_count.bookingAssets` — never an asset row — so they all skip the
      // per-booking asset payload.
      getBookings({
        organizationId,
        userId,
        page: 1,
        // `perPage` is clamped to 20 for anything over 100, so the previous
        // `perPage: 1000` merged custodians from the first 20 active bookings
        // only. `takeCap` is the bounded escape hatch that sees them all.
        takeCap: 1000,
        statuses: ["ONGOING", "OVERDUE"],
        includeAssets: false,
        extraInclude: {
          custodianTeamMember: true,
          custodianUser: true,
          _count: { select: { bookingAssets: true } },
        },
      }),

      // Upcoming bookings (RESERVED, starting from now)
      // Both bookingFrom and bookingTo are required for date filtering
      getBookings({
        organizationId,
        userId,
        page: 1,
        perPage: 5,
        statuses: ["RESERVED"],
        bookingFrom: new Date(),
        bookingTo: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        includeAssets: false,
        extraInclude: {
          custodianTeamMember: true,
          custodianUser: true,
          _count: { select: { bookingAssets: true } },
        },
      }),

      // Overdue bookings
      getBookings({
        organizationId,
        userId,
        page: 1,
        perPage: 5,
        statuses: ["OVERDUE"],
        includeAssets: false,
        extraInclude: {
          custodianTeamMember: true,
          custodianUser: true,
          _count: { select: { bookingAssets: true } },
        },
      }),

      // Active/ongoing bookings
      getBookings({
        organizationId,
        userId,
        page: 1,
        perPage: 5,
        statuses: ["ONGOING"],
        includeAssets: false,
        extraInclude: {
          custodianTeamMember: true,
          custodianUser: true,
          _count: { select: { bookingAssets: true } },
        },
      }),

      // 1e. Newest 5 assets (exclude archived — issue #382)
      db.asset
        .findMany({
          where: { organizationId, archivedAt: null },
          orderBy: { createdAt: "desc" },
          take: 5,
          include: {
            category: true,
            custody: { select: { quantity: true } },
            // Model cover image — `<AssetImage>` renders it for assets with
            // no image of their own.
            ...ASSET_MODEL_IMAGE_SELECT,
          },
        })
        .catch((cause) => {
          throw new ShelfError({
            cause,
            message: "Failed to load newest assets",
            additionalData: { userId, organizationId },
            label: "Dashboard",
          });
        }),

      // Upcoming reminders
      getUpcomingRemindersForHomePage({ organizationId }),

      // Announcement
      db.announcement
        .findFirst({
          where: { published: true },
          orderBy: { createdAt: "desc" },
        })
        .catch((cause) => {
          throw new ShelfError({
            cause,
            message: "Failed to load announcement",
            additionalData: { userId, organizationId },
            label: "Dashboard",
          });
        }),

      // KPI: team members
      db.teamMember.count({
        where: { organizationId, deletedAt: null },
      }),

      // Location distribution (top 5)
      //
      // Raw SQL because neither Prisma shape can express what this widget
      // needs. `location._count.assetLocations` cannot exclude archived assets
      // (issue #382) and Prisma cannot order by a FILTERED relation count; a
      // groupBy on the pivot fixes both but counts ROWS, and the pivot is not
      // one row per (asset, location) — its partial uniques allow one manual
      // placement (assetKitId IS NULL) alongside kit-driven rows at the same
      // location, so an asset in a kit could be counted twice. COUNT(DISTINCT)
      // is the only form that gets the number and the ranking right together.
      db
        .$queryRaw<
          { locationId: string; locationName: string; assetCount: number }[]
        >(
          Prisma.sql`
            SELECT al."locationId"                     AS "locationId",
                   l.name                              AS "locationName",
                   COUNT(DISTINCT al."assetId")::int   AS "assetCount"
            FROM "AssetLocation" al
            JOIN "Location" l ON l.id = al."locationId"
            JOIN "Asset" a ON a.id = al."assetId"
            WHERE al."organizationId" = ${organizationId}
              AND a."archivedAt" IS NULL
            GROUP BY al."locationId", l.name
            HAVING COUNT(DISTINCT al."assetId") > 0
            ORDER BY COUNT(DISTINCT al."assetId") DESC
            LIMIT 5
          `
        )
        .catch((cause) => {
          throw new ShelfError({
            cause,
            message: "Failed to load location distribution",
            additionalData: { userId, organizationId },
            label: "Dashboard",
          });
        }),

      // KPI: total locations
      db.location.count({
        where: { organizationId },
      }),

      // KPI: total categories
      db.category.count({
        where: { organizationId },
      }),

      // Onboarding checklist counts
      // Joins this `Promise.all` rather than being awaited after it: nothing
      // above feeds it, so serialising it just added a round trip to the
      // loader's critical path.
      checklistOptions({ organizationId }),

      // Cookie
      userPrefs.parse(request.headers.get("Cookie")).then((c: any) => c || {}),
    ]);

    const totalAssets = assetAggregation._count._all;
    const totalValuation = assetAggregation.totalValuation;

    const onboardingChecklist = {
      hasAssets: totalAssets > 0,
      // `directCustodians` is already the "team members holding custody"
      // query, with the same where clause a custody count would use, and
      // `take: 20` cannot change a `> 0` test.
      hasCustodies: directCustodians.length > 0,
      ...checklistData,
    };
    const { showsChecklist, canImportAssets } =
      await resolveOnboardingChecklist({
        checklistOptions: onboardingChecklist,
        skipOnboardingChecklist: Boolean(cookieResult.skipOnboardingChecklist),
        importEligibility: { organizationId, organizations, userId, role },
      });

    const header: HeaderData = {
      title: "Home",
    };

    return payload({
      header,
      // KPI data
      totalAssets,
      teamMembersCount,
      locationsCount,
      categoriesCount,
      // Widget data
      upcomingBookings,
      overdueBookings,
      activeBookings,
      upcomingReminders,
      locationDistribution,
      // Existing dashboard data
      locale: getLocale(request),
      currency: currentOrganization?.currency,
      totalValuation,
      valueKnownAssets,
      newAssets,
      showsChecklist,
      canImportAssets,
      custodiansData: getCustodiansOrderedByTotalCustodies({
        directCustodians,
        bookings: ongoingAndOverdueBookings as any,
      }),
      assetsByStatus: buildAssetsByStatusChart(statusCounts),
      assetGrowthData: buildMonthlyGrowthData(monthlyRows, baselineCount),
      announcement: announcement
        ? {
            ...announcement,
            content: parseMarkdownToReact(announcement.content),
          }
        : null,
      checklistOptions: onboardingChecklist,
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    throw data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = () => [
  { title: appendToMetaTitle("Home") },
];

export const links: LinksFunction = () => [{ rel: "stylesheet", href: styles }];

export const handle = {
  breadcrumb: () => <Link to="/home">Home</Link>,
};

export default function HomePage() {
  const { showsChecklist } = useLoaderData<typeof loader>();

  return (
    <div>
      <Header> </Header>
      {!showsChecklist ? (
        <div className="pb-8">
          <AnnouncementBar />

          {/* KPI Summary Cards */}
          <div className="mt-4">
            <KpiCards />
          </div>

          {/* Row 1: Trends & Value — wide chart + value card */}
          <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
            <div className="xl:col-span-2">
              <AssetGrowthChart />
            </div>
            <InventoryValueChart />
          </div>

          {/* Widget Grid — 3-column rows */}
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {/* Row 2: Bookings pipeline */}
            <UpcomingBookings />
            <ActiveBookings />
            <OverdueBookings />

            {/* Row 3: Reminders, Status & Locations */}
            <UpcomingReminders />
            <AssetsByStatusChart />
            <LocationDistribution />
          </div>

          {/* Row 4: People & Assets — 2-column */}
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <CustodiansList />
            <NewestAssets />
          </div>
        </div>
      ) : (
        <OnboardingChecklist />
      )}
    </div>
  );
}

export const ErrorBoundary = () => <ErrorContent />;
