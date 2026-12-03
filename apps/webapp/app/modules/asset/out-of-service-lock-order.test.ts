// @vitest-environment node
/**
 * The row locks a take-out and a put-back take, and in what order, over a
 * recording client.
 *
 * The booking guards measure a model's pool under the model's row lock, so a
 * change to a unit's service state takes that lock too, before the asset row
 * lock: the order the check-out paths take the two in. An asset without a
 * model belongs to no pool and takes no model lock.
 *
 * @see {@link file://./out-of-service.server.ts} lockAndClassify
 * @see {@link file://./../booking-model-request/service.server.ts} assertModelUnitsNotReservedElsewhere
 */
import type { DbCall } from "@helpers/recording-db";
import { idsOf, rawText } from "@helpers/recording-db";
import type * as ModelRequests from "~/modules/booking-model-request/service.server";
import {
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

/** The one asset as the service selects it. */
function assetRow() {
  return {
    id: ASSET_ID,
    title: "Camera",
    type: "INDIVIDUAL",
    archivedAt: null,
    outOfServiceAt: fake.outOfService ? new Date("2026-11-30T09:00:00Z") : null,
    assetModelId: fake.assetModelId,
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

/** The model lock finds the asset's model; other raw queries find no rows. */
function rawFor(query: unknown): unknown {
  return rawText(query).includes('"AssetModel"') && fake.assetModelId
    ? [{ id: fake.assetModelId }]
    : [];
}

/** Log position of the `FOR UPDATE` on `table`, or -1. */
function lockOn(table: string): number {
  return fake.log.findIndex(
    (call) =>
      call.model === "$raw" &&
      rawText(call.args).includes(`"${table}"`) &&
      /FOR UPDATE/.test(rawText(call.args))
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.log = [];
  fake.assetModelId = MODEL_ID;
  fake.outOfService = false;
});

describe("taking an asset out of service", () => {
  it("locks the asset's model before the asset row", async () => {
    await takeAssetOutOfService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
      reason: "Cracked lens",
      until: null,
    });

    const modelLock = lockOn("AssetModel");
    expect(modelLock).toBeGreaterThanOrEqual(0);
    expect(lockOn("Asset")).toBeGreaterThan(modelLock);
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
    expect(lockOn("Asset")).toBeGreaterThanOrEqual(0);
  });
});

describe("putting an asset back in service", () => {
  it("locks the asset's model before the asset row", async () => {
    fake.outOfService = true;

    await putAssetBackInService({
      assetId: ASSET_ID,
      organizationId: ORG,
      userId: USER,
    });

    const modelLock = lockOn("AssetModel");
    expect(modelLock).toBeGreaterThanOrEqual(0);
    expect(lockOn("Asset")).toBeGreaterThan(modelLock);
  });
});
