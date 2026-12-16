// @vitest-environment node
/**
 * Two custody assignments racing for one asset, on a real database.
 *
 * `bulkCheckOutAssets` (the scanner, the assets index and both mobile custody
 * routes) reads each asset's status before its transaction, then takes the
 * asset row lock inside it. Two requests for the same available asset both
 * pass the read, then queue on the lock. Only Postgres can show what the
 * second one does once the first has committed, so this test makes the two
 * queue deterministically: a third transaction holds the row lock until both
 * requests are waiting on it, then lets them go.
 *
 * Needs a database with every migration applied, so it is skipped unless
 * `CUSTODY_RACE_TEST_DATABASE_URL` is set. It creates its own user and
 * workspace and deletes them at the end:
 *
 *   CUSTODY_RACE_TEST_DATABASE_URL="$DATABASE_URL" \
 *     pnpm webapp:test -- --run app/modules/asset/custody-assign-race.db.test.ts
 *
 * @see {@link file://./service.server.ts} `bulkCheckOutAssets`
 * @see {@link file://./archive-lock.server.ts} the asset row lock it takes
 */

import type { AssetIndexSettings } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// Types only: the modules are imported inside `beforeAll`, once the database
// URL points at the real database.
import type * as DbModule from "~/database/db.server";
import type * as AssetService from "./service.server";

