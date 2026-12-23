/**
 * Tests for the wrong-code limit. The reservation is a single raw SQL
 * statement that cannot run against a mock, so the in-memory table behind
 * `$queryRaw` models the statement's rules (applied atomically per call) and
 * these tests pin the TypeScript around it: the parameters it binds, how it
 * reads the result, and that it fails closed. The SQL itself is exercised
 * only against a real database.
 *
 * @see {@link file://./attempts.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShelfError } from "~/utils/error";
import {
  clearFailedCodeAttempts,
  CODE_LOCK_MINUTES,
  getCodeLock,
  MAX_FAILED_CODE_ATTEMPTS,
  releaseCodeAttempt,
  reserveCodeAttempt,
} from "./attempts.server";

type Row = {
  userId: string;
  failedAttempts: number;
  lockedUntil: Date | null;
  updatedAt: Date;
};

// why: the database is replaced by an in-memory table. `$queryRaw` applies the
// reservation statement's rules in one synchronous step (atomic, like one SQL
// statement) and resolves asynchronously so concurrent callers interleave
// between statements. `clock` stands in for the database clock.
const fake = vi.hoisted(() => ({
  rows: new Map<string, Row>(),
  clock: new Date("2026-01-01T12:00:00.000Z"),
}));
const dbMocks = vi.hoisted(() => ({
  $queryRaw: vi.fn(
    (_strings: TemplateStringsArray, ...values: [string, ...number[]]) => {
      // The statement binds the user first, the limit (several times), and
      // the lock minutes last.
      const userId = values[0];
      const max = values[1];
      const mins = Number(values[values.length - 1]);
      const row = fake.rows.get(userId);
      if (!row) {
        fake.rows.set(userId, {
          userId,
          failedAttempts: 1,
          lockedUntil: null,
          updatedAt: fake.clock,
        });
        return Promise.resolve([
          { failedAttempts: 1, lockedUntil: null, updatedAt: fake.clock },
        ]);
      }
      if (row.lockedUntil && row.lockedUntil > fake.clock) {
        return Promise.resolve([]);
      }
      const previous =
        row.lockedUntil !== null || row.failedAttempts >= max
          ? 0
          : row.failedAttempts;
      row.failedAttempts = previous + 1;
      row.lockedUntil =
        row.failedAttempts >= max
          ? new Date(fake.clock.getTime() + mins * 60_000)
          : null;
      row.updatedAt = fake.clock;
      return Promise.resolve([
        {
          failedAttempts: row.failedAttempts,
          lockedUntil: row.lockedUntil,
          updatedAt: row.updatedAt,
        },
      ]);
    }
  ),
  mfaCodeLock: {
    findUnique: vi.fn(({ where }: { where: { userId: string } }) =>
      Promise.resolve(fake.rows.get(where.userId) ?? null)
    ),
    deleteMany: vi.fn(({ where }: { where: { userId: string } }) =>
      Promise.resolve({ count: fake.rows.delete(where.userId) ? 1 : 0 })
    ),
    // Only the one shape `releaseCodeAttempt` sends: take one off the row
    // when it still holds the count and time of the reservation, and drop
    // the lock.
    updateMany: vi.fn(
      ({
        where,
      }: {
        where: { userId: string; failedAttempts: number; updatedAt: Date };
      }) => {
        const row = fake.rows.get(where.userId);
        if (
          !row ||
          row.failedAttempts !== where.failedAttempts ||
          row.updatedAt.getTime() !== where.updatedAt.getTime()
        ) {
          return Promise.resolve({ count: 0 });
        }
        row.failedAttempts -= 1;
        row.lockedUntil = null;
        return Promise.resolve({ count: 1 });
      }
    ),
  },
}));
vi.mock("~/database/db.server", () => ({ db: dbMocks }));

const START = new Date("2026-01-01T12:00:00.000Z");
const minutes = (n: number) => new Date(START.getTime() + n * 60_000);

beforeEach(() => {
  fake.rows.clear();
  fake.clock = START;
  vi.clearAllMocks();
});

describe("limit constants", () => {
  it("allows 5 checks and locks for 15 minutes", () => {
    expect(MAX_FAILED_CODE_ATTEMPTS).toBe(5);
    expect(CODE_LOCK_MINUTES).toBe(15);
  });
});

describe("getCodeLock", () => {
  it("is unlocked without a row", async () => {
    expect(await getCodeLock("u1", START)).toEqual({
      locked: false,
      lockedUntil: null,
    });
  });

  it("is locked while lockedUntil is ahead and unlocked once it passed", async () => {
    fake.rows.set("u1", {
      userId: "u1",
      failedAttempts: 5,
      lockedUntil: minutes(5),
      updatedAt: START,
    });
    expect(await getCodeLock("u1", START)).toEqual({
      locked: true,
      lockedUntil: minutes(5),
    });
    expect(await getCodeLock("u1", minutes(6))).toEqual({
      locked: false,
      lockedUntil: null,
    });
  });

  it("returns a fresh object each time", async () => {
    expect(await getCodeLock("u1", START)).not.toBe(
      await getCodeLock("u1", START)
    );
  });
});

/** Reserves a check that must come back allowed, and returns its token. */
async function reserveAllowed(userId: string) {
  const reservation = await reserveCodeAttempt(userId);
  if (!reservation.allowed) throw new Error("reservation was refused");
  return reservation;
}

