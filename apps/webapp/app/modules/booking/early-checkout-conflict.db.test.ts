// @vitest-environment node
/**
 * Checking a reservation out early, on a real database.
 *
 * An early check-out takes the assets now, whatever the operator answers to
 * "adjust the start date": with the date adjusted the booking's own window
 * grows to start now, without it the stored window stays but the assets are
 * still gone from now on. Either way, another reservation of the same asset
 * between now and this booking's planned start must refuse the check-out.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `EARLY_CHECKOUT_TEST_DATABASE_URL` is set. It creates its own user and
 * workspace and deletes them at the end:
 *
 *   EARLY_CHECKOUT_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/booking/early-checkout-conflict.db.test.ts
 *
 * @see {@link file://./service.server.ts} `checkoutBooking`, `partialCheckoutBooking`
 * @see {@link file://./helpers.ts} `isBookingEarlyCheckout`
 */

import { BookingStatus, OrganizationRoles } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessFor } from "@helpers/role-access";
import { CheckoutIntentEnum } from "~/components/booking/checkout-dialog";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as BookingService from "./service.server";

const DATABASE_URL = process.env.EARLY_CHECKOUT_TEST_DATABASE_URL;

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const HINTS = { timeZone: "UTC", locale: "en-US" } as const;

describe.skipIf(!DATABASE_URL)(
  "early check-out conflicts (real database)",
  () => {
    let db: typeof DbModule.db;
    let bookings: typeof BookingService;

    const stamp = Date.now().toString(36);
    let userId = "";
    let organizationId = "";
    let teamMemberId = "";

    beforeAll(async () => {
      // The test environment points Prisma at a placeholder; the client is
      // built on first import, so switch the URL before importing anything.
      process.env.DATABASE_URL = DATABASE_URL ?? "";
      process.env.DIRECT_URL = DATABASE_URL ?? "";
      delete (globalThis as { __db__?: unknown }).__db__;

      ({ db } = await import("~/database/db.server"));
      bookings = await import("./service.server");

      userId = (
        await db.user.create({
          data: {
            email: `early-checkout-test-${stamp}@example.com`,
            firstName: "EarlyCheckout",
            lastName: "Test",
          },
        })
      ).id;
      organizationId = (
        await db.organization.create({
          data: { name: `ZZ Early checkout test ${stamp}`, userId },
        })
      ).id;
      teamMemberId = (
        await db.teamMember.create({
          data: { name: "ZZ Field Tech", organizationId },
        })
      ).id;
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

    /** A reserved booking holding `assetId` from `from` to `to`. */
    async function reservation(
      name: string,
      assetId: string,
      from: Date,
      to: Date
    ) {
      return db.booking.create({
        data: {
          name,
          status: BookingStatus.RESERVED,
          creatorId: userId,
          organizationId,
          custodianTeamMemberId: teamMemberId,
          from,
          to,
          bookingAssets: { create: { assetId } },
        },
      });
    }

    /**
     * Two back-to-back reservations of one pump: the first starts in three
     * hours, the second a minute after the first ends. Returns the second.
     */
    async function backToBack(title: string) {
      const assetId = (
        await db.asset.create({ data: { title, userId, organizationId } })
      ).id;
      const firstStart = new Date(Date.now() + 3 * HOUR);
      await reservation(
        "ZZ First job",
        assetId,
        firstStart,
        new Date(firstStart.getTime() + HOUR)
      );
      const second = await reservation(
        "ZZ Second job",
        assetId,
        new Date(firstStart.getTime() + HOUR + MINUTE),
        new Date(firstStart.getTime() + 2 * HOUR)
      );
      return { assetId, second };
    }

    /** Checks `booking` out now, the way the booking page does. */
    function checkOutNow(
      booking: { id: string; from: Date | null; to: Date | null },
      intentChoice: CheckoutIntentEnum
    ) {
      return bookings.checkoutBooking({
        id: booking.id,
        organizationId,
        intentChoice,
        hints: HINTS,
        from: booking.from,
        to: booking.to,
        userId,
        access: accessFor([OrganizationRoles.ADMIN]),
      });
    }

    /** The stored state of `bookingId` and `assetId` after the attempt. */
    async function stateOf(bookingId: string, assetId: string) {
      const [booking, asset] = await Promise.all([
        db.booking.findFirstOrThrow({
          where: { id: bookingId, organizationId },
          select: { status: true, from: true },
        }),
        db.asset.findFirstOrThrow({
          where: { id: assetId, organizationId, archivedAt: null },
          select: { status: true },
        }),
      ]);
      return {
        bookingStatus: booking.status,
        from: booking.from,
        assetStatus: asset.status,
      };
    }

    it.each([
      ["adjusting the start date", CheckoutIntentEnum["with-adjusted-date"]],
      ["keeping the start date", CheckoutIntentEnum["without-adjusted-date"]],
    ])(
      "refuses an early check-out over an earlier reservation, %s",
      async (_label, intentChoice) => {
        const { assetId, second } = await backToBack(`ZZ Pump ${intentChoice}`);

        await expect(checkOutNow(second, intentChoice)).rejects.toMatchObject({
          status: 400,
          title: "Booking conflict",
        });

        expect(await stateOf(second.id, assetId)).toEqual({
          bookingStatus: BookingStatus.RESERVED,
          from: second.from,
          assetStatus: "AVAILABLE",
        });
      },
      60_000
    );

    it("refuses a later scan over an earlier reservation, after a first scan that kept the start date", async () => {
      const { assetId, second } = await backToBack("ZZ Pump two scans");
      const hoseId = (
        await db.asset.create({
          data: { title: "ZZ Hose two scans", userId, organizationId },
        })
      ).id;
      await db.bookingAsset.create({
        data: { bookingId: second.id, assetId: hoseId },
      });
      const scan = (scannedAssetId: string) =>
        bookings.partialCheckoutBooking({
          id: second.id,
          organizationId,
          assetIds: [scannedAssetId],
          intentChoice: CheckoutIntentEnum["without-adjusted-date"],
          hints: HINTS,
          userId,
          access: accessFor([OrganizationRoles.ADMIN]),
        });

      // The hose is free: the booking goes out and keeps its planned start.
      await scan(hoseId);
      expect(await stateOf(second.id, hoseId)).toEqual({
        bookingStatus: BookingStatus.ONGOING,
        from: second.from,
        assetStatus: "CHECKED_OUT",
      });

      await expect(scan(assetId)).rejects.toMatchObject({
        status: 400,
        title: "Booking conflict",
      });
      expect((await stateOf(second.id, assetId)).assetStatus).toBe("AVAILABLE");
    }, 60_000);

    it("still checks out early when nothing else holds the asset before the start", async () => {
      const assetId = (
        await db.asset.create({
          data: { title: "ZZ Free Pump", userId, organizationId },
        })
      ).id;
      const start = new Date(Date.now() + 3 * HOUR);
      const booking = await reservation(
        "ZZ Only job",
        assetId,
        start,
        new Date(start.getTime() + HOUR)
      );

      await checkOutNow(booking, CheckoutIntentEnum["with-adjusted-date"]);

      const after = await stateOf(booking.id, assetId);
      expect(after.bookingStatus).toBe(BookingStatus.ONGOING);
      expect(after.assetStatus).toBe("CHECKED_OUT");
      expect(after.from!.getTime()).toBeLessThan(start.getTime());
    }, 60_000);

    it("refuses a scan to check out over an item already on the booking that another booking holds before the start, and assigns nothing new", async () => {
      const { assetId, second } = await backToBack("ZZ Rolled back pump");
      const freeAssetId = (
        await db.asset.create({
          data: { title: "ZZ Free light", userId, organizationId },
        })
      ).id;
      const { fulfilAndCheckOut } = await import(
        "./fulfil-and-checkout.server"
      );

      // The pump is on the second booking already and the first job holds it
      // until the second starts; the light is free and new to the booking.
      await expect(
        fulfilAndCheckOut({
          bookingId: second.id,
          organizationId,
          userId,
          assetIds: [assetId, freeAssetId],
          kitIds: [],
          hints: HINTS,
          access: accessFor([OrganizationRoles.ADMIN]),
          checkoutIntentChoice: CheckoutIntentEnum["without-adjusted-date"],
          requireExplicitCheckout: true,
        })
      ).rejects.toThrow(/already booked or checked out/);

      // The assign ran in the check-out's transaction and rolled back with it.
      expect(
        await db.bookingAsset.count({
          where: { bookingId: second.id, assetId: freeAssetId },
        })
      ).toBe(0);
      expect((await stateOf(second.id, assetId)).bookingStatus).toBe(
        BookingStatus.RESERVED
      );
    }, 60_000);

    it("refuses a scan to check out of a kit member scanned loose whose kit is held before the start, and assigns nothing new", async () => {
      const cameraId = (
        await db.asset.create({
          data: { title: "ZZ Kit camera", userId, organizationId },
        })
      ).id;
      const kit = await db.kit.create({
        data: { name: "ZZ Camera case", organizationId, createdById: userId },
      });
      const membership = await db.assetKit.create({
        data: { assetId: cameraId, kitId: kit.id, organizationId },
      });
      const kitSlice = {
        assetId: cameraId,
        assetKitId: membership.id,
        sourceKitId: kit.id,
      };
      const firstStart = new Date(Date.now() + 3 * HOUR);
      const bookingWithKit = (name: string, from: Date, to: Date) =>
        db.booking.create({
          data: {
            name,
            status: BookingStatus.RESERVED,
            creatorId: userId,
            organizationId,
            custodianTeamMemberId: teamMemberId,
            from,
            to,
            bookingAssets: { create: kitSlice },
          },
        });
      await bookingWithKit(
        "ZZ First shoot",
        firstStart,
        new Date(firstStart.getTime() + HOUR)
      );
      const second = await bookingWithKit(
        "ZZ Second shoot",
        new Date(firstStart.getTime() + HOUR + MINUTE),
        new Date(firstStart.getTime() + 2 * HOUR)
      );
      const freeAssetId = (
        await db.asset.create({
          data: { title: "ZZ Free tripod", userId, organizationId },
        })
      ).id;
      const { fulfilAndCheckOut } = await import(
        "./fulfil-and-checkout.server"
      );

      // The camera is on the second shoot only through its case, which the
      // first shoot holds until the second starts. It is scanned on its own,
      // with a tripod that is new to the booking.
      await expect(
        fulfilAndCheckOut({
          bookingId: second.id,
          organizationId,
          userId,
          assetIds: [cameraId, freeAssetId],
          kitIds: [],
          hints: HINTS,
          access: accessFor([OrganizationRoles.ADMIN]),
          checkoutIntentChoice: CheckoutIntentEnum["without-adjusted-date"],
          requireExplicitCheckout: true,
        })
      ).rejects.toThrow(/already booked or checked out/);

      // The assign ran in the check-out's transaction and rolled back with it.
      expect(
        await db.bookingAsset.count({
          where: { bookingId: second.id, assetId: freeAssetId },
        })
      ).toBe(0);
    }, 60_000);
  }
);
