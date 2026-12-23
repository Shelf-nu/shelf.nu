// @vitest-environment node
/**
 * The Issues list reads: which rows each view asks the database for.
 *
 * The real-database suite (`resolution.server.db.test.ts`) runs the same
 * reads on real rows but is skipped without a database. This suite reads the
 * query each call builds: the workspace scope, the status view, the search,
 * the order and the page.
 *
 * @see {@link file://./list.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
  updateCookieWithPerPage: vi.fn(),
}));

// why: the rows live in the database; the query each read builds is the
// output under test
vi.mock("~/database/db.server", () => ({
  db: { problemReport: { findMany: mocks.findMany, count: mocks.count } },
}));

// why: the page size is remembered in a signed cookie; each case decides
// what the member's saved choice is
vi.mock("~/utils/cookies.server", () => ({
  updateCookieWithPerPage: mocks.updateCookieWithPerPage,
}));

import {
  ASSET_OVERVIEW_OPEN_REPORTS_LIMIT,
  PROBLEM_REPORT_SEARCH_MAX_TERMS,
  getOpenProblemReportsForAsset,
  getPaginatedProblemReports,
} from "./list.server";

function list(query = "") {
  return getPaginatedProblemReports({
    organizationId: "org-1",
    request: new Request(`http://localhost/issues${query}`),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findMany.mockResolvedValue([]);
  mocks.count.mockResolvedValue(0);
  mocks.updateCookieWithPerPage.mockResolvedValue({ perPage: 20 });
});

describe("getPaginatedProblemReports", () => {
  it("lists the workspace's open reports by default, newest first", async () => {
    const result = await list();

    const [query] = mocks.findMany.mock.calls[0];
    expect(query.where).toEqual({ organizationId: "org-1", resolvedAt: null });
    expect(query.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(query.take).toBe(20);
    expect(query.skip).toBe(0);
    expect(result.status).toBe("open");
  });

  it("lists resolved reports, or every report, when the view asks", async () => {
    await list("?status=resolved");
    await list("?status=all");

    expect(mocks.findMany.mock.calls[0][0].where).toEqual({
      organizationId: "org-1",
      resolvedAt: { not: null },
    });
    expect(mocks.findMany.mock.calls[1][0].where).toEqual({
      organizationId: "org-1",
    });
  });

  it("counts with the same filter it lists with", async () => {
    await list("?status=resolved&s=lens");

    expect(mocks.count.mock.calls[0][0].where).toEqual(
      mocks.findMany.mock.calls[0][0].where
    );
  });

  it("searches the report text and the asset name, any term matching", async () => {
    await list("?s=lens, tripod");

    const { where } = mocks.findMany.mock.calls[0][0];
    expect(where.organizationId).toBe("org-1");
    expect(where.resolvedAt).toBeNull();
    expect(where.OR).toEqual([
      { content: { contains: "lens", mode: "insensitive" } },
      { asset: { title: { contains: "lens", mode: "insensitive" } } },
      { content: { contains: "tripod", mode: "insensitive" } },
      { asset: { title: { contains: "tripod", mode: "insensitive" } } },
    ]);
  });

  it("matches a quoted term against the whole value only", async () => {
    await list(`?s=${encodeURIComponent('"Lens"')}`);

    const { where } = mocks.findMany.mock.calls[0][0];
    expect(where.OR).toEqual([
      { content: { equals: "Lens", mode: "insensitive" } },
      { asset: { title: { equals: "Lens", mode: "insensitive" } } },
    ]);
  });

  it("keeps a comma inside quotes as part of one term", async () => {
    await list(`?s=${encodeURIComponent('"Camera, Canon", tripod')}`);

    const { where } = mocks.findMany.mock.calls[0][0];
    expect(where.OR).toEqual([
      { content: { equals: "Camera, Canon", mode: "insensitive" } },
      { asset: { title: { equals: "Camera, Canon", mode: "insensitive" } } },
      { content: { contains: "tripod", mode: "insensitive" } },
      { asset: { title: { contains: "tripod", mode: "insensitive" } } },
    ]);
  });

  it("honours a bounded number of search terms however many are sent", async () => {
    const many = Array.from({ length: 4000 }, (_, index) => `t${index}`);

    await list(`?s=${many.join(",")}`);

    const { where } = mocks.findMany.mock.calls[0][0];
    // Two conditions per term: the report text and the asset name.
    expect(where.OR).toHaveLength(PROBLEM_REPORT_SEARCH_MAX_TERMS * 2);
    expect(where.OR[0]).toEqual({
      content: { contains: "t0", mode: "insensitive" },
    });
    expect(mocks.count.mock.calls[0][0].where.OR).toHaveLength(
      PROBLEM_REPORT_SEARCH_MAX_TERMS * 2
    );
  });

  it("pages with the member's page size and reports the page count", async () => {
    mocks.updateCookieWithPerPage.mockResolvedValue({ perPage: 50 });
    mocks.count.mockResolvedValue(120);

    const result = await list("?page=3");

    const [query] = mocks.findMany.mock.calls[0];
    expect(query.take).toBe(50);
    expect(query.skip).toBe(100);
    expect(result).toMatchObject({ page: 3, perPage: 50, totalPages: 3 });
    // Handed back for the route to store, so the choice is remembered.
    expect(result.cookie).toEqual({ perPage: 50 });
  });

  it.each(["0", "-2", "abc", "1.5", "1e300", "100001"])(
    "opens page 1 for the page value %s",
    async (page) => {
      const result = await list(`?page=${page}`);

      expect(mocks.findMany.mock.calls[0][0].skip).toBe(0);
      expect(result.page).toBe(1);
    }
  );

  it("shows the last page when the page asked for is past the end", async () => {
    // Page 2 held one open report and it has just been resolved: 20 remain.
    mocks.count.mockResolvedValue(20);
    mocks.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "report-20" }]);

    const result = await list("?page=2");

    expect(mocks.findMany.mock.calls.map(([query]) => query.skip)).toEqual([
      20, 0,
    ]);
    expect(result.page).toBe(1);
    expect(result.reports).toEqual([{ id: "report-20" }]);
  });

  it("reads once when the list is simply empty", async () => {
    const result = await list("?page=3");

    expect(mocks.findMany).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ reports: [], totalPages: 0 });
  });

  it("never sends an email address with a row", async () => {
    await list();

    const { select } = mocks.findMany.mock.calls[0][0];
    expect(JSON.stringify(select)).not.toContain("email");
  });
});

describe("getOpenProblemReportsForAsset", () => {
  it("reads the asset's open reports in the viewer's workspace", async () => {
    mocks.count.mockResolvedValue(7);

    const result = await getOpenProblemReportsForAsset({
      assetId: "asset-1",
      organizationId: "org-1",
    });

    const [query] = mocks.findMany.mock.calls[0];
    expect(query.where).toEqual({
      assetId: "asset-1",
      organizationId: "org-1",
      resolvedAt: null,
    });
    expect(query.take).toBe(ASSET_OVERVIEW_OPEN_REPORTS_LIMIT);
    expect(query.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(result.total).toBe(7);
  });
});
