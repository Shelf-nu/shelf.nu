/**
 * Tests for backup codes: a set is 10 distinct codes in the shown format, only
 * keyed hashes reach the database, entry is forgiving about case, spaces and
 * hyphens, a code works once and only for its owner, a new set replaces the
 * old one, and malformed input never reaches the database.
 *
 * @see {@link file://./backup-codes.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShelfError } from "~/utils/error";
import {
  BACKUP_CODE_COUNT,
  clearBackupCodes,
  consumeBackupCode,
  countBackupCodes,
  generateBackupCodes,
  restoreBackupCodes,
  withdrawBackupCodes,
} from "./backup-codes.server";

type Row = { userId: string; codeHash: string };

// why: the database is replaced by a small in-memory table that implements
// only the Prisma calls this module makes, so single-use and per-user
// behaviour is exercised without a real database.
const store = vi.hoisted(() => ({ rows: [] as Row[] }));
const dbMocks = vi.hoisted(() => {
  const matches = (r: Row, w: Partial<Row>) =>
    Object.entries(w).every(([k, v]) => r[k as keyof Row] === v);
  const backupCode = {
    deleteMany: vi.fn(({ where }: { where: Partial<Row> }) => {
      const before = store.rows.length;
      store.rows = store.rows.filter((r) => !matches(r, where));
      return Promise.resolve({ count: before - store.rows.length });
    }),
    createMany: vi.fn(({ data }: { data: Row[] }) => {
      store.rows.push(...data);
      return Promise.resolve({ count: data.length });
    }),
    count: vi.fn(({ where }: { where: Partial<Row> }) =>
      Promise.resolve(store.rows.filter((r) => matches(r, where)).length)
    ),
  };
  return {
    mfaBackupCode: backupCode,
    // Only `withdrawBackupCodes` uses raw SQL: a DELETE ... RETURNING of one
    // user's rows, whose id is the only interpolated value.
    $queryRaw: vi.fn((_sql: TemplateStringsArray, userId: string) => {
      const removed = store.rows.filter((r) => r.userId === userId);
      store.rows = store.rows.filter((r) => r.userId !== userId);
      return Promise.resolve(removed);
    }),
    // The callback form receives a transaction client; the same table serves.
    $transaction: vi.fn(
      (
        fn: (tx: { mfaBackupCode: typeof backupCode }) => unknown,
        _options?: unknown
      ) => Promise.resolve(fn({ mfaBackupCode: backupCode }))
    ),
  };
});
vi.mock("~/database/db.server", () => ({ db: dbMocks }));

// why: the HMAC key comes from the validated process environment, which is
// not loaded in unit tests.
vi.mock("~/utils/env", () => ({ SESSION_SECRET: "test-secret" }));

const FORMAT = /^[A-Z2-9]{5}-[A-Z2-9]{5}$/;

describe("generateBackupCodes", () => {
  beforeEach(() => {
    store.rows = [];
    vi.clearAllMocks();
  });

  it("returns 10 distinct codes in the XXXXX-XXXXX format", async () => {
    const codes = await generateBackupCodes("u1");
    expect(BACKUP_CODE_COUNT).toBe(10);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(FORMAT);
    expect(await countBackupCodes("u1")).toBe(10);
  });

  it("never writes a plain code to the database", async () => {
    const codes = await generateBackupCodes("u1");
    const written = JSON.stringify(store.rows);
    for (const code of codes) {
      expect(written).not.toContain(code);
      expect(written).not.toContain(code.replace("-", ""));
    }
  });

  it("invalidates the previous set", async () => {
    const [oldCode] = await generateBackupCodes("u1");
    const newCodes = await generateBackupCodes("u1");
    expect(await countBackupCodes("u1")).toBe(10);
    expect(await consumeBackupCode("u1", oldCode)).toBe(false);
    expect(await consumeBackupCode("u1", newCodes[0])).toBe(true);
  });

  it("replaces the set inside one serializable transaction", async () => {
    await generateBackupCodes("u1");
    expect(dbMocks.$transaction).toHaveBeenCalledTimes(1);
    expect(dbMocks.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
  });

  it("surfaces a serialization failure as a ShelfError", async () => {
    dbMocks.$transaction.mockRejectedValueOnce(new Error("P2034"));
    await expect(generateBackupCodes("u1")).rejects.toBeInstanceOf(ShelfError);
  });
});

describe("consumeBackupCode", () => {
  beforeEach(() => {
    store.rows = [];
    vi.clearAllMocks();
  });

  it("accepts the code regardless of case, spaces and hyphens", async () => {
    // Pin the generated code by consuming through a normalised variant.
    const [code] = await generateBackupCodes("u1");
    const flat = code.replace("-", "");
    const messy = `${flat.slice(0, 5).toLowerCase()} ${flat
      .slice(5)
      .toLowerCase()}`;
    expect(await consumeBackupCode("u1", messy)).toBe(true);
    const [second] = await generateBackupCodes("u1");
    expect(
      await consumeBackupCode("u1", second.replace("-", "").toLowerCase())
    ).toBe(true);
  });

  it("refuses a code the second time", async () => {
    const [code] = await generateBackupCodes("u1");
    expect(await consumeBackupCode("u1", code)).toBe(true);
    expect(await consumeBackupCode("u1", code)).toBe(false);
    expect(await countBackupCodes("u1")).toBe(9);
  });

  it("refuses another user's code", async () => {
    const [code] = await generateBackupCodes("u1");
    expect(await consumeBackupCode("u2", code)).toBe(false);
    expect(await countBackupCodes("u1")).toBe(10);
  });

  it("deletes with one deleteMany keyed on user and hash", async () => {
    const [code] = await generateBackupCodes("u1");
    dbMocks.mfaBackupCode.deleteMany.mockClear();
    await consumeBackupCode("u1", code);
    expect(dbMocks.mfaBackupCode.deleteMany).toHaveBeenCalledTimes(1);
    expect(dbMocks.mfaBackupCode.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: "u1",
        codeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
  });

  it.each(["", "ABCDE", "ABCDE-FGHJK-M", "ABCDE-FGHJ!", "0O1IL-0O1IL"])(
    "refuses %j without a database call",
    async (input) => {
      expect(await consumeBackupCode("u1", input)).toBe(false);
      expect(dbMocks.mfaBackupCode.deleteMany).not.toHaveBeenCalled();
    }
  );
});

describe("clearBackupCodes", () => {
  beforeEach(() => {
    store.rows = [];
    vi.clearAllMocks();
  });

  it("removes only the user's codes", async () => {
    await generateBackupCodes("u1");
    await generateBackupCodes("u2");
    await clearBackupCodes("u1");
    expect(await countBackupCodes("u1")).toBe(0);
    expect(await countBackupCodes("u2")).toBe(10);
  });
});

describe("withdrawBackupCodes and restoreBackupCodes", () => {
  beforeEach(() => {
    store.rows = [];
    vi.clearAllMocks();
  });

  it("takes the user's codes out of use, and puts the same codes back", async () => {
    const codes = await generateBackupCodes("u1");
    await generateBackupCodes("u2");

    const withdrawn = await withdrawBackupCodes("u1");

    expect(withdrawn).toHaveLength(10);
    expect(await countBackupCodes("u1")).toBe(0);
    expect(await countBackupCodes("u2")).toBe(10);
    // What is held cannot be read as codes.
    for (const code of codes) {
      expect(JSON.stringify(withdrawn)).not.toContain(code);
    }
    expect(await consumeBackupCode("u1", codes[0])).toBe(false);

    expect(await restoreBackupCodes("u1", withdrawn)).toBe(true);

    expect(await countBackupCodes("u1")).toBe(10);
    expect(await consumeBackupCode("u1", codes[0])).toBe(true);
  });

  it("deletes and reads back in one statement, so the result is exactly what it removed", async () => {
    await withdrawBackupCodes("u1");

    const sql = dbMocks.$queryRaw.mock.calls[0][0].join("?");
    expect(sql).toMatch(/DELETE FROM "MfaBackupCode"/);
    expect(sql).toMatch(/RETURNING "id", "codeHash", "createdAt"/);
  });

  it("keeps the withdrawn codes deleted when a new set was generated in between", async () => {
    const oldCodes = await generateBackupCodes("u1");
    const withdrawn = await withdrawBackupCodes("u1");
    const newCodes = await generateBackupCodes("u1");

    expect(await restoreBackupCodes("u1", withdrawn)).toBe(false);

    expect(await countBackupCodes("u1")).toBe(10);
    expect(await consumeBackupCode("u1", oldCodes[0])).toBe(false);
    expect(await consumeBackupCode("u1", newCodes[0])).toBe(true);
  });

  it("checks and restores in one serializable transaction", async () => {
    await generateBackupCodes("u1");
    const withdrawn = await withdrawBackupCodes("u1");
    dbMocks.$transaction.mockClear();

    await restoreBackupCodes("u1", withdrawn);

    expect(dbMocks.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
  });

  it("writes nothing when there was nothing to put back", async () => {
    await restoreBackupCodes("u1", []);

    expect(dbMocks.mfaBackupCode.createMany).not.toHaveBeenCalled();
  });
});
