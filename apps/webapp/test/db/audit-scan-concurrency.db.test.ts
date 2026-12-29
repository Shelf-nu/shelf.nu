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
 * Also covers removing a scan the caller never saw saved: only the caller's
 * own scan goes, another auditor's stays with nothing written. And the
 * missing count a removal writes: every expected asset not located, one not
 * scanned yet included, as creation and scanning count it.
 *
 * Runs only under `vitest.db.config.ts` (CI "Database tests" job).
 *
 * @see {@link file://./../../app/modules/audit/service.server.ts} recordAuditScan
 */

import { afterAll, describe, expect, it } from "vitest";

import {
  recordAuditScan,
  removeAuditScan,
} from "~/modules/audit/service.server";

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

describe("removing a scan the caller never saw saved", () => {
  /** An active audit expecting one pool, scanned once by the workspace owner. */
  async function seedScannedAudit() {
    const db = getTestDb();
    const pool = await commitTx((tx) =>
      seedOrgWithPool(tx, { total: 4, placements: [] })
    );
    seeded.push(pool);
    const session = await db.auditSession.create({
      data: {
        name: "Removal audit",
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
        expectedQuantity: 4,
      },
    });
    await recordAuditScan({
      auditSessionId: session.id,
      qrId: "qr-owner",
      assetId: pool.assetId,
      userId: pool.userId,
      organizationId: pool.organizationId,
      foundQuantity: 4,
    });
    return { pool, sessionId: session.id };
  }

  /** What the audit holds for the pool: scans, its row and removal records. */
  async function stateOf(sessionId: string, assetId: string) {
    const db = getTestDb();
    const [scans, row, removalEvents, counts] = await Promise.all([
      db.auditScan.count({ where: { auditSessionId: sessionId } }),
      db.auditAsset.findUniqueOrThrow({
        where: {
          auditSessionId_assetId: { auditSessionId: sessionId, assetId },
        },
        select: { status: true, foundQuantity: true },
      }),
      db.activityEvent.count({
        where: {
          auditSessionId: sessionId,
          action: "AUDIT_ASSET_SCAN_REMOVED",
        },
      }),
      db.auditSession.findUniqueOrThrow({
        where: { id: sessionId },
        select: { foundAssetCount: true, missingAssetCount: true },
      }),
    ]);
    return { scans, row, removalEvents, counts };
  }

  it("removes the caller's own scan", async () => {
    const { pool, sessionId } = await seedScannedAudit();

    const result = await removeAuditScan({
      auditSessionId: sessionId,
      assetId: pool.assetId,
      userId: pool.userId,
      organizationId: pool.organizationId,
      onlyOwnScan: true,
    });

    expect(result.removed).toBe(true);
    const state = await stateOf(sessionId, pool.assetId);
    expect(state.scans).toBe(0);
    expect(state.row).toEqual({ status: "MISSING", foundQuantity: null });
    expect(state.removalEvents).toBe(1);
    expect(state.counts).toEqual({ foundAssetCount: 0, missingAssetCount: 1 });
  });

  it("keeps another auditor's scan and writes nothing", async () => {
    const db = getTestDb();
    const { pool, sessionId } = await seedScannedAudit();
    const other = await db.user.create({
      data: {
        email: `db-test-other-${sessionId}@example.com`,
        firstName: "Other",
      },
      select: { id: true },
    });

    try {
      const result = await removeAuditScan({
        auditSessionId: sessionId,
        assetId: pool.assetId,
        userId: other.id,
        organizationId: pool.organizationId,
        onlyOwnScan: true,
      });

      expect(result).toEqual({
        removed: false,
        foundAssetCount: 1,
        missingAssetCount: 0,
        unexpectedAssetCount: 0,
      });
      const state = await stateOf(sessionId, pool.assetId);
      expect(state.scans).toBe(1);
      expect(state.row).toEqual({ status: "FOUND", foundQuantity: 4 });
      expect(state.removalEvents).toBe(0);
      expect(state.counts).toEqual({
        foundAssetCount: 1,
        missingAssetCount: 0,
      });
    } finally {
      await db.user.delete({ where: { id: other.id } });
    }
  });
});

describe("removing a scan keeps the missing count", () => {
  it("counts every expected asset not located, an unscanned one included", async () => {
    const db = getTestDb();
    const pool = await commitTx((tx) =>
      seedOrgWithPool(tx, { total: 4, placements: [] })
    );
    seeded.push(pool);
    const other = await db.asset.create({
      data: {
        title: "Unscanned asset",
        userId: pool.userId,
        organizationId: pool.organizationId,
      },
      select: { id: true },
    });
    // Created as `createAuditSession` does: every expected asset missing.
    const session = await db.auditSession.create({
      data: {
        name: "Missing count audit",
        status: "ACTIVE",
        startedAt: new Date(),
        expectedAssetCount: 2,
        missingAssetCount: 2,
        createdById: pool.userId,
        organizationId: pool.organizationId,
      },
      select: { id: true },
    });
    await db.auditAsset.createMany({
      data: [
        {
          auditSessionId: session.id,
          assetId: pool.assetId,
          expected: true,
          status: "PENDING",
          expectedQuantity: 4,
        },
        {
          auditSessionId: session.id,
          assetId: other.id,
          expected: true,
          status: "PENDING",
        },
      ],
    });
    const owner = {
      auditSessionId: session.id,
      assetId: pool.assetId,
      userId: pool.userId,
      organizationId: pool.organizationId,
    };
    const countsNow = () =>
      db.auditSession.findUniqueOrThrow({
        where: { id: session.id },
        select: { foundAssetCount: true, missingAssetCount: true },
      });

    await recordAuditScan({ ...owner, qrId: "qr-pool", foundQuantity: 4 });
    expect(await countsNow()).toEqual({
      foundAssetCount: 1,
      missingAssetCount: 1,
    });

    await removeAuditScan(owner);
    expect(await countsNow()).toEqual({
      foundAssetCount: 0,
      missingAssetCount: 2,
    });

    // Scanned and removed again: the count stays where creation put it.
    await recordAuditScan({ ...owner, qrId: "qr-pool", foundQuantity: 4 });
    await removeAuditScan(owner);
    expect(await countsNow()).toEqual({
      foundAssetCount: 0,
      missingAssetCount: 2,
    });
  });
});
