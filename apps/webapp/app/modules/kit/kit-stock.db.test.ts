// @vitest-environment node
/**
 * A quantity pool that is both placed by hand and packed into a located kit,
 * against a real database.
 *
 * The pool's manual placements and its kit-driven placement are two views of
 * the same units: a pool of 10 placed by hand at Warehouse (8) and Van (2),
 * with 2 of its units in a kit that sits at Van, owns 10 units, not 12. This
 * suite drives that shape through the real services and checks the figures a
 * person sees: what a location audit of Van expects, what the asset overview
 * calls "in locations", and what is left in the kit, at Van and in the stock
 * ledger after units out on the kit are used up at check-in.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `KIT_STOCK_TEST_DATABASE_URL` is set. It creates its own user and workspace
 * and deletes both at the end:
 *
 *   KIT_STOCK_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/kit/kit-stock.db.test.ts
 *
 * @see {@link file://./service.server.ts} `removeDestroyedUnitsFromKits`
 * @see {@link file://../asset/placement-reconcile.server.ts}
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as Availability from "~/modules/asset/availability.server";
import type * as QuantityOverview from "~/modules/asset/quantity-overview.server";
import type * as AssetService from "~/modules/asset/service.server";
import type * as AuditService from "~/modules/audit/service.server";
import type * as BookingService from "~/modules/booking/service.server";
import type * as Ledger from "~/modules/consumption-log/stock-ledger";
import type * as RoleAccess from "~/utils/permissions/role-access";
import type * as SchedulerModule from "~/utils/scheduler.server";
import type * as KitService from "./service.server";

const DATABASE_URL = process.env.KIT_STOCK_TEST_DATABASE_URL;

// why: check-out and check-in email the booking's people; there is no mail
// server here, and the emails have nothing to do with stock.
vi.mock("~/emails/mail.server", () => ({ sendEmail: vi.fn() }));

// why: check-out schedules a check-in reminder on the job queue, which is not
// running here; the reminder has nothing to do with stock.
vi.mock("~/utils/scheduler.server", async (importOriginal) => ({
  ...(await importOriginal<typeof SchedulerModule>()),
  scheduler: {
    sendAfter: vi.fn().mockResolvedValue("job-id"),
    cancel: vi.fn(),
  },
}));

describe.skipIf(!DATABASE_URL)("kit-packed pool stock (real database)", () => {
  let db: typeof DbModule.db;
  let asset: typeof AssetService;
  let kits: typeof KitService;
  let audits: typeof AuditService;
  let bookings: typeof BookingService;
  let availability: typeof Availability;
  let overview: typeof QuantityOverview;
  let ledger: typeof Ledger;
  let roleAccess: typeof RoleAccess;

  const stamp = Date.now().toString(36);
  const hints = { timeZone: "UTC", locale: "en-US" };
  const request = () => new Request("http://localhost");
  let userId = "";
  let organizationId = "";
  let teamMemberId = "";
  const loc = { warehouse: "", van: "" };

  beforeAll(async () => {
    // The test environment points Prisma at a placeholder; the client is
    // built on first import, so switch the URL before importing anything.
    process.env.DATABASE_URL = DATABASE_URL ?? "";
    process.env.DIRECT_URL = DATABASE_URL ?? "";
    delete (globalThis as { __db__?: unknown }).__db__;

    ({ db } = await import("~/database/db.server"));
    asset = await import("~/modules/asset/service.server");
    kits = await import("./service.server");
    audits = await import("~/modules/audit/service.server");
    bookings = await import("~/modules/booking/service.server");
    availability = await import("~/modules/asset/availability.server");
    overview = await import("~/modules/asset/quantity-overview.server");
    ledger = await import("~/modules/consumption-log/stock-ledger");
    roleAccess = await import("~/utils/permissions/role-access");

    const user = await db.user.create({
      data: {
        email: `kit-stock-test-${stamp}@example.com`,
        firstName: "Kit",
        lastName: "Stock",
      },
    });
    userId = user.id;
    const organization = await db.organization.create({
      data: { name: `Kit stock test ${stamp}`, userId },
    });
    organizationId = organization.id;
    await db.userOrganization.create({
      data: { userId, organizationId, roles: ["OWNER"] },
    });
    teamMemberId = (
      await db.teamMember.create({
        data: { name: "Kit Stock", organizationId, userId },
      })
    ).id;
    for (const key of Object.keys(loc) as Array<keyof typeof loc>) {
      loc[key] = (
        await db.location.create({
          data: { name: `Kit stock ${key}`, userId, organizationId },
        })
      ).id;
    }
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

  /**
   * A one-way pool of `quantity` placed by hand as `manual`, with `inKit` of
   * its units packed into a new kit at `kitLocationId`, through the kit
   * service.
   */
  async function packedPool({
    title,
    quantity,
    manual,
    inKit,
    kitLocationId,
  }: {
    title: string;
    quantity: number;
    manual: Array<{ locationId: string; quantity: number }>;
    inKit: number;
    kitLocationId: string;
  }) {
    const pool = await asset.createAsset({
      title,
      description: null,
      userId,
      organizationId,
      categoryId: null,
      valuation: null,
      type: "QUANTITY_TRACKED",
      quantity,
      consumptionType: "ONE_WAY",
      unitOfMeasure: "pcs",
    });
    await asset.replaceAssetPlacements({
      assetId: pool.id,
      organizationId,
      userId,
      placements: manual,
    });
    const kit = await kits.createKit({
      name: `${title} kit`,
      description: null,
      createdById: userId,
      organizationId,
      categoryId: null,
      locationId: kitLocationId,
    });
    await kits.updateKitAssets({
      kitId: kit.id,
      organizationId,
      userId,
      assetIds: [pool.id],
      assetQuantities: { [pool.id]: inKit },
      request: request(),
      addOnly: true,
    });
    return { poolId: pool.id, kitId: kit.id };
  }

  /** The units a new audit of `locationIds` expects of the pool. */
  async function auditExpects(poolId: string, locationIds: string[]) {
    const { session } = await audits.createAuditSession({
      name: `Kit stock audit ${stamp}`,
      assetIds: [poolId],
      organizationId,
      createdById: userId,
      scopeMeta: { locationIds },
    });
    const row = await db.auditAsset.findFirstOrThrow({
      where: { auditSessionId: session.id, assetId: poolId },
      select: { expectedQuantity: true },
    });
    return row.expectedQuantity;
  }

  /** The "In locations" figure the asset overview shows for the pool. */
  async function overviewInLocations(poolId: string) {
    const placements = await db.assetLocation.findMany({
      where: { assetId: poolId },
      select: { assetKitId: true, locationId: true, quantity: true },
    });
    return overview.buildQuantityData({
      availability: await availability.getAssetAvailability({
        assetId: poolId,
        organizationId,
      }),
      placements,
    }).inLocations;
  }

  /** Manual placements by location, the kit's membership and its kit-driven row. */
  async function stockShape(poolId: string, kitId: string) {
    const [pool, manual, membership, kitRows] = await Promise.all([
      db.asset.findUniqueOrThrow({
        where: { id: poolId, organizationId, archivedAt: null },
        select: { quantity: true },
      }),
      db.assetLocation.findMany({
        where: { assetId: poolId, assetKitId: null },
        select: { locationId: true, quantity: true },
      }),
      db.assetKit.findFirst({
        where: { assetId: poolId, kitId, organizationId },
        select: { quantity: true },
      }),
      db.assetLocation.findMany({
        where: { assetId: poolId, assetKitId: { not: null } },
        select: { locationId: true, quantity: true },
      }),
    ]);
    return {
      total: pool.quantity,
      manual: Object.fromEntries(
        manual.map((row) => [row.locationId, row.quantity])
      ),
      inKit: membership?.quantity ?? 0,
      kitPlaced: kitRows.map((row) => [row.locationId, row.quantity]),
    };
  }

  /** The pool's ledger replays to its live stock (see stock-ledger.db.test.ts). */
  async function expectLedgerMatchesLive(poolId: string) {
    const rows = await db.consumptionLog.findMany({
      where: { assetId: poolId, stockChange: { not: null } },
      select: {
        category: true,
        quantity: true,
        stockChange: true,
        locationId: true,
        bookingAssetId: true,
      },
      orderBy: { createdAt: "asc" },
    });
    const [pool, placements] = await Promise.all([
      db.asset.findUniqueOrThrow({
        where: { id: poolId, organizationId, archivedAt: null },
        select: { quantity: true },
      }),
      db.assetLocation.findMany({
        where: { assetId: poolId, assetKitId: null },
        select: { locationId: true, quantity: true },
      }),
    ]);
    const total = pool.quantity ?? 0;
    const byPlace = new Map<string, number>();
    let placed = 0;
    for (const placement of placements) {
      byPlace.set(placement.locationId, placement.quantity);
      placed += placement.quantity;
    }
    if (total - placed !== 0) byPlace.set("", total - placed);
    expect(ledger.replayStockLedger(rows)).toEqual({ total, byPlace });
  }

  /**
   * The used-up unit is on the ledger against the booking, its slice, the
   * person who checked it in and Van, and the kit's shrink is an activity
   * event on the booking.
   */
  async function expectAttributed({
    poolId,
    kitId,
    bookingId,
    sliceId,
  }: {
    poolId: string;
    kitId: string;
    bookingId: string;
    sliceId: string;
  }) {
    const consumed = await db.consumptionLog.findMany({
      where: { assetId: poolId, category: "CONSUME" },
      select: {
        stockChange: true,
        locationId: true,
        bookingId: true,
        bookingAssetId: true,
        userId: true,
      },
    });
    expect(consumed).toEqual([
      {
        stockChange: -1,
        locationId: loc.van,
        bookingId,
        bookingAssetId: sliceId,
        userId,
      },
    ]);
    const kitEvents = await db.activityEvent.findMany({
      where: {
        organizationId,
        assetId: poolId,
        kitId,
        action: "ASSET_KIT_CHANGED",
        bookingId,
      },
      select: { actorUserId: true },
    });
    expect(kitEvents).toEqual([{ actorUserId: userId }]);
  }

  /**
   * A booking holding the kit, reserved and checked out through the booking
   * service. Returns the pool's slice on it, or null when the kit holds none
   * of the pool.
   */
  async function checkedOutKitBooking(kitId: string, poolId: string) {
    const window = {
      from: new Date(Date.now() + 5 * 60_000),
      to: new Date(Date.now() + 86_400_000),
    };
    const kitSlices = await bookings.buildKitSlicesForBooking({
      kitIds: [kitId],
      organizationId,
    });
    const created = await bookings.createBooking({
      booking: {
        name: `Kit stock booking ${stamp}`,
        description: null,
        creatorId: userId,
        organizationId,
        from: window.from,
        to: window.to,
        custodianTeamMemberId: teamMemberId,
        tags: [],
      },
      assetIds: [],
      kitSlices,
      hints,
    });
    const organization = await db.organization.findUniqueOrThrow({
      where: { id: organizationId },
    });
    const access = roleAccess.resolveRoleAccess({
      roles: ["OWNER"],
      workspace: organization,
    });
    await bookings.reserveBooking({
      id: created.id,
      organizationId,
      ...window,
      name: `Kit stock booking ${stamp}`,
      custodianTeamMemberId: teamMemberId,
      hints,
      alertsOrgOnReservation: false,
      actorApprovalSetting: null,
      tags: [],
      userId,
      access,
    });
    await bookings.checkoutBooking({
      id: created.id,
      organizationId,
      userId,
      hints,
      access,
    });
    const booked = await db.booking.findUniqueOrThrow({
      where: { id: created.id, organizationId },
      select: { status: true },
    });
    expect(booked.status).toBe("ONGOING");
    const slice = await db.bookingAsset.findFirst({
      where: { bookingId: created.id, assetId: poolId },
      select: { id: true, checkedOutAt: true, checkedOutQuantity: true },
    });
    return { bookingId: created.id, slice };
  }

  /** {@link checkedOutKitBooking} for a kit that holds the pool. */
  async function checkedOutPoolSlice(kitId: string, poolId: string) {
    const { bookingId, slice } = await checkedOutKitBooking(kitId, poolId);
    expect(slice?.checkedOutAt).not.toBeNull();
    return { bookingId, sliceId: slice!.id };
  }

  it("expects and shows the units the manual placements already cover once", async () => {
    // 10 placed by hand (Warehouse 8, Van 2); 2 of them packed into a kit at
    // Van. Van holds the 2 hand-placed units, which are the kit's units.
    const { poolId } = await packedPool({
      title: "Filter covered",
      quantity: 10,
      manual: [
        { locationId: loc.warehouse, quantity: 8 },
        { locationId: loc.van, quantity: 2 },
      ],
      inKit: 2,
      kitLocationId: loc.van,
    });

    expect(await auditExpects(poolId, [loc.van])).toBe(2);
    expect(await auditExpects(poolId, [loc.warehouse])).toBe(8);
    expect(await overviewInLocations(poolId)).toBe(10);
  }, 60_000);

  it("counts a kit's units at its location when no placement covers them", async () => {
    // 6 placed by hand at Warehouse, 2 more in a kit at Van: 8 placed in all.
    const { poolId } = await packedPool({
      title: "Filter uncovered",
      quantity: 10,
      manual: [{ locationId: loc.warehouse, quantity: 6 }],
      inKit: 2,
      kitLocationId: loc.van,
    });

    expect(await auditExpects(poolId, [loc.van])).toBe(2);
    expect(await auditExpects(poolId, [loc.warehouse])).toBe(6);
    expect(await overviewInLocations(poolId)).toBe(8);
  }, 60_000);

  it("counts a kit's units at its location when the placements cover them elsewhere", async () => {
    // Every unit placed by hand at Warehouse, and a kit of 2 at Van: the kit
    // is where its units are, so Van holds 2.
    const { poolId } = await packedPool({
      title: "Filter elsewhere",
      quantity: 10,
      manual: [{ locationId: loc.warehouse, quantity: 10 }],
      inKit: 2,
      kitLocationId: loc.van,
    });

    expect(await auditExpects(poolId, [loc.van])).toBe(2);
    expect(await overviewInLocations(poolId)).toBe(10);
  }, 60_000);

  it("takes units used up at a full check-in out of the kit and its location", async () => {
    const { poolId, kitId } = await packedPool({
      title: "Filter full check-in",
      quantity: 10,
      manual: [
        { locationId: loc.warehouse, quantity: 8 },
        { locationId: loc.van, quantity: 2 },
      ],
      inKit: 2,
      kitLocationId: loc.van,
    });
    const { bookingId, sliceId } = await checkedOutPoolSlice(kitId, poolId);

    await bookings.checkinBooking({
      id: bookingId,
      organizationId,
      userId,
      hints,
      checkins: [
        { assetId: poolId, bookingAssetId: sliceId, consumed: 1, returned: 1 },
      ],
    });

    expect(await stockShape(poolId, kitId)).toEqual({
      total: 9,
      manual: { [loc.warehouse]: 8, [loc.van]: 1 },
      inKit: 1,
      kitPlaced: [[loc.van, 1]],
    });
    expect(await overviewInLocations(poolId)).toBe(9);
    expect(await auditExpects(poolId, [loc.van])).toBe(1);
    await expectLedgerMatchesLive(poolId);
    await expectAttributed({ poolId, kitId, bookingId, sliceId });
  }, 60_000);

  it("takes units used up at a partial check-in out of the kit and its location", async () => {
    const { poolId, kitId } = await packedPool({
      title: "Filter partial check-in",
      quantity: 10,
      manual: [
        { locationId: loc.warehouse, quantity: 8 },
        { locationId: loc.van, quantity: 2 },
      ],
      inKit: 2,
      kitLocationId: loc.van,
    });
    const { bookingId, sliceId } = await checkedOutPoolSlice(kitId, poolId);

    await bookings.partialCheckinBooking({
      id: bookingId,
      organizationId,
      userId,
      hints,
      checkins: [{ assetId: poolId, bookingAssetId: sliceId, consumed: 1 }],
    });
    await expectAttributed({ poolId, kitId, bookingId, sliceId });

    expect(await stockShape(poolId, kitId)).toEqual({
      total: 9,
      manual: { [loc.warehouse]: 8, [loc.van]: 1 },
      inKit: 1,
      kitPlaced: [[loc.van, 1]],
    });
    expect(await overviewInLocations(poolId)).toBe(9);
    await expectLedgerMatchesLive(poolId);
  }, 60_000);

  it("leaves the hand placements alone when they do not cover the kit", async () => {
    // 6 by hand at Warehouse, 2 in a kit at Van: using a kit unit up leaves
    // Warehouse's 6 standing and shrinks only the kit.
    const { poolId, kitId } = await packedPool({
      title: "Filter uncovered check-in",
      quantity: 10,
      manual: [{ locationId: loc.warehouse, quantity: 6 }],
      inKit: 2,
      kitLocationId: loc.van,
    });
    const { bookingId, sliceId } = await checkedOutPoolSlice(kitId, poolId);

    await bookings.checkinBooking({
      id: bookingId,
      organizationId,
      userId,
      hints,
      checkins: [
        { assetId: poolId, bookingAssetId: sliceId, consumed: 1, returned: 1 },
      ],
    });

    expect(await stockShape(poolId, kitId)).toEqual({
      total: 9,
      manual: { [loc.warehouse]: 6 },
      inKit: 1,
      kitPlaced: [[loc.van, 1]],
    });
    await expectLedgerMatchesLive(poolId);
  }, 60_000);

  it.each([
    {
      shape: "kit units no placement covers",
      manual: (l: typeof loc) => [{ locationId: l.warehouse, quantity: 8 }],
    },
    {
      shape: "kit units the placements also cover",
      manual: (l: typeof loc) => [
        { locationId: l.warehouse, quantity: 8 },
        { locationId: l.van, quantity: 2 },
      ],
    },
  ])(
    "sends out none of the pool once every kit unit was used up ($shape)",
    async ({ manual }) => {
      // A kit of 2 filters and a bag. One booking uses one filter up and
      // damages the other; nobody restocks the kit; a second booking takes
      // the kit out again.
      const { poolId, kitId } = await packedPool({
        title: "Filter emptied",
        quantity: 10,
        manual: manual(loc),
        inKit: 2,
        kitLocationId: loc.van,
      });
      const bag = await asset.createAsset({
        title: "Filter emptied bag",
        description: null,
        userId,
        organizationId,
        categoryId: null,
        valuation: null,
      });
      await kits.updateKitAssets({
        kitId,
        organizationId,
        userId,
        assetIds: [bag.id],
        request: request(),
        addOnly: true,
      });

      const first = await checkedOutPoolSlice(kitId, poolId);
      await bookings.checkinBooking({
        id: first.bookingId,
        organizationId,
        userId,
        hints,
        checkins: [
          {
            assetId: poolId,
            bookingAssetId: first.sliceId,
            consumed: 1,
            damaged: 1,
          },
        ],
      });

      expect(await stockShape(poolId, kitId)).toMatchObject({
        total: 8,
        inKit: 0,
        kitPlaced: [],
      });
      await expectLedgerMatchesLive(poolId);

      const second = await checkedOutKitBooking(kitId, poolId);
      expect(second.slice).toBeNull();
      const out = await db.bookingAsset.findMany({
        where: { bookingId: second.bookingId },
        select: { assetId: true, checkedOutAt: true },
      });
      expect(out).toEqual([
        { assetId: bag.id, checkedOutAt: expect.any(Date) },
      ]);
    },
    60_000
  );
});
