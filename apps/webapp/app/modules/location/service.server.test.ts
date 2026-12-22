import { describe, expect, it, beforeEach, vi } from "vitest";

import { ShelfError } from "~/utils/error";

// why: testing the location's value and unit counts without a database. The
// value is one aggregate (`$queryRaw`, because Prisma's `aggregate({_sum})`
// cannot multiply across the join); the per-pool count reads placement rows.
// The mock surface mirrors both reads. The SQL itself runs against a real
// database in `test/db/location-valuation.db.test.ts`. (Column is `value`,
// not `valuation`: `Asset.valuation` is `@map("value")` in schema.prisma.)
vi.mock("~/database/db.server", () => ({
  db: {
    $queryRaw: vi.fn(),
    assetLocation: { findMany: vi.fn() },
  },
}));

const { db } = await import("~/database/db.server");
const { getLocationTotalValuation, getPoolUnitsAtLocationByAsset } =
  await import("./service.server");

const queryRawMock = vi.mocked(db.$queryRaw);
const placementsMock = vi.mocked(db.assetLocation.findMany);

/** The SQL text of the valuation query. */
function valuationSql() {
  // `Prisma.sql` is a template object; its joined strings are the SQL text.
  return (queryRawMock.mock.calls[0][0] as { strings: string[] }).strings.join(
    "?"
  );
}

describe("getLocationTotalValuation", () => {
  beforeEach(() => {
    queryRawMock.mockReset();
  });

  it("returns the total the query sums for the location", async () => {
    // Postgres returns `double precision` for SUM(float * int).
    queryRawMock.mockResolvedValue([{ total: 1234 }]);

    const total = await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    expect(queryRawMock).toHaveBeenCalledTimes(1);
    expect(total).toBe(1234);
  });

  it("preserves fractional totals (no ::bigint truncation)", async () => {
    queryRawMock.mockResolvedValue([{ total: 99.5 }]);

    const total = await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    expect(total).toBe(99.5);
    expect(valuationSql()).not.toContain("::bigint");
  });

  it("returns 0 when the raw query returns no rows", async () => {
    queryRawMock.mockResolvedValue([]);

    const total = await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    expect(total).toBe(0);
  });

  it("leaves archived assets out of the value stored at the location", async () => {
    queryRawMock.mockResolvedValue([{ total: 10 }]);

    await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    expect(valuationSql()).toContain('a."archivedAt" IS NULL');
  });

  it("values the units at this location, with shared units counted once", async () => {
    queryRawMock.mockResolvedValue([{ total: 490 }]);

    await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    const sql = valuationSql();
    // The mapped column, not the Prisma field name.
    expect(sql).toContain("COALESCE(a.value, 0)");
    // Hand-placed and kit units are told apart per location.
    expect(sql).toContain('FILTER (WHERE al."assetKitId" IS NULL)');
    expect(sql).toContain('FILTER (WHERE al."assetKitId" IS NOT NULL)');
    expect(sql).toContain('GROUP BY al."assetId", al."locationId"');
    // Shared units are handed out in location id order, as the helper does.
    expect(sql).toContain('ORDER BY placed."locationId" COLLATE "C"');
    // Only this location's units are valued, never more than the stock.
    expect(sql).toMatch(/WHERE shared\."locationId" = \?/);
    expect(sql).toMatch(/LEAST\(\s+a\.quantity,/);
    // One item is one unit, whatever quantity its row carries.
    expect(sql).toContain(
      `WHEN a."type" = 'INDIVIDUAL' THEN LEAST(1, shared.manual + shared.kit)`
    );
    // No stock recorded on a pool: the rows here as they are.
    expect(sql).toContain(
      "WHEN a.quantity IS NULL THEN shared.manual + shared.kit"
    );
  });

  it("scopes the placements to the caller's workspace", async () => {
    queryRawMock.mockResolvedValue([{ total: 0 }]);

    await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    const query = queryRawMock.mock.calls[0][0] as {
      strings: string[];
      values: unknown[];
    };
    const sql = query.strings.join("?");
    expect(sql).toContain('al."organizationId" = ?');
    expect(sql).toContain('here."organizationId" = ?');
    expect(query.values).toEqual(["org-1", "loc-123", "org-1", "loc-123"]);
  });
});

describe("getPoolUnitsAtLocationByAsset", () => {
  beforeEach(() => {
    placementsMock.mockReset();
  });

  it("counts each pool's units at the location from its rows everywhere", async () => {
    // Filters, pool 10: Warehouse 8 and Van 2 by hand, a 2-unit kit at Van.
    // Tape, pool 20: 5 by hand at Van and a 3-unit kit there, nothing else.
    placementsMock.mockResolvedValue([
      {
        assetId: "filters",
        locationId: "warehouse",
        quantity: 8,
        assetKitId: null,
      },
      { assetId: "filters", locationId: "van", quantity: 2, assetKitId: null },
      {
        assetId: "filters",
        locationId: "van",
        quantity: 2,
        assetKitId: "ak-1",
      },
      { assetId: "tape", locationId: "van", quantity: 5, assetKitId: null },
      { assetId: "tape", locationId: "van", quantity: 3, assetKitId: "ak-2" },
    ] as unknown as Awaited<ReturnType<typeof db.assetLocation.findMany>>);

    const units = await getPoolUnitsAtLocationByAsset({
      pools: [
        { id: "filters", quantity: 10 },
        { id: "tape", quantity: 20 },
        { id: "gone", quantity: 4 },
      ],
      locationId: "van",
      organizationId: "org-1",
    });

    expect(units).toEqual(
      new Map([
        ["filters", 2],
        ["tape", 8],
        ["gone", 0],
      ])
    );
    expect(placementsMock.mock.calls[0][0]?.where).toEqual({
      organizationId: "org-1",
      assetId: { in: ["filters", "tape", "gone"] },
    });
  });

  it("reads nothing when the page has no pools", async () => {
    const units = await getPoolUnitsAtLocationByAsset({
      pools: [],
      locationId: "van",
      organizationId: "org-1",
    });

    expect(units).toEqual(new Map());
    expect(placementsMock).not.toHaveBeenCalled();
  });

  it("reports a failed read as a ShelfError", async () => {
    placementsMock.mockRejectedValue(new Error("connection lost"));

    await expect(
      getPoolUnitsAtLocationByAsset({
        pools: [{ id: "filters", quantity: 10 }],
        locationId: "van",
        organizationId: "org-1",
      })
    ).rejects.toBeInstanceOf(ShelfError);
  });
});
