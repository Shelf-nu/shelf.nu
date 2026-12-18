/**
 * Tests for the wrong-code limit: reservations 1 to 5 are allowed and the 5th
 * sets a 15 minute lock, the 6th is refused without moving the lock, an active
 * lock refuses without incrementing, an expired lock restarts the count,
 * clearing removes the lock, and a parallel burst yields exactly 5 allowed.
 *
 * @see {@link file://./attempts.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearFailedCodeAttempts,
  CODE_LOCK_MINUTES,
  getCodeLock,
  MAX_FAILED_CODE_ATTEMPTS,
  reserveCodeAttempt,
} from "./attempts.server";

type Row = { userId: string; failedAttempts: number; lockedUntil: Date | null };
type Where = {
  userId: string;
  lockedUntil?: null | { lte: Date };
  OR?: Array<{ lockedUntil: null | { lte: Date } }>;
};

// why: the database is replaced by an in-memory table implementing the Prisma
// calls this module makes. Each call is applied synchronously, like a single
// atomic SQL statement, and resolved asynchronously so concurrent requests
// interleave between statements.
const table = vi.hoisted(() => ({ rows: new Map<string, Row>() }));
const dbMocks = vi.hoisted(() => {
  const lockMatches = (
    lockedUntil: Date | null,
    cond: null | { lte: Date } | undefined
  ) => {
    if (cond === undefined) return true;
    if (cond === null) return lockedUntil === null;
    return lockedUntil !== null && lockedUntil <= cond.lte;
  };
  const matches = (row: Row | undefined, where: Where): row is Row => {
    if (!row) return false;
    if (where.OR) {
      return where.OR.some((c) => lockMatches(row.lockedUntil, c.lockedUntil));
    }
    return lockMatches(row.lockedUntil, where.lockedUntil);
  };
  return {
    mfaCodeLock: {
      findUnique: vi.fn(({ where }: { where: { userId: string } }) =>
        Promise.resolve(table.rows.get(where.userId) ?? null)
      ),
      updateMany: vi.fn(
        ({ where, data }: { where: Where; data: Partial<Row> }) => {
          const row = table.rows.get(where.userId);
          if (!matches(row, where)) return Promise.resolve({ count: 0 });
          Object.assign(row, data);
          return Promise.resolve({ count: 1 });
        }
      ),
      upsert: vi.fn(
        ({
          where,
          create,
          update,
        }: {
          where: { userId: string };
          create: Row;
          update: { failedAttempts: { increment: number } };
        }) => {
          const row = table.rows.get(where.userId);
          if (row) row.failedAttempts += update.failedAttempts.increment;
          else
            table.rows.set(where.userId, {
              lockedUntil: null,
              ...create,
            });
          return Promise.resolve({
            failedAttempts: table.rows.get(where.userId)!.failedAttempts,
          });
        }
      ),
      deleteMany: vi.fn(({ where }: { where: { userId: string } }) => {
        const had = table.rows.delete(where.userId);
        return Promise.resolve({ count: had ? 1 : 0 });
      }),
    },
  };
});
vi.mock("~/database/db.server", () => ({ db: dbMocks }));

const NOW = new Date("2026-01-01T12:00:00.000Z");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

describe("limit constants", () => {
  it("allows 5 checks and locks for 15 minutes", () => {
    expect(MAX_FAILED_CODE_ATTEMPTS).toBe(5);
    expect(CODE_LOCK_MINUTES).toBe(15);
  });
});

describe("getCodeLock", () => {
  beforeEach(() => table.rows.clear());

  it("is unlocked without a row", async () => {
    expect(await getCodeLock("u1", NOW)).toEqual({
      locked: false,
      lockedUntil: null,
    });
  });

  it("is locked while lockedUntil is ahead and unlocked once it passed", async () => {
    table.rows.set("u1", {
      userId: "u1",
      failedAttempts: 5,
      lockedUntil: minutes(5),
    });
    expect(await getCodeLock("u1", NOW)).toEqual({
      locked: true,
      lockedUntil: minutes(5),
    });
    expect(await getCodeLock("u1", minutes(6))).toEqual({
      locked: false,
      lockedUntil: null,
    });
  });

  it("returns a fresh object each time", async () => {
    const a = await getCodeLock("u1", NOW);
    const b = await getCodeLock("u1", NOW);
    expect(a).not.toBe(b);
  });
});

describe("reserveCodeAttempt", () => {
  beforeEach(() => {
    table.rows.clear();
    vi.clearAllMocks();
  });

  it("allows reservations 1 to 4 without a lock", async () => {
    for (let i = 0; i < 4; i++) {
      expect(await reserveCodeAttempt("u1", NOW)).toEqual({
        allowed: true,
        lockedUntil: null,
      });
    }
  });

  it("allows the 5th and sets the lock 15 minutes ahead", async () => {
    for (let i = 0; i < 4; i++) await reserveCodeAttempt("u1", NOW);
    expect(await reserveCodeAttempt("u1", NOW)).toEqual({
      allowed: true,
      lockedUntil: minutes(15),
    });
    expect((await getCodeLock("u1", NOW)).locked).toBe(true);
  });

  it("refuses the 6th and leaves the lock end unchanged", async () => {
    for (let i = 0; i < 5; i++) await reserveCodeAttempt("u1", NOW);
    const later = minutes(3);
    expect(await reserveCodeAttempt("u1", later)).toEqual({
      allowed: false,
      lockedUntil: minutes(15),
    });
    expect(table.rows.get("u1")?.lockedUntil).toEqual(minutes(15));
  });

  it("refuses during an active lock without incrementing", async () => {
    for (let i = 0; i < 5; i++) await reserveCodeAttempt("u1", NOW);
    dbMocks.mfaCodeLock.upsert.mockClear();
    await reserveCodeAttempt("u1", minutes(1));
    expect(dbMocks.mfaCodeLock.upsert).not.toHaveBeenCalled();
    expect(table.rows.get("u1")?.failedAttempts).toBe(5);
  });

  it("restarts the count after the lock expires", async () => {
    for (let i = 0; i < 5; i++) await reserveCodeAttempt("u1", NOW);
    expect(await reserveCodeAttempt("u1", minutes(16))).toEqual({
      allowed: true,
      lockedUntil: null,
    });
    expect(table.rows.get("u1")?.failedAttempts).toBe(1);
  });

  it("increments with one atomic upsert", async () => {
    await reserveCodeAttempt("u1", NOW);
    expect(dbMocks.mfaCodeLock.upsert).toHaveBeenCalledWith({
      where: { userId: "u1" },
      create: { userId: "u1", failedAttempts: 1 },
      update: { failedAttempts: { increment: 1 } },
      select: { failedAttempts: true },
    });
  });

  it("yields exactly 5 allowed reservations in a parallel burst", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => reserveCodeAttempt("u1", NOW))
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect(table.rows.get("u1")?.lockedUntil).toEqual(minutes(15));
  });
});

describe("clearFailedCodeAttempts", () => {
  beforeEach(() => table.rows.clear());

  it("removes the lock set by an allowed 5th reservation", async () => {
    for (let i = 0; i < 5; i++) await reserveCodeAttempt("u1", NOW);
    await clearFailedCodeAttempts("u1");
    expect((await getCodeLock("u1", NOW)).locked).toBe(false);
    expect(await reserveCodeAttempt("u1", NOW)).toEqual({
      allowed: true,
      lockedUntil: null,
    });
  });
});
