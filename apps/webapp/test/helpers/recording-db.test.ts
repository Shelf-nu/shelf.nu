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
import type { DbCall } from "./recording-db";
import {
  createRecordingDb,
  transactionCommitAfter,
  writesIn,
} from "./recording-db";

/** The part of the fake client these cases call. */
type Delegate = Record<string, (args: unknown) => Promise<unknown>>;
type Raw = (
  query: TemplateStringsArray | string,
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
});
