// @vitest-environment node
/**
 * Permission regression tests for the mobile dashboard endpoint.
 *
 * `GET /api/mobile/dashboard` gates with `requireOrganizationAccess`, which
 * proves org MEMBERSHIP but performs no role check. Its three `getBookings`
 * calls (upcoming / active / overdue) must therefore carry their own custodian
 * restriction, or a SELF_SERVICE / BASE member receives every booking in the
 * workspace with custodian names attached.
 *
 * The mobile bookings list already draws this line (`bookings.ts:77-85` scopes
 * self-service/base to `custodianUserId: user.id`); these tests pin the
 * dashboard to the same contract so the two mobile surfaces agree.
 *
 * They assert on the `where` handed to `db.booking.findMany` rather than on
 * query results, because the `where` *is* the security boundary — and because
 * running the real `getBookings` proves the restriction survives composition
 * into the query, not merely that a parameter was passed. (`getBookings` ANDs
 * `custodianScope` in as one clause; a param-level assertion against a mocked
 * service would not prove it lands.)
 *
 * @see {@link file://./dashboard.ts} for the loader under test
 * @see {@link file://./../../../modules/booking/service.server.ts} — `getBookings`
 * @see {@link file://./../../../modules/booking/service.server.get-bookings-permissions.test.ts}
 */

