// @vitest-environment node
/**
 * Tests for the recording Prisma client the out-of-service suites run on.
 *
 * Those suites say "nothing written" and "committed" from the fake's log, so
 * the fake must record every write the real client would make, and close
 * every transaction it opens, committed or not.
 *
 * @see {@link file://./recording-db.ts}
 */
import { Prisma } from "@prisma/client";

import type { DbCall } from "./recording-db";
import {
  createRecordingDb,
  rawValues,
  transactionCommitAfter,
  transactionOpenAt,
  writesIn,
} from "./recording-db";

/** The part of the fake client these cases call. */
type Delegate = Record<string, (args: unknown) => Promise<unknown>>;
type Raw = (
  query: TemplateStringsArray | Prisma.Sql | string,
  ...values: unknown[]
) => Promise<unknown>;
type FakeClient = {
  asset: Delegate;
  $queryRaw: Raw;
  $executeRaw: Raw;
  $executeRawUnsafe: Raw;
  $transaction: (
    work: (tx: FakeClient) => Promise<unknown>
  ) => Promise<unknown>;
};

/** A fake whose reads fail, so a write routed to a read shows up. */
function recordingClient() {
  const state = {
    log: [] as DbCall[],
    read: (model: string, method: string): unknown => {
      throw new Error(`${model}.${method} was answered as a read`);
    },
  };
  return { state, db: createRecordingDb(state) as FakeClient };
}

describe("writes", () => {
  it.each(["updateManyAndReturn", "createManyAndReturn"])(
    "records %s as a write and answers it with no rows",
    async (method) => {
      const { state, db } = recordingClient();
      const args = { where: { id: "asset-1" }, data: { title: "Drill" } };

      const result = await db.asset[method](args);

      expect(result).toEqual([]);
      expect(writesIn(state.log)).toEqual([{ model: "asset", method, args }]);
    }
  );

  it("counts a raw INSERT, UPDATE or DELETE as a write, and a row lock as none", async () => {
    const { state, db } = recordingClient();

    await db.$queryRaw`SELECT id FROM "Asset" WHERE id = ${"asset-1"} FOR UPDATE`;
    await db.$executeRaw`
      INSERT INTO "BookingAsset" ("id", "assetId") VALUES (${"ba-1"}, ${"asset-1"})`;
    await db.$queryRaw`UPDATE "Asset" SET "status" = 'IN_CUSTODY' WHERE id = ${"asset-1"} RETURNING id`;
    await db.$executeRawUnsafe(
      `DELETE FROM "Custody" WHERE "assetId" = $1`,
      "asset-1"
    );
    await db.$queryRaw`SELECT "updatedAt" FROM "Asset" WHERE id = ${"asset-1"}`;

    expect(writesIn(state.log).map((call) => call.method)).toEqual([
      "$executeRaw",
      "$queryRaw",
      "$executeRawUnsafe",
    ]);
  });
});

describe("transactions", () => {
  it("closes one whose callback throws, so only the later one commits", async () => {
    const { state, db } = recordingClient();

    await expect(
      db.$transaction(async (tx) => {
        await tx.asset.updateMany({ where: { id: "asset-1" } });
        throw new Error("refused");
      })
    ).rejects.toThrow("refused");
    await db.$transaction(async (tx) => {
      await tx.asset.updateMany({ where: { id: "asset-2" } });
    });

    const [refused, committed] = writesIn(state.log).map((call) =>
      state.log.indexOf(call)
    );
    expect(transactionCommitAfter(state.log, refused)).toBe(-1);
    expect(transactionCommitAfter(state.log, committed)).toBe(
      state.log.length - 1
    );
  });

  it("names the transaction each call ran in, so a lock committed earlier is not the read's", async () => {
    const { state, db } = recordingClient();

    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${"asset-1"} FOR UPDATE`;
    });
    await db.$transaction(async (tx) => {
      await tx.$transaction(async (inner) => {
        await inner.$queryRaw`SELECT id FROM "Kit" WHERE id = ${"kit-1"} FOR UPDATE`;
      });
      await tx.$queryRaw`SELECT "outOfServiceAt" FROM "Asset" WHERE id = ${"asset-1"}`;
    });
    await db.$queryRaw`SELECT "outOfServiceAt" FROM "Asset" WHERE id = ${"asset-1"}`;

    // Log: 0 begin, 1 asset lock, 2 commit, 3 begin, 4 begin, 5 kit lock,
    // 6 commit, 7 read, 8 commit, 9 read outside any transaction.
    expect(
      [1, 5, 7, 9].map((index) => transactionOpenAt(state.log, index))
    ).toEqual([0, 4, 3, -1]);
  });
});

describe("raw values", () => {
  it("gives a tagged template's values and a Prisma.sql object's, lists flattened", async () => {
    const { state, db } = recordingClient();
    const ids = ["asset-1", "asset-2"];

    await db.$queryRaw`SELECT id FROM "Asset" WHERE id = ANY(${ids}) FOR UPDATE`;
    await db.$queryRaw(
      Prisma.sql`SELECT id FROM "Asset" WHERE id = ANY(${ids}) AND "organizationId" = ${"org-1"} FOR UPDATE`
    );
    await db.$queryRaw(
      Prisma.sql`SELECT id FROM "Kit" WHERE id IN (${Prisma.join([
        "kit-1",
      ])}) FOR UPDATE`
    );

    expect(state.log.map(rawValues)).toEqual([
      ["asset-1", "asset-2"],
      ["asset-1", "asset-2", "org-1"],
      ["kit-1"],
    ]);
  });
});
