// @vitest-environment node
/**
 * The row locks a take-out and a put-back take, and in what order, over a
 * recording client.
 *
 * The booking guards measure a model's pool under the model's row lock, so a
 * change to a unit's service state takes that lock too, before the asset row
 * lock: the order the check-out paths take the two in. An asset without a
 * model belongs to no pool and takes no model lock. A model found only under
 * the asset row lock is never locked after it: the change runs again.
 *
 * @see {@link file://./out-of-service.server.ts} lockAndClassify
 * @see {@link file://./../booking-model-request/service.server.ts} assertModelUnitsNotReservedElsewhere
 */
import type { DbCall } from "@helpers/recording-db";
import { idsOf, rawText, rawValues } from "@helpers/recording-db";
import type * as ModelRequests from "~/modules/booking-model-request/service.server";
import {
  LOCKED_CHANGE_KEPT_MOVING,
  putAssetBackInService,
  takeAssetOutOfService,
} from "./out-of-service.server";

const ORG = "org-1";
const USER = "user-1";
const ASSET_ID = "asset-1";
const MODEL_ID = "model-1";

const fake = vi.hoisted(() => ({
  log: [] as DbCall[],
  read: (model: string, method: string, args: unknown): unknown =>
    readFor(model, method, args),
  write: (model: string, method: string, args: unknown): unknown =>
    writeFor(model, method, args),
  raw: (_method: string, query: unknown): unknown => rawFor(query),
  /** The one asset's model, or null for an asset without one. */
  assetModelId: "model-1" as string | null,
  /**
   * The model the asset is moved to by a reassignment that commits after the
   * first read and before the asset row lock, or null.
   */
  reassignedTo: null as string | null,
  /**
   * When set, every asset row lock finds the asset on yet another model, so
   * the change never settles.
   */
  keepsMoving: false,
  /**
   * When set, the model is deleted after the first read: the model lock finds
   * no row, and the asset row lock finds the asset with no model.
   */
  modelDeleted: false,
  outOfService: false,
}));

// why: the database is the boundary under the service. Every call, the raw
// row locks included, is recorded in order.
vi.mock("~/database/db.server", async () => {
  const { createRecordingDb } = await import("@helpers/recording-db");
  return { db: createRecordingDb(fake) };
});

// why: events are written through their own module, pinned in its suite.
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvents: vi.fn().mockResolvedValue(undefined),
}));

// why: the note names the actor, read from the user table.
vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn().mockResolvedValue({
    id: "user-1",
    firstName: "Mia",
    lastName: "Manager",
    displayName: null,
  }),
}));

// why: the shortfall a take-out reports measures bookings, which has its own
// suite; the model lock stays the real one.
vi.mock(
  "~/modules/booking-model-request/service.server",
  async (importOriginal) => ({
    ...(await importOriginal<typeof ModelRequests>()),
    findModelReservationsShortAfterArchive: vi.fn().mockResolvedValue([]),
  })
);

/** The one asset as the service selects it, at this point of the log. */
function assetRow() {
  const assetLocks = fake.log.filter((call) => isLockOn(call, "Asset")).length;
  if (fake.keepsMoving && assetLocks > 0) {
    return {
      id: ASSET_ID,
      title: "Camera",
      type: "INDIVIDUAL",
      archivedAt: null,
      outOfServiceAt: fake.outOfService
        ? new Date("2026-11-30T09:00:00Z")
        : null,
      assetModelId: `model-moved-${assetLocks}`,
    };
  }
  const underLock = lockOn("Asset") >= 0;
  const reassigned = fake.reassignedTo !== null && underLock;
  return {
    id: ASSET_ID,
    title: "Camera",
    type: "INDIVIDUAL",
    archivedAt: null,
    outOfServiceAt: fake.outOfService ? new Date("2026-11-30T09:00:00Z") : null,
    assetModelId:
      fake.modelDeleted && underLock
        ? null
        : reassigned
        ? fake.reassignedTo
        : fake.assetModelId,
  };
}

/** Answers the asset reads; anything else finds nothing. */
function readFor(model: string, method: string, args: unknown): unknown {
  if (model !== "asset") return method.startsWith("findMany") ? [] : null;
  const where = (args as { where?: { id?: unknown } }).where;
  const ids = idsOf(where?.id);
  const rows = !ids || ids.includes(ASSET_ID) ? [assetRow()] : [];
  return method === "findMany" ? rows : rows[0] ?? null;
}

/** Every write changes the rows it names. */
function writeFor(_model: string, method: string, args: unknown): unknown {
  const where = (args as { where?: { id?: unknown } }).where;
  return method.endsWith("Many")
    ? { count: idsOf(where?.id)?.length ?? 1 }
    : {};
}

/**
 * The model lock finds every model it names (all of them exist); other raw
 * queries find no rows. The call is already in the log when this answers, so
 * the ids are read from its values.
 */
function rawFor(query: unknown): unknown {
  if (!rawText(query).includes('"AssetModel"') || fake.modelDeleted) return [];
  const call = fake.log.at(-1);
  if (!call) return [];
  return rawValues(call)
    .filter((value): value is string => typeof value === "string")
    .filter((value) => value !== ORG)
    .map((id) => ({ id }));
}

/**
 * Whether `call` is a row lock on `table`: `FOR UPDATE`, or the
 * `FOR NO KEY UPDATE` a shrinking pool takes on its model.
 */
function isLockOn(call: DbCall, table: string): boolean {
  return (
    call.model === "$raw" &&
    rawText(call.args).includes(`"${table}"`) &&
    /FOR (NO KEY )?UPDATE/.test(rawText(call.args))
  );
}

