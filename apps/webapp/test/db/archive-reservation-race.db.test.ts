/**
 * Archiving an asset while a model reservation of its model commits, on a real
 * database.
 *
 * A model reservation measures its model's pool under the model row lock, and
 * an archive takes a unit out of that pool. The archive measures the
 * reservations it would leave short under the same lock, so the two cannot
 * both commit over a pool too small for them with no shortfall named: one
 * waits for the other and then reads what it committed.
 *
 * The test plays the reservation itself: it takes the model lock and writes a
 * booking that reserves every unit, then starts an archive of one unit while
 * it still holds the lock. The archive must wait on the model lock, and once
 * the reservation commits it must see it and refuse with the shortfall
 * warning. Without the lock the archive reads the pool while the reservation
 * is uncommitted and archives the unit, leaving the booking promised more than
 * exists.
 *
 * Runs only under `vitest.db.config.ts` (CI "Database tests" job). It creates
 * its own user and workspace and deletes them at the end.
 *
 * @see {@link file://./../../app/modules/asset/service.server.ts} `archiveAsset`
 */

import { BookingStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "~/database/db.server";
import { archiveAsset } from "~/modules/asset/service.server";

import { commitTx, pause, statusOf } from "./booking-sources-helpers";

const DAY = 24 * 60 * 60 * 1000;

/**
 * Waits until `count` connections of this database are blocked on a lock
 * while running a statement on the `AssetModel` table.
 *
 * @param count - How many waiters to wait for
 * @throws {Error} When fewer than `count` are waiting after five seconds
 */
async function waitForModelLockWaiters(count: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    // Scoped to this database, so a session waiting in another database on
    // the same server cannot stand in for the archive.
    const [row] = await db.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND query ILIKE '%"AssetModel"%'
    `;
    if (Number(row?.waiting ?? 0) >= count) return;
    await pause(25);
  }
  throw new Error(`waitForModelLockWaiters: fewer than ${count} waiters`);
}

describe("archive and a model reservation committing at once (real database)", () => {
  const stamp = Date.now().toString(36);
  let userId = "";
  let organizationId = "";
  let teamMemberId = "";

  beforeAll(async () => {
    userId = (
      await db.user.create({
        data: {
          email: `archive-race-test-${stamp}@example.com`,
          firstName: "ArchiveRace",
          lastName: "Test",
        },
      })
    ).id;
    organizationId = (
      await db.organization.create({
        data: { name: `ZZ Archive race test ${stamp}`, userId },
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
  }, 60_000);

  it("waits for the reservation and warns about the shortfall it leaves", async () => {
    expect.assertions(4);

    const assetModelId = (
      await db.assetModel.create({
        data: { name: "ZZ Camera body", userId, organizationId },
      })
    ).id;
    const [unit] = await Promise.all(
      [1, 2].map((n) =>
        db.asset.create({
          data: {
            title: `ZZ Camera body #${n}`,
            userId,
            organizationId,
            assetModelId,
          },
        })
      )
    );
    const from = new Date(Date.now() + DAY);
    const to = new Date(from.getTime() + DAY);

    let archived!: Promise<unknown>;
    await commitTx(async (tx) => {
      // The reservation: the model lock it measures the pool under, then a
      // booking that reserves both units.
      await tx.$queryRaw`
        SELECT id FROM "AssetModel" WHERE id = ${assetModelId} FOR UPDATE
      `;
      await tx.booking.create({
        data: {
          name: "ZZ Shoot",
          status: BookingStatus.RESERVED,
          creatorId: userId,
          organizationId,
          custodianTeamMemberId: teamMemberId,
          from,
          to,
          modelRequests: { create: { assetModelId, quantity: 2 } },
        },
      });

      archived = archiveAsset({
        id: unit.id,
        organizationId,
        actorUserId: userId,
      }).catch((reason: unknown) => reason);
      // The archive measures the pool only once the reservation is in.
      await waitForModelLockWaiters(1);
    });

    const outcome = await archived;
    expect(statusOf(outcome)).toBe(409);
    expect((outcome as Error).message).toContain(
      "Archiving would leave model reservations short"
    );
    expect((outcome as Error).message).toContain("ZZ Shoot");

    // Refused inside the transaction, so the unit is still in the pool.
    const after = await db.asset.findUniqueOrThrow({
      where: { id: unit.id },
      select: { archivedAt: true },
    });
    expect(after.archivedAt).toBeNull();
  }, 60_000);
});
