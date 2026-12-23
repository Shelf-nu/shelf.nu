/**
 * Tests for {@link buildAssetsByStatusChart}: the legend links each status to
 * the asset index filtered by it, so every entry must carry the raw status
 * filter value beside its friendly label, and each segment must keep its own
 * colour whatever order the counts arrive in. And for
 * {@link countActiveAssetsByDisplayStatus}, the one query the counts come from.
 *
 * @see {@link file://./dashboard.server.ts}
 * @see {@link file://./../components/dashboard/assets-by-status-chart.tsx}
 */
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { partitionAssetStatusCounts } from "~/modules/asset/status-filter";

// why: the status count's raw query is the database's answer; what it asks
// and how its rows are partitioned is the subject.
vi.mock("~/database/db.server", () => ({ db: { $queryRaw: vi.fn() } }));

import { BADGE_COLORS } from "./badge-colors";
import {
  buildAssetsByStatusChart,
  countActiveAssetsByDisplayStatus,
} from "./dashboard.server";

describe("countActiveAssetsByDisplayStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** The query the count ran, nested fragments flattened in. */
  function query() {
    const [strings, ...values] = vi.mocked(db.$queryRaw).mock.calls[0];
    return Prisma.sql(strings as TemplateStringsArray, ...(values as never[]));
  }

  it("groups the workspace's active assets by status and by service state in one query", async () => {
    vi.mocked(db.$queryRaw).mockResolvedValueOnce([
      { status: "AVAILABLE", outOfService: false, count: 7 },
      { status: "AVAILABLE", outOfService: true, count: 3 },
      { status: "IN_CUSTODY", outOfService: true, count: 1 },
      { status: "CHECKED_OUT", outOfService: false, count: 4 },
    ] as never);

    const counts = await countActiveAssetsByDisplayStatus({
      organizationId: "org-1",
      bookableScope: null,
    });

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(query().sql).toMatch(
      /GROUP BY a\.status, \(a\."outOfServiceAt" IS NOT NULL\)/
    );
    expect(query().sql).toMatch(/a\."archivedAt" IS NULL/);
    expect(query().values).toEqual(["org-1"]);
    // The display rule: an out-of-service asset nobody holds reads "Out of
    // service", a held one keeps its status.
    expect(counts).toEqual({
      AVAILABLE: 7,
      IN_CUSTODY: 1,
      CHECKED_OUT: 4,
      OUT_OF_SERVICE: 3,
    });
  });

  it("narrows to a bookable scope with the scope's own SQL", async () => {
    vi.mocked(db.$queryRaw).mockResolvedValueOnce([] as never);

    const counts = await countActiveAssetsByDisplayStatus({
      organizationId: "org-1",
      bookableScope: { holderUserId: "user-1" },
    });

    expect(query().sql).toMatch(/a\."availableToBook" = true/);
    expect(query().values).toEqual(["org-1", "user-1", "user-1", "user-1"]);
    expect(counts).toEqual({
      AVAILABLE: 0,
      IN_CUSTODY: 0,
      CHECKED_OUT: 0,
      OUT_OF_SERVICE: 0,
    });
  });
});

describe("buildAssetsByStatusChart", () => {
  it("keeps the raw status for the filter link beside the friendly label", () => {
    const { chartData } = buildAssetsByStatusChart({
      AVAILABLE: 0,
      IN_CUSTODY: 3,
      CHECKED_OUT: 0,
      OUT_OF_SERVICE: 0,
    });

    expect(chartData).toEqual([
      expect.objectContaining({
        id: "IN_CUSTODY",
        assets: 3,
      }),
    ]);
  });

  it("draws an Out of service segment taken out of Available, so the segments sum to the total", () => {
    // 10 available, 3 of them out of service; 2 in custody, 1 of them out of
    // service; 4 checked out.
    const counts = partitionAssetStatusCounts({
      inService: [
        { status: "AVAILABLE", count: 7 },
        { status: "IN_CUSTODY", count: 1 },
        { status: "CHECKED_OUT", count: 4 },
      ],
      outOfService: [
        { status: "AVAILABLE", count: 3 },
        { status: "IN_CUSTODY", count: 1 },
      ],
    });

    const { chartData } = buildAssetsByStatusChart(counts);

    expect(chartData).toEqual([
      {
        id: "AVAILABLE",
        status: "Available",
        assets: 7,
        color: BADGE_COLORS.green.text,
        chartColor: "green",
      },
      {
        id: "IN_CUSTODY",
        status: "In custody",
        assets: 2,
        color: BADGE_COLORS.blue.text,
        chartColor: "blue",
      },
      {
        id: "CHECKED_OUT",
        status: "Checked out",
        assets: 4,
        color: BADGE_COLORS.violet.text,
        chartColor: "purple",
      },
      {
        id: "OUT_OF_SERVICE",
        status: "Out of service",
        assets: 3,
        color: BADGE_COLORS.red.text,
        chartColor: "red",
      },
    ]);
    expect(chartData.reduce((sum, row) => sum + row.assets, 0)).toBe(16);
  });

  it("gives each segment its own colour, not the colour of its rank", () => {
    // Checked out is the only segment: it is drawn purple, not the first
    // colour of a positional palette.
    const { chartData } = buildAssetsByStatusChart({
      AVAILABLE: 0,
      IN_CUSTODY: 0,
      CHECKED_OUT: 5,
      OUT_OF_SERVICE: 0,
    });

    expect(chartData.map((row) => row.chartColor)).toEqual(["purple"]);
  });
});