import { OrganizationRoles, Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createLoaderArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import { bookableListScopeWhere } from "~/modules/asset/list-scope.server";
import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import {
  getMobileUserContext,
  requireMobileAuth,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";

import { loader } from "~/routes/api+/mobile+/dashboard";
import { mobileUserContext } from "@helpers/mobile-user-context";

// why: the dashboard runs the REAL `getBookings`, whose `where` is the subject
// under test. Mocking the Prisma client is what lets us capture that argument;
// every model the loader touches in its `Promise.all` needs a stub or the
// loader throws before reaching the assertion.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    asset: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    // why: the status counts are one raw query grouped by status and by
    // whether the asset is out of service.
    $queryRaw: vi.fn().mockResolvedValue([]),
    category: { count: vi.fn().mockResolvedValue(0) },
    location: { count: vi.fn().mockResolvedValue(0) },
    teamMember: {
      count: vi.fn().mockResolvedValue(0),
      // why: `resolveCustodianScope` reads this to find the caller's
      // team-member rows. Without it the scope resolution throws and the
      // loader bails before any booking query runs — which every assertion
      // below would read as "nothing leaked" rather than "nothing ran".
      findMany: vi.fn().mockResolvedValue([]),
    },
    auditSession: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

// why: JWT validation and org-membership resolution are out of scope here —
// stub them to a fixed user + org so the loader runs. `getMobileUserContext`
// is stubbed per-test because the CALLER'S ROLE is the variable under test.
// The remaining exports stay real (`vi.importActual`) so nothing else is
// silently replaced.
vi.mock("~/modules/api/mobile-auth.server", async () => {
  const actual = await vi.importActual<typeof MobileAuthServer>(
    "~/modules/api/mobile-auth.server"
  );
  return {
    ...actual,
    requireMobileAuth: vi.fn(),
    requireOrganizationAccess: vi.fn(),
    getMobileUserContext: vi.fn(),
  };
});

const findManyMock = vi.mocked(db.booking.findMany);
const requireMobileAuthMock = vi.mocked(requireMobileAuth);
const requireOrganizationAccessMock = vi.mocked(requireOrganizationAccess);
const getMobileUserContextMock = vi.mocked(getMobileUserContext);

/** The caller these tests act as. */
const CALLER_USER_ID = "caller-user-1";
const ORG_ID = "org-1";

/**
 * Points the stubbed mobile-auth helpers at a caller holding `role`.
 *
 * @param role - The caller's role in `ORG_ID`
 * @param options.canSeeAllBookings - Switch on both booking visibility toggles
 */
function actAs(
  role: OrganizationRoles,
  { canSeeAllBookings = false }: { canSeeAllBookings?: boolean } = {}
) {
  requireMobileAuthMock.mockResolvedValue({
    user: {
      id: CALLER_USER_ID,
      email: "caller@example.com",
      firstName: "Caller",
      lastName: "User",
      profilePicture: null,
      onboarded: true,
    },
  } as unknown as Awaited<ReturnType<typeof requireMobileAuth>>);
  requireOrganizationAccessMock.mockResolvedValue(ORG_ID);
  getMobileUserContextMock.mockResolvedValue(
    // The guard reads the full array, not roles[0].
    mobileUserContext({
      roles: [role],
      workspace: {
        // Custody visibility on for every role but SELF_SERVICE.
        ...(role !== OrganizationRoles.SELF_SERVICE
          ? { selfServiceCanSeeCustody: true, baseUserCanSeeCustody: true }
          : {}),
        ...(canSeeAllBookings
          ? { selfServiceCanSeeBookings: true, baseUserCanSeeBookings: true }
          : {}),
      },
    })
  );
}

/**
 * Runs the dashboard loader and returns every `where` it handed to
 * `db.booking.findMany` — one per booking section (upcoming/active/overdue).
 *
 * @returns The captured `where` clauses, in call order
 */
async function captureBookingWheres(): Promise<Prisma.BookingWhereInput[]> {
  await loader(
    createLoaderArgs({
      request: new Request(
        `http://localhost:3000/api/mobile/dashboard?orgId=${ORG_ID}`
      ),
    })
  );

  return findManyMock.mock.calls.map(
    (call) => (call[0] as { where: Prisma.BookingWhereInput }).where
  );
}

/**
 * Normalises `Prisma.BookingWhereInput["AND"]` (typed `T | T[]`) to an array.
 *
 * @param where - The captured where clause
 * @returns The `AND` clauses as an array
 */
function andClausesOf(
  where: Prisma.BookingWhereInput
): Prisma.BookingWhereInput[] {
  const and = where.AND;
  if (!and) return [];
  return Array.isArray(and) ? and : [and];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /api/mobile/dashboard — booking visibility", () => {
  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "restricts every booking section to the caller's own bookings for %s",
    async (role) => {
      actAs(role);

      const wheres = await captureBookingWheres();

      // Upcoming (RESERVED), active (ONGOING) and overdue — all three must be
      // restricted. A partial fix that scopes only some sections still leaks.
      expect(wheres).toHaveLength(3);

      for (const where of wheres) {
        expect(andClausesOf(where)).toContainEqual({
          custodianUserId: CALLER_USER_ID,
        });
      }
    }
  );

  it("matches the caller's team-member custody links, not just the user link", async () => {
    actAs(OrganizationRoles.BASE);
    // Custody can sit on a team-member row with no user attached, which is
    // how most custodians are picked. A bare `{ userId }` filter would hide a
    // restricted user's own booking from their Home tab.
    (db.teamMember.findMany as any).mockResolvedValue([
      { id: "tm-1" },
      { id: "tm-2" },
    ]);

    const wheres = await captureBookingWheres();

    expect(wheres).toHaveLength(3);
    for (const where of wheres) {
      expect(andClausesOf(where)).toContainEqual({
        OR: [
          { custodianUserId: CALLER_USER_ID },
          { custodianTeamMemberId: { in: ["tm-1", "tm-2"] } },
        ],
      });
    }
  });

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "drops the restriction for %s when the workspace override is on",
    async (role) => {
      // Home is the third lens on these rows and honours the override the
      // same way the list and calendar do.
      actAs(role, { canSeeAllBookings: true });

      const wheres = await captureBookingWheres();

      expect(wheres).toHaveLength(3);
      for (const where of wheres) {
        expect(andClausesOf(where)).not.toContainEqual({
          custodianUserId: CALLER_USER_ID,
        });
      }
      // The scope is not merely widened, it is never resolved.
      expect(db.teamMember.findMany).not.toHaveBeenCalled();
    }
  );

  it.each([OrganizationRoles.ADMIN, OrganizationRoles.OWNER])(
    "does not restrict booking sections for %s",
    async (role) => {
      actAs(role);

      const wheres = await captureBookingWheres();

      expect(wheres).toHaveLength(3);

      // Guards the opposite failure: over-restricting privileged roles would
      // silently empty the dashboard admins and owners rely on.
      for (const where of wheres) {
        expect(andClausesOf(where)).not.toContainEqual({
          custodianUserId: CALLER_USER_ID,
        });
      }
    }
  );
});

