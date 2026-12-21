import { describe, expect, it, beforeEach, vi } from "vitest";

// why: testing location valuation and unit counts without a database. The
// individual assets are summed in SQL (`$queryRaw`, because Prisma's
// `aggregate({_sum})` cannot sum across the join) and the pools are read as
// rows, so the mock surface mirrors both reads. (Column is `value`, not
// `valuation`: `Asset.valuation` is `@map("value")` in schema.prisma.)
vi.mock("~/database/db.server", () => ({
  db: {
    $queryRaw: vi.fn(),
    asset: { findMany: vi.fn() },
    assetLocation: { findMany: vi.fn() },
  },
}));

const { db } = await import("~/database/db.server");
const { getLocationTotalValuation, getPoolUnitsAtLocationByAsset } =
  await import("./service.server");

const queryRawMock = vi.mocked(db.$queryRaw);
const poolsMock = vi.mocked(db.asset.findMany);
const placementsMock = vi.mocked(db.assetLocation.findMany);

/** The narrow pool row the valuation reads. */
type PoolRow = {
  valuation: number | null;
  quantity: number | null;
  assetLocations: Array<{
    locationId: string;
    quantity: number;
    assetKitId: string | null;
  }>;
};

/**
 * Sets the pools the valuation reads. The fixture is the narrow select;
 * `findMany`'s declared type is the full Asset row, so it is widened only at
 * the mock boundary.
 */
function mockPools(pools: PoolRow[]) {
  poolsMock.mockResolvedValue(
    pools as unknown as Awaited<ReturnType<typeof db.asset.findMany>>
  );
}

/** The SQL text of the individual-assets query. */
function individualsSql() {
  // `Prisma.sql` is a template object; its joined strings are the SQL text.
  return (queryRawMock.mock.calls[0][0] as { strings: string[] }).strings.join(
    "?"
  );
}

describe("getLocationTotalValuation", () => {
  beforeEach(() => {
    queryRawMock.mockReset();
    poolsMock.mockReset();
    mockPools([]);
  });

  it("returns the value of the individual assets at the location", async () => {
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
    expect(individualsSql()).not.toContain("::bigint");
  });

  it("returns 0 when nothing is placed at the location", async () => {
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

    expect(individualsSql()).toContain('a."archivedAt" IS NULL');
    expect(poolsMock.mock.calls[0][0]?.where).toMatchObject({
      archivedAt: null,
    });
  });

  it("sums each individual asset once, by its mapped value column", async () => {
    queryRawMock.mockResolvedValue([{ total: 490 }]);

    await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    const sql = individualsSql();
    expect(sql).toContain("SUM(COALESCE(a.value, 0))");
    expect(sql).toContain(`a."type" = 'INDIVIDUAL'`);
    // An EXISTS, not a join: an asset is summed once whatever its rows.
    expect(sql).toMatch(/EXISTS \(\s+SELECT 1 FROM "AssetLocation" al/);
    expect(sql).toMatch(/al\."locationId" = \?/);
  });

  it("scopes both reads to the caller's workspace and the location", async () => {
    queryRawMock.mockResolvedValue([{ total: 0 }]);

    await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    const query = queryRawMock.mock.calls[0][0] as {
      strings: string[];
      values: unknown[];
    };
    expect(query.strings.join("?")).toContain('a."organizationId" = ?');
    expect(query.strings.join("?")).toContain('al."organizationId" = ?');
    expect(query.values).toEqual(["org-1", "loc-123", "org-1"]);
    expect(poolsMock.mock.calls[0][0]?.where).toMatchObject({
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      assetLocations: { some: { locationId: "loc-123" } },
    });
  });

  it("values a pool at the units placed at this location only", async () => {
    // A pool of 14 at $5 with 10 here and 4 elsewhere is worth 10 units here.
    queryRawMock.mockResolvedValue([{ total: 0 }]);
    mockPools([
      {
        valuation: 5,
        quantity: 14,
        assetLocations: [
          { locationId: "loc-123", quantity: 10, assetKitId: null },
          { locationId: "loc-other", quantity: 4, assetKitId: null },
        ],
      },
    ]);

    const total = await getLocationTotalValuation({
      locationId: "loc-123",
      organizationId: "org-1",
    });

    expect(total).toBe(50);
  });

  it("values a kit's units once when the hand placements already claim them", async () => {
    // Pool 10 at $3: Warehouse 8 and Van 2 by hand, a 2-unit kit at Van. Van
    // holds 2 units, not 4. An individual asset worth $100 is there too.
    queryRawMock.mockResolvedValue([{ total: 100 }]);
    mockPools([
      {
        valuation: 3,
        quantity: 10,
        assetLocations: [
          { locationId: "warehouse", quantity: 8, assetKitId: null },
          { locationId: "van", quantity: 2, assetKitId: null },
          { locationId: "van", quantity: 2, assetKitId: "ak-1" },
        ],
      },
    ]);

    const total = await getLocationTotalValuation({
      locationId: "van",
      organizationId: "org-1",
    });

    expect(total).toBe(106);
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
});
