// @vitest-environment node
/**
 * The out-of-service status filter and counts, on a real database.
 *
 * The CI suites assert the SQL text of the advanced index, the model rollup
 * and the report KPIs; only Postgres can say the text runs and selects the
 * right rows. Here it answers, over one fixture workspace:
 *
 * - the advanced index (`buildAdvancedAssetsQuery` over `generateWhereClause`):
 *   Available leaves out out-of-service assets, Out of service lists every
 *   one whatever its status, for is / is not / contains any, and the payload
 *   carries the three out-of-service fields;
 * - a Base or Self service member's list scope still shows a bookable
 *   out-of-service asset;
 * - the simple index's select-all `where` selects the same sets;
 * - the model rollup's four status counts partition the model's assets;
 * - the Asset Inventory report's Prisma rows and raw-SQL value KPI agree under
 *   the status filter.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `OUT_OF_SERVICE_TEST_DATABASE_URL` is set. It creates its own user and
 * workspace and deletes them at the end:
 *
 *   OUT_OF_SERVICE_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/asset/out-of-service-filters.db.test.ts
 *
 * @see {@link file://./query.server.ts} `addEnumFilter`
 * @see {@link file://./../asset-model/rollup.server.ts} `getAssetModelRollup`
 * @see {@link file://./../reports/helpers.server.ts} `assetInventoryReport`
 */

import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as RollupModule from "~/modules/asset-model/rollup.server";
import type * as ReportFilter from "~/modules/reports/asset-filter";
import type * as ReportHelpers from "~/modules/reports/helpers.server";
import type * as FilterParsing from "./filter-parsing";
import type { BookableListScope } from "./list-scope.server";
import type * as ListWhere from "./list-where.server";
import type * as Query from "./query.server";
import type { AdvancedIndexAsset } from "./types";

