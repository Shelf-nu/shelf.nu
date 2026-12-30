/**
 * The mobile audit detail says which of the audit's assets are archived and
 * which are out of service.
 *
 * An audit keeps the assets it was created with, and one of them can be
 * archived or taken out of service afterwards. The app badges archived rows
 * "Archived" and says "Out of service" on an out-of-service row's meta line,
 * which it can only do if every expected asset and every scan carries both
 * stamps. The consumer side of the out-of-service stamp is
 * `apps/companion/lib/out-of-service.test.ts` ("audit row" cases).
 *
 * @see {@link file://../../../app/routes/api+/mobile+/audits.$auditId.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mobileUserContext } from "@helpers/mobile-user-context";

// @vitest-environment node

// why: token auth needs Supabase; this suite is about the response shape
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(async () => ({ user: { id: "caller" } })),
  requireOrganizationAccess: vi.fn(async () => "org-1"),
  requireMobilePermission: vi.fn(async () => undefined),
  getMobileUserContext: vi.fn(),
}));

// why: the audit reads are database work; they return a fixed audit here
vi.mock("~/modules/audit/service.server", () => ({
  getAuditSessionDetails: vi.fn(),
  getAuditScans: vi.fn(),
  getAuditResult: vi.fn(async () => ({
    expected: 0,
    located: 0,
    found: 0,
    countedShort: 0,
    notCounted: 0,
    missing: 0,
    unexpected: 0,
    units: null,
    unitsAtCompletion: null,
    isAuditCompleted: false,
  })),
  requireAuditAssignee: vi.fn(async () => undefined),
}));

// why: the state stamps come from one asset read keyed on the audit's ids
vi.mock("~/database/db.server", () => ({
  db: { asset: { findMany: vi.fn() } },
}));

import { db } from "~/database/db.server";
import { getMobileUserContext } from "~/modules/api/mobile-auth.server";
import {
  getAuditScans,
  getAuditSessionDetails,
} from "~/modules/audit/service.server";
import { loader } from "~/routes/api+/mobile+/audits.$auditId";

const ARCHIVED_AT = new Date("2026-10-09T13:44:00.000Z");
const OUT_OF_SERVICE_AT = new Date("2026-11-30T09:15:00.000Z");

/** An expected asset row as the audit service returns it. */
const expected = (id: string) => ({
  id,
  name: id,
  auditAssetId: `aa-${id}`,
  mainImage: null,
  thumbnailImage: null,
  locationName: null,
  categoryName: null,
  custodianName: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMobileUserContext).mockResolvedValue(
    mobileUserContext({ roles: ["ADMIN"] }) as never
  );
});

/** Loads the audit and returns the payload's asset rows. */
async function load() {
  const response = (await loader({
    request: new Request(
      "http://localhost/api/mobile/audits/audit-1?orgId=org-1",
      {
        headers: { Authorization: "Bearer t" },
      }
    ),
    params: { auditId: "audit-1" },
    context: {},
  } as never)) as unknown as {
    data: {
      expectedAssets: {
        id: string;
        archivedAt: string | null;
        outOfServiceAt: string | null;
      }[];
      existingScans: {
        assetId: string | null;
        archivedAt: string | null;
        outOfServiceAt: string | null;
      }[];
    };
  };
  return response.data;
}

describe("GET /api/mobile/audits/:auditId archive stamps", () => {
  beforeEach(() => {
    vi.mocked(getAuditSessionDetails).mockResolvedValue({
      session: {
        id: "audit-1",
        name: "Shelf check",
        description: null,
        status: "ACTIVE",
        expectedAssetCount: 2,
        foundAssetCount: 1,
        missingAssetCount: 0,
        unexpectedAssetCount: 0,
        dueDate: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date("2026-10-01T00:00:00.000Z"),
        createdBy: null,
        assignments: [],
      },
      expectedAssets: [expected("asset-active"), expected("asset-archived")],
    } as never);
    vi.mocked(getAuditScans).mockResolvedValue([
      {
        id: "scan-1",
        code: "qr-1",
        assetId: "asset-archived",
        assetTitle: "asset-archived",
        isExpected: true,
        scannedAt: new Date("2026-10-02T00:00:00.000Z"),
        auditAssetId: "aa-asset-archived",
        assetLocationName: null,
        assetDeleted: false,
        auditNotesCount: 0,
        auditImagesCount: 0,
      },
    ] as never);
    vi.mocked(db.asset.findMany).mockResolvedValue([
      { id: "asset-archived", archivedAt: ARCHIVED_AT },
    ] as never);
  });

  it("stamps the archived expected asset and leaves the active one null", async () => {
    const body = await load();

    expect(body.expectedAssets.map((a) => [a.id, a.archivedAt])).toEqual([
      ["asset-active", null],
      ["asset-archived", ARCHIVED_AT.toISOString()],
    ]);
  });

  it("stamps a scan of an archived asset", async () => {
    const body = await load();

    expect(body.existingScans.map((s) => [s.assetId, s.archivedAt])).toEqual([
      ["asset-archived", ARCHIVED_AT.toISOString()],
    ]);
  });

  it("reads the stamps once, org-scoped, for the audit's own assets", async () => {
    await load();

    expect(db.asset.findMany).toHaveBeenCalledTimes(1);
    expect(db.asset.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        AND: [
          {
            OR: [
              { archivedAt: { not: null } },
              { outOfServiceAt: { not: null } },
            ],
          },
          {
            OR: [
              { auditEntries: { some: { auditSessionId: "audit-1" } } },
              { auditScans: { some: { auditSessionId: "audit-1" } } },
            ],
          },
        ],
      },
      select: { id: true, archivedAt: true, outOfServiceAt: true },
    });
  });
});