/** Log position of the first `FOR UPDATE` on `table`, or -1. */
function lockOn(table: string): number {
  return fake.log.findIndex((call) => isLockOn(call, table));
}

/** Log position of the `FOR UPDATE` on the model `modelId`, or -1. */
function modelLock(modelId: string): number {
  return fake.log.findIndex(
    (call) => isLockOn(call, "AssetModel") && rawValues(call).includes(modelId)
  );
}

/** Log position of the first transaction `begin`, `commit` or `rollback`, or -1. */
function transactionMarker(method: "begin" | "commit" | "rollback"): number {
  return fake.log.findIndex(
    (call) => call.model === "$transaction" && call.method === method
  );
}

/** Log position of the first `FOR UPDATE` on `table` after `index`, or -1. */
function lockOnAfter(table: string, index: number): number {
  const at = fake.log.findIndex(
    (call, i) => i > index && isLockOn(call, table)
  );
  return at;
}

/**
 * Asserts the change found the move under the asset row lock, rolled that
 * transaction back before writing anything, and ran again with the new model
 * locked before the asset row.
 */
function expectRunAgainWithTheNewModelFirst() {
  const rollback = transactionMarker("rollback");
  expectInOrder({
    "lock model-1": modelLock(MODEL_ID),
    "lock the asset": lockOn("Asset"),
    "roll back": rollback,
    "lock model-new": modelLock("model-new"),
    "lock the asset again": lockOnAfter("Asset", rollback),
    "write the asset": assetWrite(),
    commit: transactionMarker("commit"),
  });
  // The model-new lock is the second transaction's, before its asset lock.
  expect(modelLock("model-new")).toBeGreaterThan(rollback);
  expect(
    fake.log
      .slice(0, rollback)
      .some((call) => call.model === "asset" && call.method === "updateMany")
  ).toBe(false);
}

/** Log position of the asset write, or -1. */
function assetWrite(): number {
  return fake.log.findIndex(
    (call) => call.model === "asset" && call.method === "updateMany"
  );
}

/**
 * Asserts that every step is in the log, in the order given.
 *
 * @param steps - Each step's name and log position, in the expected order
 */
function expectInOrder(steps: Record<string, number>) {
  const named = Object.entries(steps);
  expect(named.filter(([, at]) => at < 0).map(([name]) => name)).toEqual([]);
  expect(
    [...named].sort(([, a], [, b]) => a - b).map(([name]) => name)
  ).toEqual(named.map(([name]) => name));
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.log = [];
  fake.assetModelId = MODEL_ID;
  fake.reassignedTo = null;
  fake.keepsMoving = false;
  fake.modelDeleted = false;
  fake.outOfService = false;
});

describe("taking an asset out of service", () => {
  it("locks the asset's model, then the asset row, in the transaction that writes it", async () => {
    await takeAssetOutOfService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
      reason: "Cracked lens",
      until: null,
    });

    expectInOrder({
      begin: transactionMarker("begin"),
      "lock the model": lockOn("AssetModel"),
      "lock the asset": lockOn("Asset"),
      "write the asset": assetWrite(),
      commit: transactionMarker("commit"),
    });
  });

  it("takes no model lock for an asset without a model", async () => {
    fake.assetModelId = null;

    await takeAssetOutOfService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
      reason: "Cracked lens",
      until: null,
    });

    expect(lockOn("AssetModel")).toBe(-1);
    expectInOrder({
      begin: transactionMarker("begin"),
      "lock the asset": lockOn("Asset"),
      "write the asset": assetWrite(),
      commit: transactionMarker("commit"),
    });
  });

  it("runs again with the model the asset was moved to locked before the asset row", async () => {
    fake.reassignedTo = "model-new";

    await takeAssetOutOfService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
      reason: "Cracked lens",
      until: null,
    });

    // The move shows in the re-read under the asset row lock. Locking
    // model-new there would take a model after an asset, the reverse of a
    // booking start's order.
    expectRunAgainWithTheNewModelFirst();
  });

  it("goes ahead in one run when the asset's model was deleted after the first read", async () => {
    // The model lock finds no row and the asset now has no model: no pool is
    // left to measure, so the change writes instead of failing with a 404.
    fake.modelDeleted = true;

    await takeAssetOutOfService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
      reason: "Cracked lens",
      until: null,
    });

    expect(transactionMarker("rollback")).toBe(-1);
    expectInOrder({
      "lock the asset": lockOn("Asset"),
      "write the asset": assetWrite(),
      commit: transactionMarker("commit"),
    });
  });
});

describe("putting an asset back in service", () => {
  it("locks the asset's model, then the asset row, in the transaction that writes it", async () => {
    fake.outOfService = true;

    await putAssetBackInService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
    });

    expectInOrder({
      begin: transactionMarker("begin"),
      "lock the model": lockOn("AssetModel"),
      "lock the asset": lockOn("Asset"),
      "write the asset": assetWrite(),
      commit: transactionMarker("commit"),
    });
  });

  it("runs again with the model the asset was moved to locked before the asset row", async () => {
    fake.outOfService = true;
    fake.reassignedTo = "model-new";

    await putAssetBackInService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
    });

    expectRunAgainWithTheNewModelFirst();
  });
});

describe("an asset that keeps moving to another model", () => {
  it("stops after three runs with a 409 to retry, and writes nothing", async () => {
    fake.keepsMoving = true;

    const error = await takeAssetOutOfService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
      reason: "Cracked lens",
      until: null,
    }).catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      status: 409,
      shouldBeCaptured: false,
      message: LOCKED_CHANGE_KEPT_MOVING,
    });
    expect(
      fake.log.filter(
        (call) => call.model === "$transaction" && call.method === "rollback"
      )
    ).toHaveLength(3);
    expect(assetWrite()).toBe(-1);
  });
});