describe("GET /api/mobile/dashboard — active audits", () => {
  /** Runs the loader and returns the `where` handed to the audit query. */
  async function captureAuditWhere() {
    await loader(
      createLoaderArgs({
        request: new Request(
          `http://localhost:3000/api/mobile/dashboard?orgId=${ORG_ID}`
        ),
      })
    );
    const call = vi.mocked(db.auditSession.findMany).mock.calls[0];
    return (call[0] as { where: Prisma.AuditSessionWhereInput }).where;
  }

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "lists only the audits assigned to %s",
    async (role) => {
      actAs(role);

      const where = await captureAuditWhere();

      expect(where.assignments).toEqual({
        some: { userId: CALLER_USER_ID },
      });
    }
  );

  it.each([OrganizationRoles.ADMIN, OrganizationRoles.OWNER])(
    "lists every active audit for %s",
    async (role) => {
      actAs(role);

      const where = await captureAuditWhere();

      expect(where.assignments).toBeUndefined();
    }
  );
});

describe("GET /api/mobile/dashboard — asset list scope", () => {
  /**
   * Runs the dashboard loader and returns the `where` of every asset query,
   * grouped by what the Home tab draws from it.
   */
  async function captureAssetWheres() {
    await loader(
      createLoaderArgs({
        request: new Request(
          `http://localhost:3000/api/mobile/dashboard?orgId=${ORG_ID}`
        ),
      })
    );

    const countWheres = vi
      .mocked(db.asset.count)
      .mock.calls.map((call) => call[0]!.where as Prisma.AssetWhereInput);
    // The status counts are one query; its SQL and bound values, nested
    // fragments flattened in, say which assets it counts.
    const statusQueries = vi
      .mocked(db.$queryRaw)
      .mock.calls.map(([strings, ...values]) =>
        Prisma.sql(strings as TemplateStringsArray, ...(values as never[]))
      );
    return {
      total: countWheres.find((where) => !where.custody),
      myCustody: countWheres.find((where) => where.custody),
      byStatus: statusQueries,
      newest: vi.mocked(db.asset.findMany).mock.calls[0]![0]!
        .where as Prisma.AssetWhereInput,
    };
  }

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "counts and lists bookable assets and the ones %s holds, as the Assets tab does",
    async (role) => {
      actAs(role);

      const { total, byStatus, newest } = await captureAssetWheres();
      // The scope's own shape is pinned in list-scope.server.test.ts.
      const scope = bookableListScopeWhere({ holderUserId: CALLER_USER_ID });

      for (const where of [total, newest]) {
        expect(where).toEqual({
          organizationId: ORG_ID,
          archivedAt: null,
          AND: [scope],
        });
      }
      // One status query, over the active assets of the workspace, narrowed
      // by the same scope in its SQL form (pinned branch for branch against
      // the Prisma form in list-scope.server.test.ts).
      expect(byStatus).toHaveLength(1);
      expect(byStatus[0].sql).toMatch(/a\."archivedAt" IS NULL/);
      expect(byStatus[0].sql).toMatch(/a\."availableToBook" = true/);
      expect(byStatus[0].values).toEqual([
        ORG_ID,
        CALLER_USER_ID,
        CALLER_USER_ID,
        CALLER_USER_ID,
      ]);
    }
  );

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "still counts every asset %s holds, like the custody tab",
    async (role) => {
      actAs(role);

      const { myCustody } = await captureAssetWheres();

      expect(myCustody).toBeDefined();
      expect(myCustody).not.toHaveProperty("availableToBook");
      expect(myCustody).not.toHaveProperty("AND");
    }
  );

  it("counts and lists every asset for ADMIN", async () => {
    actAs(OrganizationRoles.ADMIN);

    const { total, byStatus, newest } = await captureAssetWheres();

    for (const where of [total, newest]) {
      expect(where).toEqual({ organizationId: ORG_ID, archivedAt: null });
    }
    expect(byStatus).toHaveLength(1);
    expect(byStatus[0].sql).toMatch(/a\."archivedAt" IS NULL/);
    expect(byStatus[0].sql).not.toMatch(/availableToBook/);
    expect(byStatus[0].values).toEqual([ORG_ID]);
  });
});

