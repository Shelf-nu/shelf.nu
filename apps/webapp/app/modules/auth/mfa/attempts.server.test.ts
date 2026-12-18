/**
 * Tests for the wrong-code limit: attempts one to four do not lock, the fifth
 * locks code entry for 15 minutes, an expired lock reads as unlocked and the
 * count starts again, clearing resets, and the increment is one atomic upsert.
 *
 * @see {@link file://./attempts.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearFailedCodeAttempts,
  CODE_LOCK_MINUTES,
  getCodeLock,
  MAX_FAILED_CODE_ATTEMPTS,
  recordFailedCodeAttempt,
} from "./attempts.server";

// why: the module is a thin layer over Prisma; the spies stand in for the
// database and let the tests choose the row each query returns.
const dbMocks = vi.hoisted(() => ({
  mfaCodeLock: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
}));
vi.mock("~/database/db.server", () => ({ db: dbMocks }));

const NOW = new Date("2026-01-01T12:00:00.000Z");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

describe("wrong-code limit constants", () => {
  it("locks after 5 wrong entries for 15 minutes", () => {
    expect(MAX_FAILED_CODE_ATTEMPTS).toBe(5);
    expect(CODE_LOCK_MINUTES).toBe(15);
  });
});

describe("getCodeLock", () => {
  beforeEach(() => vi.resetAllMocks());

  it("is unlocked when the user has no row", async () => {
    dbMocks.mfaCodeLock.findUnique.mockResolvedValue(null);
    expect(await getCodeLock("u1", NOW)).toEqual({
      locked: false,
      lockedUntil: null,
    });
  });

  it("is locked while lockedUntil is in the future", async () => {
    dbMocks.mfaCodeLock.findUnique.mockResolvedValue({
      lockedUntil: minutes(5),
    });
    expect(await getCodeLock("u1", NOW)).toEqual({
      locked: true,
      lockedUntil: minutes(5),
    });
  });

  it("reads an expired lock as unlocked", async () => {
    dbMocks.mfaCodeLock.findUnique.mockResolvedValue({
      lockedUntil: minutes(-1),
    });
    expect(await getCodeLock("u1", NOW)).toEqual({
      locked: false,
      lockedUntil: null,
    });
  });
});

describe("recordFailedCodeAttempt", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbMocks.mfaCodeLock.updateMany.mockResolvedValue({ count: 0 });
  });

  it.each([1, 2, 3, 4])("does not lock on attempt %i", async (count) => {
    dbMocks.mfaCodeLock.upsert.mockResolvedValue({ failedAttempts: count });
    expect(await recordFailedCodeAttempt("u1", NOW)).toEqual({
      locked: false,
      lockedUntil: null,
    });
    expect(dbMocks.mfaCodeLock.updateMany).toHaveBeenCalledTimes(1);
  });

  it("locks for 15 minutes on the fifth attempt", async () => {
    dbMocks.mfaCodeLock.upsert.mockResolvedValue({ failedAttempts: 5 });
    // First updateMany is the expired-lock reset, the second sets the lock.
    dbMocks.mfaCodeLock.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    expect(await recordFailedCodeAttempt("u1", NOW)).toEqual({
      locked: true,
      lockedUntil: minutes(15),
    });
    expect(dbMocks.mfaCodeLock.updateMany).toHaveBeenLastCalledWith({
      where: {
        userId: "u1",
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: NOW } }],
      },
      data: { lockedUntil: minutes(15) },
    });
  });

  it("increments with one atomic upsert", async () => {
    dbMocks.mfaCodeLock.upsert.mockResolvedValue({ failedAttempts: 1 });
    await recordFailedCodeAttempt("u1", NOW);
    expect(dbMocks.mfaCodeLock.upsert).toHaveBeenCalledTimes(1);
    expect(dbMocks.mfaCodeLock.upsert).toHaveBeenCalledWith({
      where: { userId: "u1" },
      create: { userId: "u1", failedAttempts: 1 },
      update: { failedAttempts: { increment: 1 } },
      select: { failedAttempts: true },
    });
  });

  it("restarts the count only for a lock that has expired", async () => {
    dbMocks.mfaCodeLock.upsert.mockResolvedValue({ failedAttempts: 1 });
    await recordFailedCodeAttempt("u1", NOW);
    expect(dbMocks.mfaCodeLock.updateMany).toHaveBeenNthCalledWith(1, {
      where: { userId: "u1", lockedUntil: { lte: NOW } },
      data: { failedAttempts: 0, lockedUntil: null },
    });
    // The reset runs before the increment, so the new failure counts as 1.
    expect(
      dbMocks.mfaCodeLock.updateMany.mock.invocationCallOrder[0]
    ).toBeLessThan(dbMocks.mfaCodeLock.upsert.mock.invocationCallOrder[0]);
  });

  it("keeps an active lock when more wrong entries race in", async () => {
    dbMocks.mfaCodeLock.upsert.mockResolvedValue({ failedAttempts: 7 });
    dbMocks.mfaCodeLock.findUnique.mockResolvedValue({
      lockedUntil: minutes(10),
    });
    const result = await recordFailedCodeAttempt("u1", NOW);
    expect(result.locked).toBe(true);
    expect(result.lockedUntil).toEqual(minutes(10));
  });
});

describe("clearFailedCodeAttempts", () => {
  beforeEach(() => vi.resetAllMocks());

  it("removes the user's row", async () => {
    dbMocks.mfaCodeLock.deleteMany.mockResolvedValue({ count: 1 });
    await clearFailedCodeAttempts("u1");
    expect(dbMocks.mfaCodeLock.deleteMany).toHaveBeenCalledWith({
      where: { userId: "u1" },
    });
  });
});