const DATABASE_URL = process.env.OUT_OF_SERVICE_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)(
  "out-of-service status filter and counts (real database)",
  () => {
    let db: typeof DbModule.db;
    let query: typeof Query;
    let filterParsing: typeof FilterParsing;
    let listWhere: typeof ListWhere;
    let rollup: typeof RollupModule;
    let reportFilter: typeof ReportFilter;
    let reportHelpers: typeof ReportHelpers;

    const stamp = Date.now().toString(36);
    const SINCE = new Date("2026-11-30T09:00:00Z");
    let userId = "";
    let organizationId = "";
    let assetModelId = "";

    /** Asset ids by role in the fixture; every one carries the model. */
    const assets = {
      available: "",
      broken: "",
      heldBroken: "",
      checkedOut: "",
      unbookableBroken: "",
      archivedBroken: "",
    };

    beforeAll(async () => {
      // The test environment points Prisma at a placeholder; the client is
      // built on first import, so switch the URL before importing anything.
      process.env.DATABASE_URL = DATABASE_URL ?? "";
      process.env.DIRECT_URL = DATABASE_URL ?? "";
      delete (globalThis as { __db__?: unknown }).__db__;

      ({ db } = await import("~/database/db.server"));
      query = await import("./query.server");
      filterParsing = await import("./filter-parsing");
      listWhere = await import("./list-where.server");
      rollup = await import("~/modules/asset-model/rollup.server");
      reportFilter = await import("~/modules/reports/asset-filter");
      reportHelpers = await import("~/modules/reports/helpers.server");

      userId = (
        await db.user.create({
          data: {
            email: `out-of-service-filters-${stamp}@example.com`,
            firstName: "OutOfService",
            lastName: "Filters",
          },
        })
      ).id;
      organizationId = (
        await db.organization.create({
          data: { name: `ZZ Out of service filters ${stamp}`, userId },
        })
      ).id;
      assetModelId = (
        await db.assetModel.create({
          data: { name: "ZZ Broken Model", organizationId, userId },
        })
      ).id;

      const newAsset = async (
        title: string,
        data: Omit<
          Prisma.AssetUncheckedCreateInput,
          "title" | "userId" | "organizationId"
        >
      ) =>
        (
          await db.asset.create({
            data: {
              title,
              userId,
              organizationId,
              assetModelId,
              valuation: 10,
              ...data,
            },
          })
        ).id;

      assets.available = await newAsset("ZZ Available Camera", {});
      assets.broken = await newAsset("ZZ Broken Camera", {
        outOfServiceAt: SINCE,
        outOfServiceReason: "Cracked lens",
        outOfServiceUntil: new Date("2026-12-15T00:00:00Z"),
      });
      // Status written directly: the filters read the column, not how it
      // got there.
      assets.heldBroken = await newAsset("ZZ Held Broken Camera", {
        status: "IN_CUSTODY",
        outOfServiceAt: SINCE,
        outOfServiceReason: "Battery swollen",
      });
      assets.checkedOut = await newAsset("ZZ Checked Out Camera", {
        status: "CHECKED_OUT",
      });
      assets.unbookableBroken = await newAsset("ZZ Unbookable Broken Camera", {
        availableToBook: false,
        outOfServiceAt: SINCE,
        outOfServiceReason: "Waiting for parts",
      });
      assets.archivedBroken = await newAsset("ZZ Archived Broken Camera", {
        outOfServiceAt: SINCE,
        outOfServiceReason: "Written off",
        archivedAt: SINCE,
      });
    }, 60_000);

    afterAll(async () => {
      if (!db) return;
      if (organizationId) {
        await db.organization.delete({ where: { id: organizationId } });
        await db.$executeRawUnsafe(
          `DROP SEQUENCE IF EXISTS "org_${organizationId}_asset_sequence"`
        );
      }
      if (userId) await db.user.delete({ where: { id: userId } });
      await db.$disconnect();
    }, 60_000);

    /** Runs the advanced index over a `status=...` URL and returns its rows. */
    async function advancedIndex(
      statusParam: string,
      bookableScope: BookableListScope | null = null
    ) {
      const parsedFilters = filterParsing.parseFilters(statusParam, [
        { name: "status", visible: true, position: 0 },
      ]);
      const { orderByInner, customFieldSortings } = query.parseSortingOptions(
        []
      );
      const [row] = await db.$queryRaw<
        { total_count: number; assets: AdvancedIndexAsset[] }[]
      >(
        query.buildAdvancedAssetsQuery({
          whereClause: query.generateWhereClause(
            organizationId,
            null,
            parsedFilters,
            undefined,
            bookableScope
          ),
          orderByInner,
          customFieldSortings,
          sortBy: [],
          parsedFilters,
          withBookings: false,
          withBarcodes: false,
          withLastAuditDate: false,
          paginationClause: Prisma.empty,
        })
      );
      return row?.assets ?? [];
    }

    /** The ids of `rows`, sorted, for set comparisons. */
    const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id).sort();
    const sorted = (...ids: string[]) => [...ids].sort();

    it.each([
      ["status=is:AVAILABLE", () => [assets.available]],
      [
        "status=is:OUT_OF_SERVICE",
        () => [assets.broken, assets.heldBroken, assets.unbookableBroken],
      ],
      [
        "status=isNot:AVAILABLE",
        () => [
          assets.broken,
          assets.heldBroken,
          assets.checkedOut,
          assets.unbookableBroken,
        ],
      ],
      [
        "status=isNot:OUT_OF_SERVICE",
        () => [assets.available, assets.checkedOut],
      ],
      ["status=is:IN_CUSTODY", () => [assets.heldBroken]],
      [
        "status=containsAny:IN_CUSTODY,OUT_OF_SERVICE",
        () => [assets.broken, assets.heldBroken, assets.unbookableBroken],
      ],
      [
        "status=containsAny:AVAILABLE,CHECKED_OUT",
        () => [assets.available, assets.checkedOut],
      ],
    ])("the advanced index answers %s", async (statusParam, expected) => {
      expect(idsOf(await advancedIndex(statusParam))).toEqual(
        sorted(...expected())
      );
    });

    it("carries the out-of-service fields in the advanced payload", async () => {
      const [broken] = (await advancedIndex("status=is:OUT_OF_SERVICE")).filter(
        (a) => a.id === assets.broken
      );

      expect(new Date(broken.outOfServiceAt as string).toISOString()).toBe(
        SINCE.toISOString()
      );
      expect(broken.outOfServiceReason).toBe("Cracked lens");
      expect(broken.outOfServiceUntil).toBe("2026-12-15");
    });

    it("still shows a bookable out-of-service asset to a Base or Self service member", async () => {
      const scope = { holderUserId: "someone-else" };

      expect(
        idsOf(await advancedIndex("status=is:OUT_OF_SERVICE", scope))
      ).toEqual(sorted(assets.broken, assets.heldBroken));
    });

    it.each([
      ["status=AVAILABLE", () => [assets.available]],
      [
        "status=OUT_OF_SERVICE",
        () => [assets.broken, assets.heldBroken, assets.unbookableBroken],
      ],
      ["status=IN_CUSTODY", () => [assets.heldBroken]],
    ])("the simple index select-all answers %s", async (params, expected) => {
      const where = await listWhere.getAssetListWhereForSelectAll({
        organizationId,
        currentSearchParams: params,
        allowedTeamMemberIds: "all",
        custodySearchScope: "all",
        bookableScope: null,
        locationIdsOverride: undefined,
        honorArchivedView: false,
        honorLowStockFilter: true,
        honorIdFilter: true,
      });
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: the select-all where carries archivedAt itself
      const rows = await db.asset.findMany({ where, select: { id: true } });

      expect(idsOf(rows)).toEqual(sorted(...expected()));
    });

    it("partitions the model rollup's assets into four status counts", async () => {
      const { rows } = await rollup.getAssetModelRollup({
        organizationId,
        search: null,
        custodySearchScope: "all",
        filters: [],
        page: 1,
        perPage: 20,
      });
      const row = rows.find((r) => r.assetModelId === assetModelId);

      expect(row).toMatchObject({
        matchingAssets: 5,
        available: 1,
        outOfService: 2,
        inCustody: 1,
        checkedOut: 1,
        notBookable: 1,
      });
    });

    it("narrows the rollup to out-of-service assets under the Out of service filter", async () => {
      const { rows } = await rollup.getAssetModelRollup({
        organizationId,
        search: null,
        custodySearchScope: "all",
        filters: filterParsing.parseFilters("status=is:OUT_OF_SERVICE", [
          { name: "status", visible: true, position: 0 },
        ]),
        page: 1,
        perPage: 20,
      });

      expect(rows.find((r) => r.assetModelId === assetModelId)).toMatchObject({
        matchingAssets: 3,
        available: 0,
        outOfService: 2,
        inCustody: 1,
        checkedOut: 0,
      });
    });

    it("keeps the inventory report's rows and value KPI on the same assets under the status filter", async () => {
      const report = await reportHelpers.assetInventoryReport({
        organizationId,
        currency: "USD",
        assetFilter: reportFilter.buildReportAssetFilter({
          statuses: ["OUT_OF_SERVICE"],
        }),
      });
      const kpi = (id: string) =>
        report.kpis.find((k) => k.id === id)?.rawValue;

      expect(report.totalRows).toBe(3);
      expect(kpi("total_value")).toBe(30);
      expect(kpi("available_count")).toBe(0);
      expect(kpi("out_of_service_count")).toBe(2);
      expect(kpi("in_custody_count")).toBe(1);

      const available = await reportHelpers.assetInventoryReport({
        organizationId,
        currency: "USD",
        assetFilter: reportFilter.buildReportAssetFilter({
          statuses: ["AVAILABLE"],
        }),
      });
      expect(available.rows.map((r) => r.assetId)).toEqual([assets.available]);
      expect(available.kpis.find((k) => k.id === "total_value")?.rawValue).toBe(
        10
      );
    });
  }
);