describe("GET /api/mobile/dashboard: assets by status", () => {
  /**
   * Answers the status query with one row per status and side of
   * `outOfServiceAt`: `inService` rows and `outOfService` rows.
   */
  function statusGroups({
    inService,
    outOfService,
  }: {
    inService: { status: string; count: number }[];
    outOfService: { status: string; count: number }[];
  }) {
    // why: the grouped rows are the database's answer; the partition of them
    // into the payload is the subject.
    vi.mocked(db.$queryRaw).mockResolvedValue([
      ...inService.map((row) => ({ ...row, outOfService: false })),
      ...outOfService.map((row) => ({ ...row, outOfService: true })),
    ] as never);
  }

  /** Runs the loader and returns the `assetsByStatus` it answered with. */
  async function assetsByStatus() {
    const response = (await loader(
      createLoaderArgs({
        request: new Request(
          `http://localhost:3000/api/mobile/dashboard?orgId=${ORG_ID}`
        ),
      })
    )) as unknown as { data: { assetsByStatus: Record<string, number> } };
    return response.data.assetsByStatus;
  }

  it("adds an OUT_OF_SERVICE key taken out of AVAILABLE, so the counts still sum", async () => {
    actAs(OrganizationRoles.ADMIN);
    statusGroups({
      inService: [
        { status: "AVAILABLE", count: 5 },
        { status: "IN_CUSTODY", count: 2 },
      ],
      outOfService: [
        { status: "AVAILABLE", count: 3 },
        { status: "CHECKED_OUT", count: 1 },
      ],
    });

    const byStatus = await assetsByStatus();

    expect(byStatus).toEqual({
      AVAILABLE: 5,
      IN_CUSTODY: 2,
      // A held out-of-service asset keeps its status, as its badge does.
      CHECKED_OUT: 1,
      OUT_OF_SERVICE: 3,
    });
    expect(Object.values(byStatus).reduce((sum, n) => sum + n, 0)).toBe(11);
  });

  it("sends no OUT_OF_SERVICE key, and no empty status, when nothing is out of service", async () => {
    actAs(OrganizationRoles.ADMIN);
    statusGroups({
      inService: [
        { status: "AVAILABLE", count: 5 },
        { status: "IN_CUSTODY", count: 2 },
      ],
      outOfService: [],
    });

    expect(await assetsByStatus()).toEqual({ AVAILABLE: 5, IN_CUSTODY: 2 });
  });

  it("drops AVAILABLE when every unheld asset is out of service", async () => {
    actAs(OrganizationRoles.ADMIN);
    statusGroups({
      inService: [],
      outOfService: [{ status: "AVAILABLE", count: 4 }],
    });

    expect(await assetsByStatus()).toEqual({ OUT_OF_SERVICE: 4 });
  });
});

/**
 * Home's "newest assets" rows are built by hand, so a field the select reads
 * reaches the phone only if the mapper names it. The row's badge follows the
 * shared display rule, which needs `outOfServiceAt` (`DashboardAsset` in
 * `apps/companion/lib/api/types.ts`).
 */
describe("GET /api/mobile/dashboard: newest assets", () => {
  it("sends each row's out-of-service stamp as ISO, or null", async () => {
    actAs(OrganizationRoles.ADMIN);
    // why: the five newest rows are the database's answer; the hand mapper
    // over them is the subject.
    vi.mocked(db.asset.findMany).mockResolvedValueOnce([
      {
        id: "asset-broken",
        title: "Drill",
        status: "AVAILABLE",
        mainImage: null,
        thumbnailImage: null,
        mainImageExpiration: null,
        assetModel: null,
        category: null,
        createdAt: new Date("2026-11-01T08:00:00.000Z"),
        outOfServiceAt: new Date("2026-11-30T09:00:00.000Z"),
      },
      {
        id: "asset-fine",
        title: "Hammer",
        status: "AVAILABLE",
        mainImage: null,
        thumbnailImage: null,
        mainImageExpiration: null,
        assetModel: null,
        category: null,
        createdAt: new Date("2026-10-01T08:00:00.000Z"),
        outOfServiceAt: null,
      },
    ] as never);

    const response = (await loader(
      createLoaderArgs({
        request: new Request(
          `http://localhost:3000/api/mobile/dashboard?orgId=${ORG_ID}`
        ),
      })
    )) as unknown as { data: { newestAssets: unknown[] } };

    expect(
      vi.mocked(db.asset.findMany).mock.calls[0]![0]!.select
    ).toMatchObject({ outOfServiceAt: true });
    expect(response.data.newestAssets).toMatchObject([
      { id: "asset-broken", outOfServiceAt: "2026-11-30T09:00:00.000Z" },
      { id: "asset-fine", outOfServiceAt: null },
    ]);
  });
});