describe("releaseCodeAttempt", () => {
  it("gives one check back, so an outage does not use up the limit", async () => {
    for (let i = 0; i < MAX_FAILED_CODE_ATTEMPTS - 1; i++) {
      await reserveCodeAttempt("u1");
    }
    // The 5th check never got an answer.
    const fifth = await reserveAllowed("u1");
    expect(
      await releaseCodeAttempt("u1", fifth.reserved, fake.clock)
    ).toBeNull();

    expect((await getCodeLock("u1", fake.clock)).locked).toBe(false);
    // One check is left, and it is again the one that sets the lock.
    const next = await reserveAllowed("u1");
    expect(next.lockedUntil).not.toBeNull();
    expect((await reserveCodeAttempt("u1")).allowed).toBe(false);
  });

  it("leaves a lock alone that was built up after the reservation", async () => {
    // A check hangs without an answer.
    const hanging = await reserveAllowed("u1");
    // Meanwhile a correct code resets the counter, and five wrong codes
    // lock code entry.
    await clearFailedCodeAttempts("u1");
    fake.clock = minutes(1);
    for (let i = 0; i < MAX_FAILED_CODE_ATTEMPTS; i++) {
      await reserveCodeAttempt("u1");
    }
    expect((await getCodeLock("u1", fake.clock)).locked).toBe(true);

    // The late refund belongs to a counter that no longer exists.
    const lockAfter = await releaseCodeAttempt(
      "u1",
      hanging.reserved,
      fake.clock
    );

    // The caller is told about the lock that is still in force.
    expect(lockAfter).toEqual(
      (await getCodeLock("u1", fake.clock)).lockedUntil
    );
    expect(lockAfter).not.toBeNull();
    expect((await getCodeLock("u1", fake.clock)).locked).toBe(true);
    expect((await reserveCodeAttempt("u1")).allowed).toBe(false);
  });

  it("gives nothing back once another check was reserved after it", async () => {
    const first = await reserveAllowed("u1");
    fake.clock = minutes(1);
    await reserveCodeAttempt("u1");

    await releaseCodeAttempt("u1", first.reserved);

    expect(fake.rows.get("u1")?.failedAttempts).toBe(2);
  });

  it("matches the reservation by user, count and time", async () => {
    const at = minutes(3);
    await releaseCodeAttempt("u1", { attempt: 2, at });

    expect(dbMocks.mfaCodeLock.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", failedAttempts: 2, updatedAt: at },
      data: { failedAttempts: { decrement: 1 }, lockedUntil: null },
    });
  });
});

