// @vitest-environment node
/**
 * The manual placement cap (`enforce_asset_location_sum_within_total`) on a
 * real database.
 *
 * The trigger keeps the hand-placed units of a quantity-tracked asset within
 * its stock, and it is a deferred constraint trigger, so only a commit against
 * Postgres shows what it accepts. The mocked suites cannot see it.
 *
 * The fixture is the state a stock decrease leaves when units held elsewhere
 * are consumed and the asset is placed at several locations: 10 units placed
 * by hand, a kit slice of 2, and stock down to 8. From there:
 *
 * - writes that cannot raise the hand-placed total commit: lowering or
 *   deleting a placement, relocating one with the same quantity, moving the
 *   kit slice, adding another kit slice;
 * - writes that add hand-placed units are refused: raising a placement,
 *   adding one, moving units between placements, turning the kit row into a
 *   manual one, moving a placement onto another asset that is already full;
 * - bringing the placements within stock commits.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `PLACEMENT_SUM_TEST_DATABASE_URL` is set. It creates its own user and
 * workspace and deletes both at the end:
 *
 *   PLACEMENT_SUM_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/asset/placement-sum-trigger.db.test.ts
 *
 * @see {@link file://./placement-reconcile.server.ts} the reconcile that leaves this state
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// Types only: the module is imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";

const DATABASE_URL = process.env.PLACEMENT_SUM_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)(
  "manual placement cap on an over-placed asset (real database)",
  () => {
    let db: typeof DbModule.db;

    const stamp = Date.now().toString(36);
    let userId = "";
    let organizationId = "";
    let assetId = "";
    let kitId = "";
    /** A second kit, for adding a kit slice while the asset is over-placed. */
    let otherKitId = "";
    /** A second quantity-tracked asset, fully placed at the shelf. */
    let fullAssetId = "";
    const loc = { shelf: "", cage: "", van: "" };

    /** Placement row ids, rebuilt before every test. */
    const row = { shelf: "", cage: "", kit: "" };

    beforeAll(async () => {
      // The test environment points Prisma at a placeholder; the client is
      // built on first import, so switch the URL before importing anything.
      process.env.DATABASE_URL = DATABASE_URL ?? "";
      process.env.DIRECT_URL = DATABASE_URL ?? "";
      delete (globalThis as { __db__?: unknown }).__db__;

      ({ db } = await import("~/database/db.server"));

      userId = (
        await db.user.create({
          data: {
            email: `placement-sum-${stamp}@example.com`,
            firstName: "Placement",
            lastName: "Sum",
          },
        })
      ).id;
      organizationId = (
        await db.organization.create({
          data: { name: `ZZ Placement sum ${stamp}`, userId },
        })
      ).id;

      for (const key of Object.keys(loc) as Array<keyof typeof loc>) {
        loc[key] = (
          await db.location.create({
            data: { name: `ZZ ${key}`, organizationId, userId },
          })
        ).id;
      }

      assetId = (
        await db.asset.create({
          data: {
            title: "ZZ Cable ties",
            type: "QUANTITY_TRACKED",
            quantity: 10,
            userId,
            organizationId,
          },
        })
      ).id;
      kitId = (
        await db.kit.create({
          data: {
            name: "ZZ Kit",
            organizationId,
            createdById: userId,
            locationId: loc.shelf,
          },
        })
      ).id;
      otherKitId = (
        await db.kit.create({
          data: {
            name: "ZZ Other kit",
            organizationId,
            createdById: userId,
            locationId: loc.van,
          },
        })
      ).id;

      fullAssetId = (
        await db.asset.create({
          data: {
            title: "ZZ Zip bags",
            type: "QUANTITY_TRACKED",
            quantity: 3,
            userId,
            organizationId,
          },
        })
      ).id;
      await db.assetLocation.create({
        data: {
          assetId: fullAssetId,
          organizationId,
          locationId: loc.shelf,
          quantity: 3,
        },
      });
    }, 60_000);

    beforeEach(async () => {
      await db.assetLocation.deleteMany({ where: { assetId } });
      await db.assetKit.deleteMany({ where: { assetId } });
      await db.asset.update({
        where: { id: assetId, organizationId },
        data: { quantity: 10 },
      });

      row.shelf = (
        await db.assetLocation.create({
          data: { assetId, organizationId, locationId: loc.shelf, quantity: 5 },
        })
      ).id;
      row.cage = (
        await db.assetLocation.create({
          data: { assetId, organizationId, locationId: loc.cage, quantity: 5 },
        })
      ).id;
      const assetKitId = (
        await db.assetKit.create({
          data: { assetId, kitId, organizationId, quantity: 2 },
        })
      ).id;
      row.kit = (
        await db.assetLocation.create({
          data: {
            assetId,
            organizationId,
            locationId: loc.shelf,
            quantity: 2,
            assetKitId,
          },
        })
      ).id;

      // Stock drops below the hand-placed total without touching the
      // placements, as the ambiguous stock-decrease reconcile does.
      await db.asset.update({
        where: { id: assetId, organizationId },
        data: { quantity: 8 },
      });
    });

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

    /** Hand-placed units, as the trigger counts them. */
    async function placedByHand() {
      const { _sum } = await db.assetLocation.aggregate({
        where: { assetId, assetKitId: null },
        _sum: { quantity: true },
      });
      return _sum.quantity ?? 0;
    }

    it("commits a placement lowered while the total stays above stock", async () => {
      await db.$transaction((tx) =>
        tx.assetLocation.update({
          where: { id: row.shelf, organizationId },
          data: { quantity: 4 },
        })
      );

      expect(await placedByHand()).toBe(9);
    });

    it("commits a deleted placement", async () => {
      await db.$transaction((tx) =>
        tx.assetLocation.delete({ where: { id: row.cage, organizationId } })
      );

      expect(await placedByHand()).toBe(5);
    });

    it("commits a placement relocated with the same quantity", async () => {
      await db.$transaction((tx) =>
        tx.assetLocation.update({
          where: { id: row.cage, organizationId },
          data: { locationId: loc.van },
        })
      );

      const relocated = await db.assetLocation.findUniqueOrThrow({
        where: { id: row.cage, organizationId },
      });
      expect(relocated.locationId).toBe(loc.van);
      expect(await placedByHand()).toBe(10);
    });

    it("commits another kit slice added while over stock", async () => {
      await db.$transaction(async (tx) => {
        const assetKitId = (
          await tx.assetKit.create({
            data: { assetId, kitId: otherKitId, organizationId, quantity: 1 },
          })
        ).id;
        await tx.assetLocation.create({
          data: {
            assetId,
            organizationId,
            locationId: loc.van,
            quantity: 1,
            assetKitId,
          },
        });
      });

      expect(
        await db.assetLocation.count({
          where: { assetId, assetKitId: { not: null } },
        })
      ).toBe(2);
    });

    it("commits a move of the kit slice", async () => {
      await db.$transaction((tx) =>
        tx.assetLocation.update({
          where: { id: row.kit, organizationId },
          data: { locationId: loc.van },
        })
      );

      const moved = await db.assetLocation.findUniqueOrThrow({
        where: { id: row.kit, organizationId },
      });
      expect(moved.locationId).toBe(loc.van);
    });

    it("refuses a placement raised above stock", async () => {
      await expect(
        db.$transaction((tx) =>
          tx.assetLocation.update({
            where: { id: row.cage, organizationId },
            data: { quantity: 6 },
          })
        )
      ).rejects.toThrow(/exceeds Asset.quantity/);

      expect(await placedByHand()).toBe(10);
    });

    it("refuses a new placement while the total is above stock", async () => {
      await expect(
        db.$transaction((tx) =>
          tx.assetLocation.create({
            data: { assetId, organizationId, locationId: loc.van, quantity: 1 },
          })
        )
      ).rejects.toThrow(/exceeds Asset.quantity/);

      expect(await placedByHand()).toBe(10);
    });

    it("refuses moving units between placements while over stock", async () => {
      await expect(
        db.$transaction(async (tx) => {
          await tx.assetLocation.update({
            where: { id: row.shelf, organizationId },
            data: { quantity: 3 },
          });
          await tx.assetLocation.update({
            where: { id: row.cage, organizationId },
            data: { quantity: 7 },
          });
        })
      ).rejects.toThrow(/exceeds Asset.quantity/);

      expect(await placedByHand()).toBe(10);
    });

    it("refuses moving a placement onto an asset that is already full", async () => {
      await expect(
        db.$transaction((tx) =>
          tx.assetLocation.update({
            where: { id: row.cage, organizationId },
            data: { assetId: fullAssetId, locationId: loc.van },
          })
        )
      ).rejects.toThrow(/exceeds Asset.quantity/);

      expect(await placedByHand()).toBe(10);
    });

    it("refuses turning the kit row into a manual placement", async () => {
      await expect(
        db.$transaction((tx) =>
          tx.assetLocation.update({
            where: { id: row.kit, organizationId },
            data: { assetKitId: null, locationId: loc.van },
          })
        )
      ).rejects.toThrow(/exceeds Asset.quantity/);

      expect(await placedByHand()).toBe(10);
    });

    it("commits placements brought within stock", async () => {
      await db.$transaction(async (tx) => {
        await tx.assetLocation.update({
          where: { id: row.shelf, organizationId },
          data: { quantity: 4 },
        });
        await tx.assetLocation.update({
          where: { id: row.cage, organizationId },
          data: { quantity: 4 },
        });
      });

      expect(await placedByHand()).toBe(8);
    });
  }
);