const DATABASE_URL = process.env.CUSTODY_RACE_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)(
  "custody assignment race (real database)",
  () => {
    let db: typeof DbModule.db;
    let bulkCheckOutAssets: typeof AssetService.bulkCheckOutAssets;

    const stamp = Date.now().toString(36);
    let userId = "";
    let organizationId = "";
    /** Team member ids of the two people the racing requests assign to. */
    const custodians = { first: "", second: "" };
    let settings: AssetIndexSettings;

    beforeAll(async () => {
      // The test environment points Prisma at a placeholder; the client is
      // built on first import, so switch the URL before importing anything.
      process.env.DATABASE_URL = DATABASE_URL ?? "";
      process.env.DIRECT_URL = DATABASE_URL ?? "";
      delete (globalThis as { __db__?: unknown }).__db__;

      ({ db } = await import("~/database/db.server"));
      ({ bulkCheckOutAssets } = await import("./service.server"));

      userId = (
        await db.user.create({
          data: {
            email: `custody-race-test-${stamp}@example.com`,
            firstName: "CustodyRace",
            lastName: "Test",
          },
        })
      ).id;
      organizationId = (
        await db.organization.create({
          data: { name: `ZZ Custody race test ${stamp}`, userId },
        })
      ).id;
      custodians.first = (
        await db.teamMember.create({
          data: { name: "ZZ First Borrower", organizationId },
        })
      ).id;
      custodians.second = (
        await db.teamMember.create({
          data: { name: "ZZ Second Borrower", organizationId },
        })
      ).id;
      settings = await db.assetIndexSettings.create({
        data: { userId, organizationId, columns: [] },
      });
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

    /** Creates an available individual asset in the test workspace. */
    async function newAsset(title: string) {
      return (
        await db.asset.create({ data: { title, userId, organizationId } })
      ).id;
    }

    /** Assigns `assetIds` to `custodianId` the way the scanner does. */
    function assign(assetIds: string[], custodianId: string) {
      return bulkCheckOutAssets({
        userId,
        custodyAssign: "anyone",
        assetIds,
        custodianId,
        custodianName: "unused: the custodian is a team member",
        organizationId,
        settings,
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        allowedTeamMemberIds: "all",
        custodySearchScope: "all",
      });
    }

    /**
     * Runs `requests` while another transaction holds the row lock on
     * `assetId`, and releases the lock only once `requests.length` backends
     * wait on it: those the holder blocks, and those queued behind them (a
     * second waiter for a row queues behind the first, not the holder). Every request has then finished its pre-checks
     * and is queued at the same point, so the order they run in afterwards is
     * the only thing left to chance, and the outcome must not depend on it.
     */
    async function raceOnRowLock<T>(
      assetId: string,
      requests: Array<() => Promise<T>>
    ) {
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const lockHeld = new Promise<void>((resolve) => {
        locked = resolve;
      });

      let holderPid = 0;
      const holder = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${assetId} FOR UPDATE`;
          [{ pid: holderPid }] = await tx.$queryRaw<[{ pid: number }]>`
            SELECT pg_backend_pid() AS pid`;
          locked();
          await released;
        },
        { timeout: 30_000 }
      );
      await lockHeld;

      const settled = Promise.allSettled(requests.map((request) => request()));

      const deadline = Date.now() + 20_000;
      for (;;) {
        const [{ waiting }] = await db.$queryRaw<[{ waiting: number }]>`
        WITH behind_holder AS (
          SELECT pid FROM pg_stat_activity
          WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
        )
        SELECT (
          (SELECT count(*) FROM behind_holder) +
          (SELECT count(*) FROM pg_stat_activity
            WHERE pid NOT IN (SELECT pid FROM behind_holder)
              AND pg_blocking_pids(pid) && ARRAY(SELECT pid FROM behind_holder))
        )::int AS waiting`;
        if (waiting >= requests.length) break;
        if (Date.now() > deadline) {
          release();
          await holder;
          throw new Error(`only ${waiting} request(s) reached the row lock`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      release();
      await holder;
      return settled;
    }

    /** What the database holds for `assetId` once the race has settled. */
    async function custodyStateOf(assetId: string) {
      const [asset, custodies, grants] = await Promise.all([
        db.asset.findFirstOrThrow({
          where: { id: assetId, organizationId, archivedAt: null },
          select: { status: true },
        }),
        db.custody.findMany({
          where: { assetId },
          select: { teamMemberId: true },
        }),
        db.activityEvent.findMany({
          where: { organizationId, assetId, action: "CUSTODY_ASSIGNED" },
          select: { teamMemberId: true },
        }),
      ]);
      return {
        status: asset.status,
        holders: custodies.map((c) => c.teamMemberId),
        grantedTo: grants.map((g) => g.teamMemberId),
      };
    }

    it("lets exactly one of two simultaneous assignments of one asset succeed", async () => {
      const pumpId = await newAsset("ZZ Standby Pump");

      const [first, second] = await raceOnRowLock(pumpId, [
        () => assign([pumpId], custodians.first),
        () => assign([pumpId], custodians.second),
      ]);

      const outcomes = [first, second].map((r) => r.status);
      expect(outcomes.sort()).toEqual(["fulfilled", "rejected"]);

      const winner =
        first.status === "fulfilled" ? custodians.first : custodians.second;
      const loser = [first, second].find((r) => r.status === "rejected") as
        | PromiseRejectedResult
        | undefined;
      const winnerName =
        winner === custodians.first
          ? "ZZ First Borrower"
          : "ZZ Second Borrower";
      expect(loser?.reason).toMatchObject({
        status: 409,
        message: `"ZZ Standby Pump" was assigned to ${winnerName} while this action was in progress. No custody was assigned. Remove it from the list and try again.`,
      });

      expect(await custodyStateOf(pumpId)).toEqual({
        status: "IN_CUSTODY",
        holders: [winner],
        grantedTo: [winner],
      });
    }, 60_000);

    it("refuses the losing batch whole and leaves its other assets available", async () => {
      const pumpId = await newAsset("ZZ Second Standby Pump");
      const manifoldId = await newAsset("ZZ Spare Manifold");

      const [single, batch] = await raceOnRowLock(pumpId, [
        () => assign([pumpId], custodians.first),
        // Rows are locked in id order, so the batch may already hold the
        // manifold's lock while it waits for the pump's. Either request may
        // win; the assertions below cover both outcomes.
        () => assign([pumpId, manifoldId], custodians.second),
      ]);

      const winnerIsSingle = single.status === "fulfilled";
      expect([single.status, batch.status].sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);

      expect(await custodyStateOf(pumpId)).toEqual({
        status: "IN_CUSTODY",
        holders: [winnerIsSingle ? custodians.first : custodians.second],
        grantedTo: [winnerIsSingle ? custodians.first : custodians.second],
      });
      expect(await custodyStateOf(manifoldId)).toEqual(
        winnerIsSingle
          ? { status: "AVAILABLE", holders: [], grantedTo: [] }
          : {
              status: "IN_CUSTODY",
              holders: [custodians.second],
              grantedTo: [custodians.second],
            }
      );
    }, 60_000);

    it("refuses an assignment sent after another one has committed", async () => {
      const pumpId = await newAsset("ZZ Third Standby Pump");

      await assign([pumpId], custodians.first);
      await expect(assign([pumpId], custodians.second)).rejects.toMatchObject({
        status: 400,
      });

      expect(await custodyStateOf(pumpId)).toEqual({
        status: "IN_CUSTODY",
        holders: [custodians.first],
        grantedTo: [custodians.first],
      });
    }, 60_000);
  }
);
