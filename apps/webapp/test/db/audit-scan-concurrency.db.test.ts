/**
 * Audit scans: two first scans of one pool against a real database
 *
 * `recordAuditScan` checks for an earlier scan of the asset before it takes
 * the audit's session lock. Two scans of the same asset that both pass that
 * check queue on the lock, so the one that gets the lock second reads the
 * scan again under it and writes nothing. The test holds the session lock
 * itself (as an add-assets chunk or a completion would) while both scans
 * start, so both pass the early check and wait on the lock, then releases it.
 *
 * Runs only under `vitest.db.config.ts` (CI "Database tests" job).
 *
 * @see {@link file://./../../app/modules/audit/service.server.ts} recordAuditScan
 */

import { afterAll, describe, expect, it } from "vitest";

import { recordAuditScan } from "~/modules/audit/service.server";

import { cleanupPools, commitTx, pause } from "./booking-sources-helpers";
import { disconnectTestDb, getTestDb } from "./client";
import type { SeededOrgWithPool } from "./fixtures";
import { seedOrgWithPool } from "./fixtures";

const seeded: SeededOrgWithPool[] = [];

afterAll(async () => {
  await cleanupPools(seeded);
  await disconnectTestDb();
});

/**
 * Waits until `count` connections are blocked on a lock of the audit's
 * session row, so both scans have passed their early check.
 */
async function waitForLockWaiters(count: number): Promise<void> {
  const db = getTestDb();
  for (let attempt = 0; attempt < 200; attempt++) {
    const [row] = await db.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query ILIKE '%"AuditSession"%'
    `;
    if (Number(row?.waiting ?? 0) >= count) return;
    await pause(25);
  }
  throw new Error(`waitForLockWaiters: fewer than ${count} waiters`);
}

describe("two first scans of one pool", () => {
  it("record one scan, one note, one event and the first count", async () => {
    const db = getTestDb();
    const pool = await commitTx((tx) =>
      seedOrgWithPool(tx, { total: 10, placements: [] })
    );
    seeded.push(pool);

    // An audit already started, so a scan writes no start note.
    const session = await db.auditSession.create({
      data: {
        name: "Race audit",
        status: "ACTIVE",
        startedAt: new Date(),
        expectedAssetCount: 1,
        missingAssetCount: 1,
        createdById: pool.userId,
        organizationId: pool.organizationId,
      },
      select: { id: true },
    });
    await db.auditAsset.create({
      data: {
        auditSessionId: session.id,
        assetId: pool.assetId,
        expected: true,
        status: "PENDING",
        expectedQuantity: 10,
      },
    });

    const scan = (foundQuantity: number) =>
      recordAuditScan({
        auditSessionId: session.id,
        qrId: `qr-${foundQuantity}`,
        assetId: pool.assetId,
        userId: pool.userId,
        organizationId: pool.organizationId,
        foundQuantity,
      });

    let settled!: Promise<
      PromiseSettledResult<Awaited<ReturnType<typeof scan>>>[]
    >;
    await commitTx(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "AuditSession" WHERE id = ${session.id}
        FOR NO KEY UPDATE
      `;
      settled = Promise.allSettled([scan(3), scan(4)]);
      await waitForLockWaiters(2);
    });
    const results = await settled;

    const answers = results.map((result) => {
      if (result.status === "rejected") throw result.reason;
      if (result.value.status !== "recorded") {
        throw new Error(`unexpected answer: ${result.value.status}`);
      }
      return result.value;
    });

    const scans = await db.auditScan.findMany({
      where: { auditSessionId: session.id },
      select: { id: true },
    });
    const notes = await db.auditNote.count({
      where: { auditSessionId: session.id },
    });
    const events = await db.activityEvent.count({
      where: { auditSessionId: session.id, action: "AUDIT_ASSET_SCANNED" },
    });
    const row = await db.auditAsset.findUniqueOrThrow({
      where: {
        auditSessionId_assetId: {
          auditSessionId: session.id,
          assetId: pool.assetId,
        },
      },
      select: { status: true, foundQuantity: true },
    });
    const counts = await db.auditSession.findUniqueOrThrow({
      where: { id: session.id },
      select: { foundAssetCount: true, missingAssetCount: true },
    });

    expect(scans).toHaveLength(1);
    expect(notes).toBe(1);
    expect(events).toBe(1);
    expect(row.status).toBe("FOUND");
    // The first count saved stays: the second scan is not a recount.
    expect([3, 4]).toContain(row.foundQuantity);
    expect(counts).toEqual({ foundAssetCount: 1, missingAssetCount: 0 });
    // Both scanners are told the same scan and what the audit kept, with
    // the session's counts as they stand after the lock.
    for (const answer of answers) {
      expect(answer.scanId).toBe(scans[0]?.id);
      expect(answer.foundQuantity).toBe(row.foundQuantity);
      expect(answer.expectedQuantity).toBe(10);
      expect(answer.foundAssetCount).toBe(1);
    }
  });
});
