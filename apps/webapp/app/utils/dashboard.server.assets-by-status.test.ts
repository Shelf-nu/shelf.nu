/**
 * Tests for {@link buildAssetsByStatusChart}: the legend links each status to
 * the asset index filtered by it, so every entry must carry the raw status
 * filter value beside its friendly label, and each segment must keep its own
 * colour whatever order the counts arrive in.
 *
 * @see {@link file://./dashboard.server.ts}
 * @see {@link file://./../components/dashboard/assets-by-status-chart.tsx}
 */
import { describe, expect, it, vi } from "vitest";
import { partitionAssetStatusCounts } from "~/modules/asset/status-filter";

// why: imported by the module under test; nothing here may reach the database.
vi.mock("~/database/db.server", () => ({ db: {} }));

import { BADGE_COLORS } from "./badge-colors";
import { buildAssetsByStatusChart } from "./dashboard.server";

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
