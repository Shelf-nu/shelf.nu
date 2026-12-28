/**
 * Test suite for the mobile assets-list search resolver.
 *
 * Pins the parity contract: mobile search runs the SAME shared org-scoped
 * UNION (`buildAssetSearchUnion`) the web `getAssets` fetcher uses — one
 * index-driven query instead of the old multi-table OR + narrow/fallback
 * dance. `db.$queryRaw` is mocked so we can assert the resolver threads the
 * UNION's id rows into the Prisma where-fragment, and that the fail-closed
 * behaviour (genuinely-empty vs whitespace-only search) is preserved exactly.
 *
 * @see {@link file://./mobile-asset-search.server.ts}
 * @see {@link file://./../asset/search-union.server.ts}
 */
import type { Prisma } from "@prisma/client";
import { db } from "~/database/db.server";
import { resolveMobileAssetSearchWhere } from "./mobile-asset-search.server";

// @vitest-environment node

// why: the UNION runs as a raw query; mock it to return a known id set so we
// can assert the resolver threads those ids into the Prisma where fragment
// without hitting a real database.
vi.mock("~/database/db.server", () => ({
  db: { $queryRaw: vi.fn() },
}));

describe("resolveMobileAssetSearchWhere", () => {
  const queryRawMock = vi.mocked(db.$queryRaw);
  /** A viewer who may see all custody. */
  const args = { organizationId: "o1", custodySearchScope: "all" as const };

  beforeEach(() => {
    queryRawMock.mockReset().mockResolvedValue([{ id: "a1" }, { id: "a2" }]);
  });

  it("returns no filter and runs no UNION for a truly empty search", async () => {
    await expect(
      resolveMobileAssetSearchWhere({ ...args, search: "" })
    ).resolves.toEqual({});
    expect(queryRawMock).not.toHaveBeenCalled();
  });

  it("matches NOTHING for non-blank input that yields zero terms", async () => {
    // A typed space or bare comma in a debounced type-ahead must not flash
    // the full unfiltered list. `id: { in: [] }` is always false.
    for (const input of ["  , ", "   ", ","]) {
      queryRawMock.mockClear();
      await expect(
        resolveMobileAssetSearchWhere({ ...args, search: input })
      ).resolves.toEqual({ id: { in: [] } });
      expect(queryRawMock).not.toHaveBeenCalled();
    }
  });

  it("resolves a real search to the id set the UNION returns", async () => {
    await expect(
      resolveMobileAssetSearchWhere({ ...args, search: "tripod" })
    ).resolves.toEqual({ id: { in: ["a1", "a2"] } });
    expect(queryRawMock).toHaveBeenCalledTimes(1);
  });

  it("searches the whole workspace, with no asset id limit in the query", async () => {
    await resolveMobileAssetSearchWhere({ ...args, search: "tripod" });

    const [query] = queryRawMock.mock.calls[0] as unknown as [{ sql: string }];
    expect(query.sql).not.toContain("= ANY(");
  });

  it("matches custodian names only on the viewer's own custody when they may not see all custody", async () => {
    await resolveMobileAssetSearchWhere({
      organizationId: "o1",
      search: "alice",
      custodySearchScope: { userId: "viewer-1" },
    });
    const sql = queryRawMock.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toContain('tm."userId" = ?');
    expect(sql.values).toContain("viewer-1");
  });

  it("matches every custodian's name for a viewer who sees all custody", async () => {
    await resolveMobileAssetSearchWhere({ ...args, search: "alice" });
    const sql = queryRawMock.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).not.toContain('tm."userId" = ?');
  });

  it("returns an always-false id filter when the UNION finds no matches", async () => {
    queryRawMock.mockResolvedValue([]);
    await expect(
      resolveMobileAssetSearchWhere({ ...args, search: "zzz" })
    ).resolves.toEqual({ id: { in: [] } });
  });

  it("normalizes terms the same way as web search (lowercase, comma-split)", async () => {
    // Structural pin only — the actual normalization lives in
    // splitAssetSearchTerms (search.server.ts) and is exercised there. This
    // just confirms the resolver still calls through to the UNION for
    // multi-term, mixed-case input rather than short-circuiting.
    await expect(
      resolveMobileAssetSearchWhere({
        ...args,
        search: "  Tripod, Canon ",
      })
    ).resolves.toEqual({ id: { in: ["a1", "a2"] } });
    expect(queryRawMock).toHaveBeenCalledTimes(1);
  });

  it("id-shaped searches now resolve via the same single UNION (superset, pre-approved)", async () => {
    // Previously ID-shaped terms took a narrow 5-column fast path with a
    // full-clause fallback on zero rows. The UNION always searches all 11
    // sources in one query, so an ID-shaped search now returns the (larger,
    // more correct) full result set directly — no second query.
    await expect(
      resolveMobileAssetSearchWhere({
        ...args,
        search: "SAM-0001",
      })
    ).resolves.toEqual({ id: { in: ["a1", "a2"] } });
    expect(queryRawMock).toHaveBeenCalledTimes(1);
  });
});
