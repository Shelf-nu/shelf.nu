/**
 * Asset Activity Summary: archive, reinstate and out-of-service rows.
 *
 * An asset archived or reinstated, taken out of service or put back in
 * service, is part of its history, so the report lists those events as their
 * own rows.
 *
 * @see {@link file://./helpers.server.ts} `assetActivityReport`
 */

import type { ActivityAction, Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

// why: the report reads Prisma; these cases hand it events in memory and
// assert on the rows it builds and the actions it asks for.
vi.mock("~/database/db.server", () => ({
  db: {
    activityEvent: { findMany: vi.fn(), count: vi.fn(), groupBy: vi.fn() },
    asset: { findMany: vi.fn(), findFirst: vi.fn() },
    $queryRaw: vi.fn(),
  },
}));

import { db } from "~/database/db.server";

import { buildReportAssetFilter } from "./asset-filter";
import { assetActivityReport } from "./helpers.server";
import type { ResolvedTimeframe } from "./types";

const ORG = "org-1";

const TIMEFRAME: ResolvedTimeframe = {
  preset: "last_30d",
  label: "Last 30 days",
  from: new Date("2026-10-01T00:00:00Z"),
  to: new Date("2026-10-31T23:59:59Z"),
};

/** An ActivityEvent row as `db.activityEvent.findMany` returns it. */
function event(id: string, action: ActivityAction) {
  return {
    id,
    organizationId: ORG,
    occurredAt: new Date("2026-10-15T10:00:00Z"),
    action,
    assetId: "asset-1",
    actorSnapshot: { firstName: "Sam", lastName: "Mover", displayName: null },
    field: null,
    fromValue: null,
    toValue: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.activityEvent.count).mockResolvedValue(2);
  vi.mocked(db.activityEvent.groupBy).mockResolvedValue([] as never);
  vi.mocked(db.$queryRaw).mockResolvedValue([] as never);
  // `sequentialId` and `qrCodes` go beyond this report's select; a mock
  // ignores the select, so extra fields cost nothing and keep the fixture
  // valid for a select that reads them.
  vi.mocked(db.asset.findMany).mockResolvedValue([
    {
      id: "asset-1",
      organizationId: ORG,
      title: "Pallet 17",
      sequentialId: null,
      qrCodes: [],
      mainImage: null,
      mainImageExpiration: null,
      thumbnailImage: null,
      assetModel: null,
    },
  ] as never);
});

describe("assetActivityReport archive and out-of-service rows", () => {
  it("lists archive and reinstate events as their own rows", async () => {
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([
      event("evt-2", "ASSET_UNARCHIVED"),
      event("evt-1", "ASSET_ARCHIVED"),
    ] as never);

    const { rows } = await assetActivityReport({
      organizationId: ORG,
      timeframe: TIMEFRAME,
    });

    expect(
      rows.map(({ assetName, activityType, description }) => ({
        assetName,
        activityType,
        description,
      }))
    ).toEqual([
      {
        assetName: "Pallet 17",
        activityType: "REINSTATED",
        description: "Reinstated",
      },
      {
        assetName: "Pallet 17",
        activityType: "ARCHIVED",
        description: "Archived",
      },
    ]);

    const [query] = vi.mocked(db.activityEvent.findMany).mock.calls[0];
    expect(query?.where?.action).toEqual({
      in: expect.arrayContaining(["ASSET_ARCHIVED", "ASSET_UNARCHIVED"]),
    });
  });

  it("asks for archive events when the filter bar narrows the assets", async () => {
    await assetActivityReport({
      organizationId: ORG,
      timeframe: TIMEFRAME,
      assetFilter: buildReportAssetFilter({ categoryIds: ["cat-1"] }),
    });

    // The filtered path passes the action list as one bound array.
    const values = vi
      .mocked(db.$queryRaw)
      .mock.calls.flatMap(([query]) => (query as unknown as Prisma.Sql).values);
    const actionLists = values.filter(Array.isArray) as string[][];
    expect(actionLists.length).toBeGreaterThan(0);
    for (const actions of actionLists) {
      expect(actions).toEqual(
        expect.arrayContaining(["ASSET_ARCHIVED", "ASSET_UNARCHIVED"])
      );
    }
  });

  it("lists out-of-service and back-in-service events as their own rows", async () => {
    vi.mocked(db.activityEvent.findMany).mockResolvedValue([
      event("evt-2", "ASSET_BACK_IN_SERVICE"),
      event("evt-1", "ASSET_OUT_OF_SERVICE"),
    ] as never);

    const { rows } = await assetActivityReport({
      organizationId: ORG,
      timeframe: TIMEFRAME,
    });

    expect(
      rows.map(({ activityType, description }) => ({
        activityType,
        description,
      }))
    ).toEqual([
      { activityType: "BACK_IN_SERVICE", description: "Back in service" },
      { activityType: "OUT_OF_SERVICE", description: "Out of service" },
    ]);

    const [query] = vi.mocked(db.activityEvent.findMany).mock.calls[0];
    expect(query?.where?.action).toEqual({
      in: expect.arrayContaining([
        "ASSET_OUT_OF_SERVICE",
        "ASSET_BACK_IN_SERVICE",
      ]),
    });
  });
});