describe("GET /api/mobile/audits/:auditId out-of-service stamps", () => {
  beforeEach(() => {
    vi.mocked(getAuditSessionDetails).mockResolvedValue({
      session: {
        id: "audit-1",
        name: "Shelf check",
        description: null,
        status: "ACTIVE",
        expectedAssetCount: 3,
        foundAssetCount: 1,
        missingAssetCount: 0,
        unexpectedAssetCount: 0,
        dueDate: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date("2026-10-01T00:00:00.000Z"),
        createdBy: null,
        assignments: [],
      },
      expectedAssets: [
        expected("asset-in-service"),
        expected("asset-out-of-service"),
        expected("asset-archived-and-out"),
      ],
    } as never);
    vi.mocked(getAuditScans).mockResolvedValue([
      {
        id: "scan-1",
        code: "qr-1",
        assetId: "asset-out-of-service",
        assetTitle: "asset-out-of-service",
        isExpected: true,
        scannedAt: new Date("2026-12-01T00:00:00.000Z"),
        auditAssetId: "aa-asset-out-of-service",
        assetLocationName: null,
        assetDeleted: false,
        auditNotesCount: 0,
        auditImagesCount: 0,
      },
      {
        id: "scan-2",
        code: "qr-2",
        // `getAuditScans` sends a scan of a deleted asset with an empty id.
        assetId: "",
        assetTitle: "Deleted thing",
        isExpected: false,
        scannedAt: new Date("2026-12-01T00:00:00.000Z"),
        auditAssetId: null,
        assetLocationName: null,
        assetDeleted: true,
        auditNotesCount: 0,
        auditImagesCount: 0,
      },
    ] as never);
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        id: "asset-out-of-service",
        archivedAt: null,
        outOfServiceAt: OUT_OF_SERVICE_AT,
      },
      {
        id: "asset-archived-and-out",
        archivedAt: ARCHIVED_AT,
        outOfServiceAt: OUT_OF_SERVICE_AT,
      },
    ] as never);
  });

  it("stamps every expected asset, null for one in service", async () => {
    const body = await load();

    expect(
      body.expectedAssets.map((a) => [a.id, a.archivedAt, a.outOfServiceAt])
    ).toEqual([
      ["asset-in-service", null, null],
      ["asset-out-of-service", null, OUT_OF_SERVICE_AT.toISOString()],
      [
        "asset-archived-and-out",
        ARCHIVED_AT.toISOString(),
        OUT_OF_SERVICE_AT.toISOString(),
      ],
    ]);
  });

  it("stamps a scan of an out-of-service asset and leaves a deleted one null", async () => {
    const body = await load();

    expect(
      body.existingScans.map((s) => [s.assetId, s.outOfServiceAt])
    ).toEqual([
      ["asset-out-of-service", OUT_OF_SERVICE_AT.toISOString()],
      ["", null],
    ]);
  });

  it("reads both stamps in the one org-scoped read", async () => {
    await load();

    expect(db.asset.findMany).toHaveBeenCalledTimes(1);
    const [args] = vi.mocked(db.asset.findMany).mock.calls[0]!;
    expect(args).toMatchObject({
      where: {
        organizationId: "org-1",
        AND: expect.arrayContaining([
          {
            OR: [
              { archivedAt: { not: null } },
              { outOfServiceAt: { not: null } },
            ],
          },
        ]),
      },
      select: { id: true, archivedAt: true, outOfServiceAt: true },
    });
  });
});
