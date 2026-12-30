/**
 * Adding items to a booking while another booking holds them, on a real
 * database.
 *
 * A reserved or ongoing booking already holds its items, so an item another
 * booking holds over the same dates must be refused when it is added. A draft
 * holds nothing yet: it may list such an item, and reserving it is what gets
 * refused.
 *
 * Runs only under `vitest.db.config.ts` (CI "Database tests" job). It creates
 * its own user and workspace and deletes them at the end.
 *
 * @see {@link file://./../../app/modules/booking/service.server.ts} `updateBookingAssets`
 * @see {@link file://./reserve-race.db.test.ts} an add racing a reservation
 */

import { AssetType, BookingStatus, OrganizationRoles } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessFor } from "@helpers/role-access";
import { db } from "~/database/db.server";
import {
  buildKitSlicesForBooking,
  updateBookingAssets,
} from "~/modules/booking/service.server";

import type { TestWindow } from "./booking-sources-helpers";
import { hoursFromNow } from "./booking-sources-helpers";

/** What a booking holds: an asset on its own, or a kit's units of one. */
type Slice = {
  assetId: string;
  quantity?: number;
  assetKitId?: string;
  sourceKitId?: string;
};

describe("adding items another booking holds (real database)", () => {
  const stamp = Date.now().toString(36);
  const window: TestWindow = { from: hoursFromNow(48), to: hoursFromNow(50) };
  let userId = "";
  let organizationId = "";
  let custodianTeamMemberId = "";

  beforeAll(async () => {
    userId = (
      await db.user.create({
        data: {
          email: `add-items-overlap-${stamp}@example.com`,
          firstName: "AddItems",
          lastName: "Test",
        },
      })
    ).id;
    organizationId = (
      await db.organization.create({
        data: { name: `ZZ Add items test ${stamp}`, userId },
      })
    ).id;
    custodianTeamMemberId = (
      await db.teamMember.create({
        data: { name: "ZZ Field Tech", organizationId },
      })
    ).id;
  }, 60_000);

  afterAll(async () => {
    if (organizationId) {
      await db.organization.delete({ where: { id: organizationId } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${organizationId}_asset_sequence"`
      );
    }
    if (userId) await db.user.delete({ where: { id: userId } });
  }, 60_000);

  /** An individually tracked asset in the test workspace. */
  async function individualAsset(title: string) {
    return (await db.asset.create({ data: { title, userId, organizationId } }))
      .id;
  }

  /** A booking in `status` holding `slices` over `dates`. */
  function booking(
    name: string,
    status: BookingStatus,
    slices: Slice[],
    dates: TestWindow = window
  ) {
    return db.booking.create({
      data: {
        name,
        status,
        creatorId: userId,
        organizationId,
        custodianTeamMemberId,
        ...dates,
        bookingAssets: { create: slices },
      },
    });
  }

  /** Adds items the way the booking pages do. */
  function add(
    bookingId: string,
    items: Pick<
      Parameters<typeof updateBookingAssets>[0],
      "assetIds" | "kitIds" | "kitSlices"
    >
  ) {
    return updateBookingAssets({
      id: bookingId,
      organizationId,
      userId,
      access: accessFor([OrganizationRoles.ADMIN]),
      ...items,
    });
  }

  /** The ids of the assets on `bookingId`, sorted. */
  async function assetsOn(bookingId: string) {
    const rows = await db.bookingAsset.findMany({
      where: { bookingId, booking: { organizationId } },
      select: { assetId: true },
    });
    return rows.map((row) => row.assetId).sort();
  }

  it.each([BookingStatus.RESERVED, BookingStatus.ONGOING])(
    "refuses an asset another booking has reserved, on a %s booking",
    async (status) => {
      const title = `ZZ Pump ${status}`;
      const assetId = await individualAsset(title);
      const ownAssetId = await individualAsset(`ZZ Own ${status}`);
      await booking("ZZ Holder", BookingStatus.RESERVED, [{ assetId }]);
      const target = await booking("ZZ Target", status, [
        { assetId: ownAssetId },
      ]);

      await expect(
        add(target.id, { assetIds: [assetId] })
      ).rejects.toMatchObject({
        status: 400,
        title: "Booking conflict",
        message: expect.stringContaining(
          `Some assets are already booked or checked out for an overlapping period: ${title}.`
        ),
      });
      expect(await assetsOn(target.id)).toEqual([ownAssetId]);
    },
    60_000
  );

  it("refuses a kit another booking has reserved, when only the kit itself is taken", async () => {
    // The kit's only member is quantity-tracked, with stock for both bookings:
    // the asset rule exempts it and the pool has room, so the refusal can only
    // be the kit rule's.
    const assetId = (
      await db.asset.create({
        data: {
          title: "ZZ Hose Couplings",
          type: AssetType.QUANTITY_TRACKED,
          quantity: 20,
          consumptionType: "TWO_WAY",
          userId,
          organizationId,
        },
      })
    ).id;
    const kitId = (
      await db.kit.create({
        data: { name: "ZZ Pump Kit", createdById: userId, organizationId },
      })
    ).id;
    const assetKitId = (
      await db.assetKit.create({
        data: { assetId, kitId, organizationId, quantity: 4 },
      })
    ).id;
    await booking("ZZ Kit holder", BookingStatus.RESERVED, [
      { assetId, quantity: 4, assetKitId, sourceKitId: kitId },
    ]);
    const target = await booking("ZZ Kit target", BookingStatus.RESERVED, []);

    await expect(
      add(target.id, {
        assetIds: [],
        kitIds: [kitId],
        kitSlices: await buildKitSlicesForBooking({
          kitIds: [kitId],
          organizationId,
        }),
      })
    ).rejects.toMatchObject({
      status: 400,
      title: "Booking conflict",
      message: expect.stringContaining(
        "Some kits are already booked or checked out for an overlapping period: ZZ Pump Kit."
      ),
    });
    expect(await assetsOn(target.id)).toEqual([]);
  }, 60_000);

  it("lets a draft list an asset another booking has reserved", async () => {
    const assetId = await individualAsset("ZZ Drafted Pump");
    await booking("ZZ Holder", BookingStatus.RESERVED, [{ assetId }]);
    const target = await booking("ZZ Draft", BookingStatus.DRAFT, []);

    await add(target.id, { assetIds: [assetId] });

    expect(await assetsOn(target.id)).toEqual([assetId]);
  }, 60_000);

  it("adds an asset another booking holds on other dates", async () => {
    const assetId = await individualAsset("ZZ Later Pump");
    await booking("ZZ Later job", BookingStatus.RESERVED, [{ assetId }], {
      from: hoursFromNow(72),
      to: hoursFromNow(74),
    });
    const target = await booking("ZZ Target", BookingStatus.RESERVED, []);

    await add(target.id, { assetIds: [assetId] });

    expect(await assetsOn(target.id)).toEqual([assetId]);
  }, 60_000);

  it("adds a free asset beside one the booking already holds, even when that one clashes", async () => {
    // A clash that already exists is settled at check-out or by removing the
    // item. It must not stop the booking from being edited meanwhile.
    const heldId = await individualAsset("ZZ Clashing Pump");
    const freeId = await individualAsset("ZZ Free Pump");
    await booking("ZZ Holder", BookingStatus.RESERVED, [{ assetId: heldId }]);
    const target = await booking("ZZ Target", BookingStatus.RESERVED, [
      { assetId: heldId },
    ]);

    await add(target.id, { assetIds: [heldId, freeId] });

    expect(await assetsOn(target.id)).toEqual([heldId, freeId].sort());
  }, 60_000);
});