describe("reserveCodeAttempt", () => {
  it("binds the user and the limits as parameters", async () => {
    await reserveCodeAttempt("u1");
    expect(dbMocks.$queryRaw).toHaveBeenCalledTimes(1);
    const [, ...values] = dbMocks.$queryRaw.mock.calls[0];
    expect(values).toContain("u1");
    expect(values).toContain(MAX_FAILED_CODE_ATTEMPTS);
    expect(values).toContain(CODE_LOCK_MINUTES);
  });

  it("writes to the lock table by its real table and column names", async () => {
    await reserveCodeAttempt("u1");
    // why: raw SQL is a string to the compiler, so a wrong table or column
    // name only fails against a database. This pins the names, not the rules.
    const [strings] = dbMocks.$queryRaw.mock.calls[0];
    const sql = Array.from(strings).join("?");
    for (const fragment of [
      'INSERT INTO "MfaCodeLock"',
      '"userId"',
      '"failedAttempts"',
      '"lockedUntil"',
      '"updatedAt"',
      'ON CONFLICT ("userId") DO UPDATE',
      'RETURNING "failedAttempts", "lockedUntil", "updatedAt"',
    ]) {
      expect(sql).toContain(fragment);
    }
  });

  it("allows reservations 1 to 4 without a lock", async () => {
    for (let i = 0; i < 4; i++) {
      expect(await reserveCodeAttempt("u1")).toMatchObject({
        allowed: true,
        lockedUntil: null,
      });
    }
  });

  it("allows the 5th and sets the lock 15 minutes ahead", async () => {
    for (let i = 0; i < 4; i++) await reserveCodeAttempt("u1");
    expect(await reserveCodeAttempt("u1")).toMatchObject({
      allowed: true,
      lockedUntil: minutes(15),
    });
  });

  it("refuses the 6th with the lock end and changes nothing", async () => {
    for (let i = 0; i < 5; i++) await reserveCodeAttempt("u1");
    fake.clock = minutes(3);
    expect(await reserveCodeAttempt("u1")).toEqual({
      allowed: false,
      lockedUntil: minutes(15),
    });
    expect(fake.rows.get("u1")).toMatchObject({
      failedAttempts: 5,
      lockedUntil: minutes(15),
    });
  });

  it("restarts the count after the lock expires", async () => {
    for (let i = 0; i < 5; i++) await reserveCodeAttempt("u1");
    fake.clock = minutes(16);
    expect(await reserveCodeAttempt("u1")).toMatchObject({
      allowed: true,
      lockedUntil: null,
    });
    expect(fake.rows.get("u1")?.failedAttempts).toBe(1);
  });

  it("repairs a row at the limit without a lock", async () => {
    fake.rows.set("u1", {
      userId: "u1",
      failedAttempts: 5,
      lockedUntil: null,
      updatedAt: START,
    });
    expect(await reserveCodeAttempt("u1")).toMatchObject({
      allowed: true,
      lockedUntil: null,
    });
    expect(fake.rows.get("u1")?.failedAttempts).toBe(1);
  });

  it("decides again when a refused lock vanishes before it is read", async () => {
    fake.rows.set("u1", {
      userId: "u1",
      failedAttempts: 5,
      lockedUntil: minutes(15),
      updatedAt: START,
    });
    dbMocks.mfaCodeLock.findUnique.mockImplementationOnce(() => {
      fake.rows.delete("u1");
      return Promise.resolve(null);
    });
    expect(await reserveCodeAttempt("u1")).toMatchObject({
      allowed: true,
      lockedUntil: null,
    });
  });

  it("yields exactly 5 allowed reservations in a parallel burst", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => reserveCodeAttempt("u1"))
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    for (const r of results.filter((r) => !r.allowed)) {
      expect(r.lockedUntil).toEqual(minutes(15));
    }
  });

  it("fails closed when the database errors", async () => {
    dbMocks.$queryRaw.mockRejectedValueOnce(new Error("connection lost"));
    await expect(reserveCodeAttempt("u1")).rejects.toBeInstanceOf(ShelfError);
  });
});

describe("clearFailedCodeAttempts", () => {
  it("removes the lock so the next reservation is allowed and unlocked", async () => {
    for (let i = 0; i < 5; i++) await reserveCodeAttempt("u1");
    await clearFailedCodeAttempts("u1");
    expect((await getCodeLock("u1", START)).locked).toBe(false);
    expect(await reserveCodeAttempt("u1")).toMatchObject({
      allowed: true,
      lockedUntil: null,
    });
    expect(fake.rows.get("u1")?.failedAttempts).toBe(1);
  });
});
