// @vitest-environment node
/**
 * The booking side of "out of service", on a real database.
 *
 * The CI suites run the booking guards over a fake client, which proves each
 * path reaches its guard but not that the predicates select the right rows.
 * Three of them only Postgres can answer:
 *
 * - **The model pool, on both sides.** Book-by-model leaves an out-of-service
 *   unit out of the pool, and out of what a booking is charged for holding.
 *   Filtering one side only would refuse extending an ongoing booking that
 *   has such a unit out.
 * - **"Still to go out".** A kit is refused over an out-of-service member
 *   unless this booking has already sent that member out, which is a
 *   relation filter on the member's slices.
 * - **The flags.** The booking page flag and the bookings list flag select
 *   the bookings Reserve and Check out would refuse, and no others.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `OUT_OF_SERVICE_TEST_DATABASE_URL` is set. It creates its own user and
 * workspace and deletes both at the end:
 *
 *   OUT_OF_SERVICE_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/booking/out-of-service-booking.db.test.ts
 *
 * @see {@link file://./out-of-service-guard.server.ts}
 * @see {@link file://./../booking-model-request/service.server.ts} the model pool
 * @see {@link file://./../../../test/routes-tests/out-of-service-booking-starts.test.ts} every entry point, over a fake client
 * @see {@link file://./../../utils/out-of-service-guards.db.test.ts} the guards' own predicates
 */

import { BookingStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as OutOfService from "~/modules/asset/out-of-service.server";
import type * as ModelRequests from "~/modules/booking-model-request/service.server";
import type * as KitHolds from "./kit-holds.server";
import type * as ListFlags from "./list-flags.server";
import type * as BookingService from "./service.server";

const DATABASE_URL = process.env.OUT_OF_SERVICE_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)(
  "out of service on bookings (real database)",
  () => {
    let db: typeof DbModule.db;
    let models: typeof ModelRequests;
    let kitHolds: typeof KitHolds;
    let listFlags: typeof ListFlags;
    let bookings: typeof BookingService;
    let outOfService: typeof OutOfService;

    const stamp = Date.now().toString(36);
    const BROKEN_SINCE = new Date("2026-11-30T09:00:00Z");
    const day = (n: number) => new Date(Date.UTC(2031, 0, n, 9));
    let userId = "";
    let organizationId = "";
    let teamMemberId = "";
    let modelId = "";

    /** Asset ids by role in the fixture. */
    const assets = {
      /** Unit of the model, out on the ongoing booking, taken out per test. */
      laptopA: "",
      /** The model's other unit. */
      laptopB: "",
      /** Kit member, out of service. */
      lens: "",
      /** Kit member, in service. */
      body: "",
      /** Loose asset, out of service. */
      drill: "",
      /** Loose asset, in service. */
      saw: "",
    };
    let kitId = "";
    /** Booking ids by role in the fixture. */
    const booking = {
      /** ONGOING, holds laptop A, sent out. */
      ongoingWithLaptop: "",
      /** RESERVED after it, owed units of the model. */
      owedLaptops: "",
      /** ONGOING, holds the kit: its slices are set per test. */
      withKit: "",
      /** DRAFT, holds the out-of-service drill and the saw. */
      draftWithDrill: "",
      /** DRAFT, holds only the saw. */
      draftClean: "",
    };

    /** Sets or clears an asset's out-of-service stamp. */
    const setOutOfService = (assetId: string, broken: boolean) =>
      db.asset.update({
        where: { id: assetId, organizationId },
        data: { outOfServiceAt: broken ? BROKEN_SINCE : null },
      });

    /** Marks an asset's slice on a booking as sent out, or not. */
    const setSentOut = (bookingId: string, assetId: string, sentOut: boolean) =>
      db.bookingAsset.updateMany({
        where: { bookingId, assetId },
        data: { checkedOutAt: sentOut ? day(2) : null },
      });

    /** Runs `fn` and returns what it threw, or `null` when it passed. */
    async function refusalOf(fn: () => Promise<unknown>) {
      try {
        await fn();
        return null;
      } catch (error) {
        return error as {
          status?: number;
          message: string;
          additionalData?: Record<string, unknown>;
        };
      }
    }

    beforeAll(async () => {
      // The test environment points Prisma at a placeholder; the client is
      // built on first import, so switch the URL before importing anything.
      process.env.DATABASE_URL = DATABASE_URL ?? "";
      process.env.DIRECT_URL = DATABASE_URL ?? "";
      delete (globalThis as { __db__?: unknown }).__db__;

      ({ db } = await import("~/database/db.server"));
      models = await import("~/modules/booking-model-request/service.server");
      kitHolds = await import("./kit-holds.server");
      listFlags = await import("./list-flags.server");
      bookings = await import("./service.server");
      outOfService = await import("~/modules/asset/out-of-service.server");

      userId = (
        await db.user.create({
          data: {
            email: `out-of-service-booking-test-${stamp}@example.com`,
            firstName: "OutOfService",
            lastName: "Booking",
          },
        })
      ).id;
      organizationId = (
        await db.organization.create({
          data: { name: `ZZ Out of service booking test ${stamp}`, userId },
        })
      ).id;
      teamMemberId = (
        await db.teamMember.create({
          data: { name: "ZZ Custodian", organizationId },
        })
      ).id;
      modelId = (
        await db.assetModel.create({
          data: { name: `ZZ Laptop ${stamp}`, organizationId, userId },
        })
      ).id;

      const newAsset = async (
        title: string,
        data: { outOfServiceAt?: Date; assetModelId?: string } = {}
      ) =>
        (
          await db.asset.create({
            data: { title, userId, organizationId, ...data },
          })
        ).id;

      assets.laptopA = await newAsset("ZZ Laptop A", { assetModelId: modelId });
      assets.laptopB = await newAsset("ZZ Laptop B", { assetModelId: modelId });
      assets.lens = await newAsset("ZZ Lens", { outOfServiceAt: BROKEN_SINCE });
      assets.body = await newAsset("ZZ Body");
      assets.drill = await newAsset("ZZ Drill", {
        outOfServiceAt: BROKEN_SINCE,
      });
      assets.saw = await newAsset("ZZ Saw");

      kitId = (
        await db.kit.create({
          data: { name: "ZZ Camera Kit", organizationId, createdById: userId },
        })
      ).id;
      await db.assetKit.createMany({
        data: [assets.lens, assets.body].map((assetId) => ({
          assetId,
          kitId,
          organizationId,
          quantity: 1,
        })),
      });
      const memberships = await db.assetKit.findMany({
        where: { kitId, organizationId },
        select: { id: true, assetId: true },
      });

      const newBooking = async (
        name: string,
        status: BookingStatus,
        window: { from: Date; to: Date },
        slices: Array<{ assetId: string; viaKit?: boolean; sentOut?: boolean }>
      ) =>
        (
          await db.booking.create({
            data: {
              name,
              status,
              ...window,
              originalFrom: window.from,
              originalTo: window.to,
              organizationId,
              creatorId: userId,
              custodianTeamMemberId: teamMemberId,
              bookingAssets: {
                create: slices.map((slice) => ({
                  assetId: slice.assetId,
                  checkedOutAt: slice.sentOut ? day(2) : null,
                  ...(slice.viaKit && {
                    assetKitId: memberships.find(
                      (m) => m.assetId === slice.assetId
                    )?.id,
                    sourceKitId: kitId,
                  }),
                })),
              },
            },
          })
        ).id;

      booking.ongoingWithLaptop = await newBooking(
        "ZZ Ongoing with laptop",
        BookingStatus.ONGOING,
        { from: day(1), to: day(5) },
        [{ assetId: assets.laptopA, sentOut: true }]
      );
      booking.owedLaptops = await newBooking(
        "ZZ Owed laptops",
        BookingStatus.RESERVED,
        { from: day(6), to: day(8) },
        []
      );
      await db.bookingModelRequest.create({
        data: {
          bookingId: booking.owedLaptops,
          assetModelId: modelId,
          quantity: 1,
        },
      });
      booking.withKit = await newBooking(
        "ZZ With kit",
        BookingStatus.ONGOING,
        { from: day(1), to: day(5) },
        [
          { assetId: assets.lens, viaKit: true },
          { assetId: assets.body, viaKit: true },
        ]
      );
      booking.draftWithDrill = await newBooking(
        "ZZ Draft with drill",
        BookingStatus.DRAFT,
        { from: day(20), to: day(22) },
        [{ assetId: assets.drill }, { assetId: assets.saw }]
      );
      booking.draftClean = await newBooking(
        "ZZ Draft clean",
        BookingStatus.DRAFT,
        { from: day(30), to: day(32) },
        [{ assetId: assets.saw }]
      );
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

    describe("the model pool leaves out-of-service units out, on both sides", () => {
      /** The pool of the model over the days the ongoing booking would add. */
      const poolOverAddedDays = async () =>
        (
          await models.getAssetModelAvailabilities({
            assetModelIds: [modelId],
            organizationId,
            bookingId: booking.ongoingWithLaptop,
            from: day(5),
            to: day(7),
          })
        ).get(modelId);

      /** Extends the ongoing booking's window, as `extendBooking` measures it. */
      const extensionRefusal = () =>
        refusalOf(() =>
          db.$transaction((tx) =>
            models.assertModelUnitsNotReservedElsewhere({
              assets: [
                {
                  id: assets.laptopA,
                  title: "ZZ Laptop A",
                  assetModelId: modelId,
                },
              ],
              bookingId: booking.ongoingWithLaptop,
              bookingStatus: BookingStatus.ONGOING,
              windowChanged: true,
              organizationId,
              from: day(5),
              to: day(7),
              tx,
            })
          )
        );

      it("counts both units while both are in service, and the extension fits", async () => {
        await setOutOfService(assets.laptopA, false);

        // Two units; the other booking is owed one of them over those days.
        expect(await poolOverAddedDays()).toMatchObject({
          total: 2,
          available: 1,
        });
        expect(await extensionRefusal()).toBeNull();
      });

      it("drops the unit from the pool and from the booking's own footprint once it is out of service", async () => {
        await setOutOfService(assets.laptopA, true);

        // One unit left, and the other booking is owed it: nothing is free.
        expect(await poolOverAddedDays()).toMatchObject({
          total: 1,
          available: 0,
        });
        const held = await models.readOwnNamedUnits({
          bookingId: booking.ongoingWithLaptop,
          assetModelIds: [modelId],
          organizationId,
          tx: db,
        });
        expect([...(held.get(modelId)?.unitIds ?? [])]).toEqual([]);
        expect([...(held.get(modelId)?.outOfServiceUnitIds ?? [])]).toEqual([
          assets.laptopA,
        ]);
      });

      it("does not refuse extending the ongoing booking that has the out-of-service unit out", async () => {
        await setOutOfService(assets.laptopA, true);

        // The pool has nothing free, but the booking's unit is not in it: the
        // extension takes nothing the other booking could draw on.
        expect(await extensionRefusal()).toBeNull();
      });

      it("still refuses the extension when the booking's unit is in service and the pool is fully owed", async () => {
        await setOutOfService(assets.laptopA, false);
        await db.bookingModelRequest.updateMany({
          where: { bookingId: booking.owedLaptops, assetModelId: modelId },
          data: { quantity: 2 },
        });

        try {
          // Two units, both owed to the other booking over the added days.
          expect(await extensionRefusal()).toMatchObject({ status: 400 });
        } finally {
          await db.bookingModelRequest.updateMany({
            where: { bookingId: booking.owedLaptops, assetModelId: modelId },
            data: { quantity: 1 },
          });
        }
      });

      it("counts the reservations a take-out leaves short", async () => {
        await setOutOfService(assets.laptopA, false);
        await db.bookingModelRequest.updateMany({
          where: { bookingId: booking.owedLaptops, assetModelId: modelId },
          data: { quantity: 2 },
        });

        try {
          const countAfter = (broken: boolean) =>
            db.$transaction(async (tx) => {
              await tx.asset.update({
                where: { id: assets.laptopB, organizationId },
                data: { outOfServiceAt: broken ? BROKEN_SINCE : null },
              });
              return outOfService.countModelReservationsShortAfterTakeOut({
                assetModelIds: [modelId],
                organizationId,
                tx,
              });
            });

          // Owed two of two units: nothing is short until one leaves service.
          expect(await countAfter(false)).toBe(0);
          expect(await countAfter(true)).toBe(1);
        } finally {
          await setOutOfService(assets.laptopB, false);
          await db.bookingModelRequest.updateMany({
            where: { bookingId: booking.owedLaptops, assetModelId: modelId },
            data: { quantity: 1 },
          });
        }
      });
    });

    describe("a kit member that is still to go out", () => {
      const kitRefusal = (bookingId?: string) =>
        refusalOf(() =>
          kitHolds.assertKitsHaveNoOutOfServiceAssets(db, {
            kitIds: [kitId],
            organizationId,
            action: "checkout",
            canPutBack: true,
            ignoreMembersSentOutOnBookingId: bookingId,
          })
        );

      it("refuses the kit while its out-of-service member has not gone out on the booking", async () => {
        await setSentOut(booking.withKit, assets.lens, false);

        expect(await kitRefusal(booking.withKit)).toMatchObject({
          status: 400,
          message:
            'Kit "ZZ Camera Kit" cannot be checked out because "ZZ Lens" is out of service. Remove the kit from the booking or put it back in service.',
          additionalData: {
            reason: "out-of-service",
            outOfServiceKitIds: [kitId],
            outOfServiceAssetIds: [assets.lens],
          },
        });
      });

      it("lets the rest of the kit go once the booking has sent that member out", async () => {
        await setSentOut(booking.withKit, assets.lens, true);

        expect(await kitRefusal(booking.withKit)).toBeNull();
      });

      it("still refuses the kit for another booking, and when no booking is named", async () => {
        await setSentOut(booking.withKit, assets.lens, true);

        // Sent out on the kit booking, not on this one.
        expect(await kitRefusal(booking.draftClean)).toMatchObject({
          status: 400,
        });
        expect(await kitRefusal()).toMatchObject({ status: 400 });
      });
    });

    describe("a whole booking, as Reserve and Check out judge it", () => {
      const departuresRefusal = (
        bookingId: string,
        action: "reserve" | "checkout"
      ) =>
        refusalOf(() =>
          bookings.assertBookingDeparturesAreInService({
            bookingId,
            organizationId,
            action,
            actorUserId: userId,
          })
        );

      it("refuses a draft holding an out-of-service asset, by name", async () => {
        const refusal = await departuresRefusal(
          booking.draftWithDrill,
          "reserve"
        );

        expect(refusal).toMatchObject({
          status: 400,
          additionalData: {
            reason: "out-of-service",
            outOfServiceAssetIds: [assets.drill],
          },
        });
        expect(refusal?.message).toContain(
          '"ZZ Drill" is out of service and cannot be reserved.'
        );
      });

      it("passes a draft whose assets are all in service", async () => {
        expect(await departuresRefusal(booking.draftClean, "reserve")).toBe(
          null
        );
      });

      it("refuses a booking whose kit has an out-of-service member still to go, naming the kit", async () => {
        await setSentOut(booking.withKit, assets.lens, false);

        const refusal = await departuresRefusal(booking.withKit, "checkout");

        expect(refusal?.message).toContain(
          'Kit "ZZ Camera Kit" cannot be checked out because "ZZ Lens" is out of service.'
        );
      });

      it("passes the same booking once the out-of-service member has gone out", async () => {
        await setSentOut(booking.withKit, assets.lens, true);

        expect(await departuresRefusal(booking.withKit, "checkout")).toBe(null);
      });
    });

    describe("the flags the buttons read", () => {
      const listFlag = () =>
        listFlags.getBookingIdsWithOutOfServiceAssets({
          bookingIds: Object.values(booking),
          organizationId,
        });

      const pageFlag = async (bookingId: string) => {
        const slices = await db.bookingAsset.findMany({
          where: { bookingId },
          select: { assetId: true },
        });
        const row = await db.booking.findUniqueOrThrow({
          where: { id: bookingId, organizationId },
          select: { id: true, from: true, to: true },
        });
        const flags = await bookings.getBookingFlags({
          ...row,
          assetIds: slices.map((slice) => slice.assetId),
          organizationId,
        });
        return flags.hasOutOfServiceAssets;
      };

      it("flags the bookings with an out-of-service asset still to go out, kit members included", async () => {
        await setSentOut(booking.withKit, assets.lens, false);
        await setOutOfService(assets.laptopA, true);

        // The laptop is out of service but already out on its booking.
        expect([...(await listFlag())].sort()).toEqual(
          [booking.draftWithDrill, booking.withKit].sort()
        );
        expect(await pageFlag(booking.draftWithDrill)).toBe(true);
        expect(await pageFlag(booking.withKit)).toBe(true);
        expect(await pageFlag(booking.ongoingWithLaptop)).toBe(false);
        expect(await pageFlag(booking.draftClean)).toBe(false);
      });

      it("stops flagging a booking once its out-of-service member has gone out", async () => {
        await setSentOut(booking.withKit, assets.lens, true);

        expect([...(await listFlag())]).toEqual([booking.draftWithDrill]);
        expect(await pageFlag(booking.withKit)).toBe(false);
      });
    });
  }
);
