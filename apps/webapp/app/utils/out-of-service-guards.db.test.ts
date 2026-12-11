// @vitest-environment node
/**
 * The out-of-service guards' predicates, on a real database.
 *
 * Every custody start calls `assertAssetsAreInService` or
 * `assertKitsHaveNoOutOfServiceAssets`. The CI suites run them over a fake
 * client, which proves each path reaches the guard but not that the guard's
 * `where` selects the right rows. Here Postgres answers: an out-of-service
 * asset is refused, an archived one is left to the archived guard, another
 * workspace's asset is never seen, and a kit is refused naming its
 * out-of-service member while an archived member is ignored. Each guard also
 * runs inside an interactive transaction after the archive row lock, the way
 * the custody paths call it.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `OUT_OF_SERVICE_TEST_DATABASE_URL` is set. It creates its own user and
 * workspaces and deletes them at the end:
 *
 *   OUT_OF_SERVICE_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/utils/out-of-service-guards.db.test.ts
 *
 * @see {@link file://./org-validation.server.ts} `assertAssetsAreInService`
 * @see {@link file://./../modules/booking/kit-holds.server.ts} `assertKitsHaveNoOutOfServiceAssets`
 * @see {@link file://./../../test/routes-tests/out-of-service-custody-starts.test.ts} every entry point, over a fake client
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as ArchiveLock from "~/modules/asset/archive-lock.server";
import type * as KitHolds from "~/modules/booking/kit-holds.server";
import type * as OrgValidation from "./org-validation.server";

const DATABASE_URL = process.env.OUT_OF_SERVICE_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)("out-of-service guards (real database)", () => {
  let db: typeof DbModule.db;
  let orgValidation: typeof OrgValidation;
  let kitHolds: typeof KitHolds;
  let archiveLock: typeof ArchiveLock;

  const stamp = Date.now().toString(36);
  const BROKEN_SINCE = new Date("2026-11-30T09:00:00Z");
  let userId = "";
  let organizationId = "";
  let otherOrganizationId = "";

  /** Asset ids by role in the fixture. */
  const assets = {
    broken: "",
    tripod: "",
    archivedBroken: "",
    otherWorkspaceBroken: "",
  };
  /** Kit ids by role in the fixture. */
  const kits = { withBrokenMember: "", withArchivedBrokenMember: "" };

  beforeAll(async () => {
    // The test environment points Prisma at a placeholder; the client is
    // built on first import, so switch the URL before importing anything.
    process.env.DATABASE_URL = DATABASE_URL ?? "";
    process.env.DIRECT_URL = DATABASE_URL ?? "";
    delete (globalThis as { __db__?: unknown }).__db__;

    ({ db } = await import("~/database/db.server"));
    orgValidation = await import("./org-validation.server");
    kitHolds = await import("~/modules/booking/kit-holds.server");
    archiveLock = await import("~/modules/asset/archive-lock.server");

    userId = (
      await db.user.create({
        data: {
          email: `out-of-service-test-${stamp}@example.com`,
          firstName: "OutOfService",
          lastName: "Test",
        },
      })
    ).id;
    organizationId = (
      await db.organization.create({
        data: { name: `ZZ Out of service test ${stamp}`, userId },
      })
    ).id;
    otherOrganizationId = (
      await db.organization.create({
        data: { name: `ZZ Out of service test other ${stamp}`, userId },
      })
    ).id;

    const newAsset = async (
      title: string,
      data: { outOfServiceAt?: Date; archivedAt?: Date } = {},
      inOrganizationId = organizationId
    ) =>
      (
        await db.asset.create({
          data: { title, userId, organizationId: inOrganizationId, ...data },
        })
      ).id;

    assets.broken = await newAsset("ZZ Broken Camera", {
      outOfServiceAt: BROKEN_SINCE,
    });
    assets.tripod = await newAsset("ZZ Tripod");
    assets.archivedBroken = await newAsset("ZZ Archived Broken Light", {
      outOfServiceAt: BROKEN_SINCE,
      archivedAt: BROKEN_SINCE,
    });
    assets.otherWorkspaceBroken = await newAsset(
      "ZZ Other Workspace Broken",
      { outOfServiceAt: BROKEN_SINCE },
      otherOrganizationId
    );

    const newKit = async (name: string, memberIds: string[]) => {
      const kitId = (
        await db.kit.create({
          data: { name, organizationId, createdById: userId },
        })
      ).id;
      await db.assetKit.createMany({
        data: memberIds.map((assetId) => ({
          assetId,
          kitId,
          organizationId,
          quantity: 1,
        })),
      });
      return kitId;
    };
    kits.withBrokenMember = await newKit("ZZ Camera Kit", [assets.broken]);
    // An INDIVIDUAL asset belongs to one kit at a time, so this kit's in
    // service member is its own asset.
    const spareTripod = await newAsset("ZZ Spare Tripod");
    kits.withArchivedBrokenMember = await newKit("ZZ Lighting Kit", [
      assets.archivedBroken,
      spareTripod,
    ]);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    for (const id of [organizationId, otherOrganizationId]) {
      if (!id) continue;
      await db.organization.delete({ where: { id } });
      await db.$executeRawUnsafe(
        `DROP SEQUENCE IF EXISTS "org_${id}_asset_sequence"`
      );
    }
    if (userId) await db.user.delete({ where: { id: userId } });
    await db.$disconnect();
  }, 60_000);

  /** Runs `fn` and returns what it threw, or `null` when it passed. */
  async function refusalOf(fn: () => Promise<unknown>) {
    try {
      await fn();
      return null;
    } catch (error) {
      return error as {
        status: number;
        message: string;
        additionalData: Record<string, unknown>;
      };
    }
  }

  describe("assertAssetsAreInService", () => {
    const check = (assetIds: string[], inOrganizationId = organizationId) =>
      orgValidation.assertAssetsAreInService({
        assetIds,
        organizationId: inOrganizationId,
        action: "custody",
        canPutBack: true,
      });

    it("refuses an out-of-service asset with the shared sentence and reason", async () => {
      const refusal = await refusalOf(() =>
        check([assets.tripod, assets.broken])
      );

      expect(refusal?.status).toBe(400);
      expect(refusal?.message).toBe(
        '"ZZ Broken Camera" is out of service and cannot be put into custody. Remove it from the list and try again.'
      );
      expect(refusal?.additionalData).toMatchObject({
        reason: "out-of-service",
        outOfServiceAssetIds: [assets.broken],
      });
    });

    it("passes assets that are in service", async () => {
      expect(await refusalOf(() => check([assets.tripod]))).toBeNull();
    });

    it("leaves an archived asset to the archived guard, even out of service", async () => {
      expect(await refusalOf(() => check([assets.archivedBroken]))).toBeNull();
    });

    it("never sees another workspace's asset", async () => {
      expect(
        await refusalOf(() => check([assets.otherWorkspaceBroken]))
      ).toBeNull();
    });

    it("refuses under the archive row lock inside a transaction", async () => {
      const refusal = await refusalOf(() =>
        db.$transaction(async (tx) => {
          await archiveLock.lockAssetsForArchiveGuard(
            tx,
            [assets.broken],
            organizationId
          );
          await orgValidation.assertAssetsAreInService(
            {
              assetIds: [assets.broken],
              organizationId,
              action: "custody",
              canPutBack: true,
            },
            tx
          );
        })
      );

      expect(refusal?.status).toBe(400);
      expect(refusal?.additionalData.outOfServiceAssetIds).toEqual([
        assets.broken,
      ]);
    });
  });

  describe("assertKitsHaveNoOutOfServiceAssets", () => {
    const check = (kitIds: string[], inOrganizationId = organizationId) =>
      kitHolds.assertKitsHaveNoOutOfServiceAssets(db, {
        kitIds,
        organizationId: inOrganizationId,
        action: "custody",
        canPutBack: true,
      });

    it("refuses the whole kit, naming the kit and its out-of-service member", async () => {
      const refusal = await refusalOf(() => check([kits.withBrokenMember]));

      expect(refusal?.status).toBe(400);
      expect(refusal?.message).toBe(
        'Kit "ZZ Camera Kit" cannot be put into custody because "ZZ Broken Camera" is out of service. Put it back in service or remove it from the kit first.'
      );
      expect(refusal?.additionalData).toMatchObject({
        reason: "out-of-service",
        outOfServiceKitIds: [kits.withBrokenMember],
        outOfServiceAssetIds: [assets.broken],
      });
    });

    it("ignores an archived member, even one that is out of service", async () => {
      expect(
        await refusalOf(() => check([kits.withArchivedBrokenMember]))
      ).toBeNull();
    });

    it("never sees another workspace's kit", async () => {
      expect(
        await refusalOf(() =>
          check([kits.withBrokenMember], otherOrganizationId)
        )
      ).toBeNull();
    });

    it("refuses after the members' row lock inside a transaction", async () => {
      const refusal = await refusalOf(() =>
        db.$transaction(async (tx) => {
          await archiveLock.lockAssetsForArchiveGuard(
            tx,
            [assets.broken],
            organizationId
          );
          await kitHolds.assertKitsHaveNoOutOfServiceAssets(tx, {
            kitIds: [kits.withBrokenMember],
            organizationId,
            action: "custody",
            canPutBack: true,
          });
        })
      );

      expect(refusal?.status).toBe(400);
      expect(refusal?.additionalData.outOfServiceKitIds).toEqual([
        kits.withBrokenMember,
      ]);
    });
  });
});
