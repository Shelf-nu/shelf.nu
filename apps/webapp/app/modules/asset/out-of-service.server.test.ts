// @vitest-environment node
/**
 * Taking assets out of service and putting them back, one at a time and in
 * bulk, against an in-memory asset table.
 *
 * The table answers the services' Prisma calls by the filters they pass, so a
 * missing condition (archived, another workspace, already in that state)
 * shows up as a wrong row written, not as a wrong argument. A transaction
 * hands its callback its own client and, when the callback throws, undoes
 * what was written through that client, as a real one rolls back. A write
 * made any other way stays, as it would in the database, so "nothing written
 * on refusal" is asserted on the table itself.
 *
 * @see {@link file://./out-of-service.server.ts}
 */
import Markdoc from "@markdoc/markdoc";
import type { MockInstance } from "vitest";
import { URL_SHAPED_VALUE, expectValueOnlyInTag } from "@helpers/note-tags";
import { db } from "~/database/db.server";
import { findModelReservationsShortAfterArchive } from "~/modules/booking-model-request/service.server";
import { HARDCODED_DEFAULT_PREFS } from "~/utils/date-format";
import { Logger } from "~/utils/logger";
import { sanitizeNoteContent } from "~/utils/note-sanitizer.server";
import { hasPermission } from "~/utils/permissions/permission.validator.server";
import { lockAssetsForArchiveGuard } from "./archive-lock.server";
import { resolveAssetIdsForBulkOperation } from "./bulk-operations-helper.server";
import {
  buildTakeOutOfServiceNote,
  bulkPutAssetsBackInService,
  bulkTakeAssetsOutOfService,
  countActiveBookingsHoldingAsset,
  putAssetBackInService,
  takeAssetOutOfService,
} from "./out-of-service.server";

/** One asset row, with the columns the services read and write. */
type AssetRow = {
  id: string;
  title: string;
  organizationId: string;
  type: "INDIVIDUAL" | "QUANTITY_TRACKED";
  status: "AVAILABLE" | "IN_CUSTODY" | "CHECKED_OUT";
  archivedAt: Date | null;
  outOfServiceAt: Date | null;
  outOfServiceReason: string | null;
  outOfServiceUntil: Date | null;
  outOfServiceById: string | null;
  assetModelId: string | null;
};

/** What the services wrote: asset rows, notes and activity events. */
type Store = {
  assets: AssetRow[];
  notes: Record<string, unknown>[];
  events: Record<string, unknown>[];
};

const store = vi.hoisted<Store>(() => ({ assets: [], notes: [], events: [] }));

/**
 * The fake transaction: its client, and while it runs, how to undo each write
 * made through that client, oldest first (`undo` is null when none is open).
 */
const transaction = vi.hoisted(() => ({
  client: {} as {
    note: { createMany: (args: { data: unknown[] }) => Promise<unknown> };
  },
  undo: null as (() => void)[] | null,
}));

/**
 * Lets the open transaction undo a write, when the write went through its
 * client. A write through any other client is committed on its own.
 */
function journal(throughTransaction: boolean, undo: () => void) {
  if (transaction.undo && throughTransaction) transaction.undo.push(undo);
}

/**
 * Whether `value` meets one Prisma field condition: a literal, `null`,
 * `{ in }` or `{ not: null }`.
 */
function meets(value: unknown, condition: unknown): boolean {
  if (condition === undefined) return true;
  if (condition === null) return value === null;
  if (typeof condition === "object") {
    if ("in" in condition) return (condition.in as unknown[]).includes(value);
    if ("not" in condition) return value !== null;
  }
  return value === condition;
}

/** The rows a Prisma `where` over the asset table matches. */
function rowsWhere(where: Record<string, unknown>): AssetRow[] {
  return store.assets.filter((row) =>
    Object.entries(where).every(([field, condition]) =>
      meets(row[field as keyof AssetRow], condition)
    )
  );
}

// why: the services read and write through Prisma; an in-memory table that
// honours the filters they pass keeps every case about the rows they change.
vi.mock("~/database/db.server", () => {
  // Shared by both clients, so a case can stage a read either one makes.
  const assetReads = {
    findFirst: vi.fn(({ where }) => {
      const [row] = rowsWhere(where);
      return Promise.resolve(row ? { ...row } : null);
    }),
    findMany: vi.fn(({ where }) =>
      Promise.resolve(rowsWhere(where).map((row) => ({ ...row })))
    ),
    count: vi.fn(({ where }) => Promise.resolve(rowsWhere(where).length)),
  };

  /** The writes of one client: the transaction's, or the root client's. */
  function writesThrough(throughTransaction: boolean) {
    return {
      assetUpdateMany: vi.fn(({ where, data }) => {
        const rows = rowsWhere(where);
        const before = rows.map((row) => ({ ...row }));
        for (const row of rows) Object.assign(row, data);
        journal(throughTransaction, () =>
          rows.forEach((row, at) => Object.assign(row, before[at]))
        );
        return Promise.resolve({ count: rows.length });
      }),
      noteCreateMany: vi.fn(({ data }) => {
        store.notes.push(...data);
        journal(throughTransaction, () => {
          store.notes = store.notes.filter((note) => !data.includes(note));
        });
        return Promise.resolve({ count: data.length });
      }),
    };
  }

  const txWrites = writesThrough(true);
  const tx = {
    asset: { ...assetReads, updateMany: txWrites.assetUpdateMany },
    note: { createMany: txWrites.noteCreateMany },
  };
  transaction.client = tx;

  const rootWrites = writesThrough(false);
  const client = {
    asset: { ...assetReads, updateMany: rootWrites.assetUpdateMany },
    note: { createMany: rootWrites.noteCreateMany },
    booking: { count: vi.fn(() => Promise.resolve(2)) },
    // why: kit memberships are rows in the database. The asset's memberships,
    // then those kits' memberships: none unless a case stages them.
    assetKit: { findMany: vi.fn(() => Promise.resolve([])) },
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
      transaction.undo = [];
      try {
        return await work(tx);
      } catch (cause) {
        for (const undo of transaction.undo.reverse()) undo();
        throw cause;
      } finally {
        transaction.undo = null;
      }
    }),
  };
  return { db: client };
});

// why: events are written through the activity-event service; collecting them
// in the same table lets a rolled-back transaction drop the ones written
// through its client.
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvents: vi.fn((inputs, tx) => {
    store.events.push(...inputs);
    journal(tx === transaction.client, () => {
      store.events = store.events.filter((event) => !inputs.includes(event));
    });
    return Promise.resolve();
  }),
}));

// why: the row lock is a raw `FOR UPDATE` the in-memory table cannot run.
// A case that races another request changes the table from here, the way a
// request committing first is seen once the lock is granted.
vi.mock("./archive-lock.server", () => ({
  lockAssetsForArchiveGuard: vi.fn(() => Promise.resolve()),
}));

// why: "select all" expansion runs the index filters, which have their own
// tests; here the selection is the ids given.
vi.mock("./bulk-operations-helper.server", () => ({
  resolveAssetIdsForBulkOperation: vi.fn(
    ({ assetIds }: { assetIds: string[] }) => Promise.resolve(assetIds)
  ),
}));

// why: measuring model pools reads bookings and reservations, which has its
// own tests; each case sets the shortfall it needs. The model lock is a raw
// row lock the in-memory table cannot run, so it answers that every model
// still exists; its order is pinned in `out-of-service-lock-order.test.ts`.
vi.mock("~/modules/booking-model-request/service.server", () => ({
  findModelReservationsShortAfterArchive: vi.fn(() => Promise.resolve([])),
  lockAssetModelPoolsForShrink: vi.fn((_tx: unknown, ids: string[]) =>
    Promise.resolve(new Set(ids))
  ),
}));

// why: the note names the actor, read from the user table.
vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn((id: string) =>
    Promise.resolve({
      id,
      firstName: "Mia",
      lastName: "Manager",
      displayName: "Mia M.",
    })
  ),
}));

// why: the archived refusal asks whether the actor may reinstate, only to
// word its sentence; the permission matrix has its own suite.
vi.mock("~/utils/permissions/permission.validator.server", () => ({
  hasPermission: vi.fn(() => Promise.resolve(true)),
}));

const ORG = "org-1";
const USER = "user-1";
const EARLIER = new Date("2026-11-20T09:00:00Z");

/** An individual, active, in-service asset of ORG unless overridden. */
function asset(id: string, overrides: Partial<AssetRow> = {}): AssetRow {
  return {
    id,
    title: `Asset ${id}`,
    organizationId: ORG,
    type: "INDIVIDUAL",
    status: "AVAILABLE",
    archivedAt: null,
    outOfServiceAt: null,
    outOfServiceReason: null,
    outOfServiceUntil: null,
    outOfServiceById: null,
    assetModelId: null,
    ...overrides,
  };
}

/** An asset that is out of service since EARLIER. */
function brokenAsset(id: string, overrides: Partial<AssetRow> = {}) {
  return asset(id, {
    outOfServiceAt: EARLIER,
    outOfServiceReason: "Cracked lens",
    outOfServiceUntil: new Date("2026-12-01T00:00:00.000Z"),
    outOfServiceById: "user-0",
    ...overrides,
  });
}

/** The row with `id`, as the table holds it now. */
function rowOf(id: string): AssetRow {
  const row = store.assets.find((r) => r.id === id);
  if (!row) throw new Error(`no row ${id}`);
  return row;
}

/** What a bulk call needs besides the selection and the reason. */
const BULK = {
  organizationId: ORG,
  userId: USER,
  settings: {} as never,
  lastAuditDateAccess: "hidden" as const,
  bookableScope: null,
  allowedTeamMemberIds: "all" as const,
  custodySearchScope: "all" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  store.assets = [];
  store.notes = [];
  store.events = [];
});

describe("takeAssetOutOfService", () => {
  it("records the state, one note and one event, and leaves the status alone", async () => {
    store.assets = [asset("a1", { status: "IN_CUSTODY" })];

    const result = await takeAssetOutOfService({
      assetId: "a1",
      organizationId: ORG,
      userId: USER,
      reason: "Cracked lens",
      until: "2026-12-15",
    });

    expect(rowOf("a1")).toEqual({
      ...asset("a1", { status: "IN_CUSTODY" }),
      outOfServiceAt: result.asset.outOfServiceAt,
      outOfServiceReason: "Cracked lens",
      // A calendar date, stored as UTC midnight.
      outOfServiceUntil: new Date("2026-12-15T00:00:00.000Z"),
      outOfServiceById: USER,
    });
    expect(result).toEqual({
      asset: {
        id: "a1",
        title: "Asset a1",
        outOfServiceAt: expect.any(Date),
        outOfServiceReason: "Cracked lens",
        outOfServiceUntil: "2026-12-15",
        outOfServiceById: USER,
      },
      modelReservationsShort: 0,
    });
    expect(store.events).toEqual([
      {
        organizationId: ORG,
        actorUserId: USER,
        action: "ASSET_OUT_OF_SERVICE",
        entityType: "ASSET",
        entityId: "a1",
        assetId: "a1",
      },
    ]);
    expect(store.notes).toEqual([
      {
        assetId: "a1",
        userId: USER,
        type: "UPDATE",
        content:
          '{% link to="/settings/team/users/user-1" text="Mia M." /%} took the asset out of service, expected back {% date value="2026-12-15" includeTime=false /%}: {% name text="Cracked lens" /%}',
      },
    ]);
    // Serialised with booking writes on the same lock.
    expect(lockAssetsForArchiveGuard).toHaveBeenCalledWith(
      expect.anything(),
      ["a1"],
      ORG
    );
  });

  it.each(["AVAILABLE", "CHECKED_OUT"] as const)(
    "is allowed for an asset that is %s",
    async (status) => {
      store.assets = [asset("a1", { status })];

      await takeAssetOutOfService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
        reason: "Waiting for inspection",
        until: null,
      });

      expect(rowOf("a1")).toMatchObject({
        status,
        outOfServiceReason: "Waiting for inspection",
        outOfServiceUntil: null,
      });
      expect(store.notes).toEqual([
        expect.objectContaining({
          content:
            '{% link to="/settings/team/users/user-1" text="Mia M." /%} took the asset out of service: {% name text="Waiting for inspection" /%}',
        }),
      ]);
    }
  );

  it("says how many model reservations the take-out leaves short", async () => {
    store.assets = [asset("a1", { assetModelId: "model-1" })];
    vi.mocked(findModelReservationsShortAfterArchive).mockResolvedValueOnce([
      { bookingId: "b1", bookingName: "Shoot", modelName: "Cam", short: 1 },
      { bookingId: "b2", bookingName: "Gig", modelName: "Cam", short: 2 },
    ]);

    const result = await takeAssetOutOfService({
      assetId: "a1",
      organizationId: ORG,
      userId: USER,
      reason: "Broken",
      until: null,
    });

    expect(result.modelReservationsShort).toBe(2);
    expect(findModelReservationsShortAfterArchive).toHaveBeenCalledWith({
      assetModelIds: ["model-1"],
      organizationId: ORG,
      tx: db,
    });
  });

  it("answers 404 for an asset of another workspace and writes nothing", async () => {
    store.assets = [asset("a1", { organizationId: "org-2" })];

    await expect(
      takeAssetOutOfService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
        reason: "Broken",
        until: null,
      })
    ).rejects.toMatchObject({ status: 404 });
    expect(rowOf("a1").outOfServiceAt).toBeNull();
    expect(store.events).toEqual([]);
  });

  it.each([
    [
      "a quantity-tracked asset",
      asset("a1", { title: "Cables", type: "QUANTITY_TRACKED" }),
      '"Cables" is quantity-tracked and cannot be taken out of service. Only individually tracked assets can.',
      400,
    ],
    [
      "an archived asset, with the archived sentence",
      asset("a1", { title: "Camera", archivedAt: EARLIER }),
      '"Camera" is archived. Reinstate it to make changes.',
      400,
    ],
    [
      "an asset already out of service",
      brokenAsset("a1", { title: "Camera" }),
      '"Camera" is already out of service.',
      409,
    ],
  ])("refuses %s and writes nothing", async (_case, row, message, status) => {
    store.assets = [row];
    const before = structuredClone(row);

    await expect(
      takeAssetOutOfService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
        reason: "Broken",
        until: null,
      })
    ).rejects.toMatchObject({ status, message });
    expect(rowOf("a1")).toEqual(before);
    expect(store.notes).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it("never writes the state onto a quantity-tracked asset, even past the reads", async () => {
    const cables = asset("q1", { title: "Cables", type: "QUANTITY_TRACKED" });
    store.assets = [cables];
    const before = structuredClone(cables);
    // Both reads answer as if the asset were individual; only the write's own
    // filter is left to keep the state off a quantity-tracked row.
    const readAsIndividual = { ...cables, type: "INDIVIDUAL" as const };
    vi.mocked(db.asset.findFirst).mockImplementationOnce(
      () => Promise.resolve(readAsIndividual) as never
    );
    vi.mocked(db.asset.findMany).mockImplementationOnce(
      () => Promise.resolve([readAsIndividual]) as never
    );

    // The write changes no row, so the take-out is refused rather than
    // reported as done.
    await expect(
      takeAssetOutOfService({
        assetId: "q1",
        organizationId: ORG,
        userId: USER,
        reason: "Broken",
        until: null,
      })
    ).rejects.toMatchObject({ status: 500, shouldBeCaptured: true });

    expect(rowOf("q1")).toEqual(before);
    expect(store.events).toEqual([]);
    expect(store.notes).toEqual([]);
  });

  it("refuses as already out of service when another request takes it out first", async () => {
    store.assets = [asset("a1", { title: "Camera" })];
    // This request reads the asset in service; the other one commits right
    // after that read, before this one's transaction.
    vi.mocked(db.asset.findFirst).mockImplementationOnce(() => {
      const seen = { ...rowOf("a1") };
      Object.assign(rowOf("a1"), {
        outOfServiceAt: EARLIER,
        outOfServiceReason: "Theirs",
      });
      return Promise.resolve(seen) as never;
    });

    await expect(
      takeAssetOutOfService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
        reason: "Mine",
        until: null,
      })
    ).rejects.toMatchObject({
      status: 409,
      message: '"Camera" is already out of service.',
    });
    // The other request's state stands, and only once.
    expect(rowOf("a1").outOfServiceReason).toBe("Theirs");
    expect(store.notes).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it("answers 404, not 'already out of service', when the asset is deleted after the first read", async () => {
    store.assets = [asset("a1", { title: "Camera" })];
    // Read; another request deletes the asset before this one's lock.
    vi.mocked(db.asset.findFirst).mockImplementationOnce(() => {
      const seen = { ...rowOf("a1") };
      store.assets = [];
      return Promise.resolve(seen) as never;
    });

    await expect(
      takeAssetOutOfService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
        reason: "Broken",
        until: null,
      })
    ).rejects.toMatchObject({
      status: 404,
      message:
        "This asset does not exist or does not belong to your workspace.",
    });
    expect(store.notes).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it("refuses with the archived sentence when another request archives it first", async () => {
    store.assets = [asset("a1", { title: "Camera" })];
    // Read active; the archive commits before this request's lock is granted.
    vi.mocked(db.asset.findFirst).mockImplementationOnce(() => {
      const seen = { ...rowOf("a1") };
      rowOf("a1").archivedAt = EARLIER;
      return Promise.resolve(seen) as never;
    });

    await expect(
      takeAssetOutOfService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
        reason: "Broken",
        until: null,
      })
    ).rejects.toMatchObject({
      status: 400,
      message: '"Camera" is archived. Reinstate it to make changes.',
    });
    expect(rowOf("a1").outOfServiceAt).toBeNull();
    expect(store.notes).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it("measures the shortfall on the model the asset has under the lock", async () => {
    store.assets = [asset("a1", { assetModelId: "model-old" })];
    vi.mocked(db.asset.findFirst).mockImplementationOnce(() => {
      const seen = { ...rowOf("a1") };
      rowOf("a1").assetModelId = "model-new";
      return Promise.resolve(seen) as never;
    });

    await takeAssetOutOfService({
      assetId: "a1",
      organizationId: ORG,
      userId: USER,
      reason: "Broken",
      until: null,
    });

    expect(findModelReservationsShortAfterArchive).toHaveBeenCalledWith({
      assetModelIds: ["model-new"],
      organizationId: ORG,
      tx: db,
    });
  });
});

describe("buildTakeOutOfServiceNote", () => {
  const actorLink =
    '{% link to="/settings/team/users/user-1" text="Mia M." /%}';

  it("keeps a reason shaped like a URL inside its tag", () => {
    expectValueOnlyInTag(
      buildTakeOutOfServiceNote({
        actorLink,
        reason: URL_SHAPED_VALUE,
        until: null,
      })
    );
  });

  it("never lets a reason open a tag of its own", () => {
    const content = buildTakeOutOfServiceNote({
      actorLink,
      reason: '{% link to="javascript:alert(1)" text="x" /%} "quoted"',
      until: "2026-12-15",
    });

    const tags = [...Markdoc.parse(content).walk()]
      .filter((node) => node.type === "tag")
      .map((node) => ({ tag: node.tag, attributes: node.attributes }));
    // Only the tags the writer emits: the actor's link, the date and the
    // reason as the text of a `name` tag, its delimiters stripped.
    expect(tags).toEqual([
      {
        tag: "link",
        attributes: { to: "/settings/team/users/user-1", text: "Mia M." },
      },
      {
        tag: "date",
        attributes: { value: "2026-12-15", includeTime: false },
      },
      {
        tag: "name",
        attributes: {
          text: "link to=&quot;javascript:alert(1)&quot; text=&quot;x&quot; / &quot;quoted&quot;",
        },
      },
    ]);
  });
});

describe("the expected-back date in an exported note", () => {
  it("keeps the calendar date as written, west of UTC", () => {
    // The Activity CSV runs the note through the sanitizer with the
    // exporter's time zone. December 15 stays December 15 in New York.
    const content = buildTakeOutOfServiceNote({
      actorLink: "Mia M.",
      reason: "Cracked housing",
      until: "2026-12-15",
    });

    expect(
      sanitizeNoteContent(content, {
        ...HARDCODED_DEFAULT_PREFS,
        dateFormat: "MM_DD_YYYY",
        timeZone: "America/New_York",
      })
    ).toContain("expected back 12/15/2026");
  });
});

describe("putAssetBackInService", () => {
  it("clears the state and writes one note and one event", async () => {
    store.assets = [brokenAsset("a1", { status: "CHECKED_OUT" })];

    const result = await putAssetBackInService({
      assetId: "a1",
      organizationId: ORG,
      userId: USER,
    });

    expect(result).toEqual({ asset: { id: "a1", title: "Asset a1" } });
    expect(rowOf("a1")).toEqual(asset("a1", { status: "CHECKED_OUT" }));
    expect(store.events).toEqual([
      {
        organizationId: ORG,
        actorUserId: USER,
        action: "ASSET_BACK_IN_SERVICE",
        entityType: "ASSET",
        entityId: "a1",
        assetId: "a1",
      },
    ]);
    expect(store.notes).toEqual([
      {
        assetId: "a1",
        userId: USER,
        type: "UPDATE",
        content:
          '{% link to="/settings/team/users/user-1" text="Mia M." /%} put the asset back in service.',
      },
    ]);
  });

  it.each([
    [
      "an asset in service",
      asset("a1", { title: "Camera" }),
      '"Camera" is already in service.',
      409,
    ],
    [
      "an archived asset, with the archived sentence",
      brokenAsset("a1", { title: "Camera", archivedAt: EARLIER }),
      '"Camera" is archived. Reinstate it to make changes.',
      400,
    ],
  ])("refuses %s and writes nothing", async (_case, row, message, status) => {
    store.assets = [row];
    const before = structuredClone(row);

    await expect(
      putAssetBackInService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
      })
    ).rejects.toMatchObject({ status, message });
    expect(rowOf("a1")).toEqual(before);
    expect(store.events).toEqual([]);
  });

  it("refuses with the archived sentence when another request archives it first", async () => {
    store.assets = [brokenAsset("a1", { title: "Camera" })];
    // Read out of service; the archive commits before this request's lock.
    vi.mocked(db.asset.findFirst).mockImplementationOnce(() => {
      const seen = { ...rowOf("a1") };
      rowOf("a1").archivedAt = EARLIER;
      return Promise.resolve(seen) as never;
    });

    await expect(
      putAssetBackInService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
      })
    ).rejects.toMatchObject({
      status: 400,
      message: '"Camera" is archived. Reinstate it to make changes.',
    });
    expect(rowOf("a1").outOfServiceAt).toEqual(EARLIER);
    expect(store.events).toEqual([]);
    // Serialised with take-outs and booking writes on the same lock.
    expect(lockAssetsForArchiveGuard).toHaveBeenCalledWith(
      expect.anything(),
      ["a1"],
      ORG
    );
  });

  it("answers 404, not 'already in service', when the asset is deleted after the first read", async () => {
    store.assets = [brokenAsset("a1", { title: "Camera" })];
    // Read; another request deletes the asset before this one's lock.
    vi.mocked(db.asset.findFirst).mockImplementationOnce(() => {
      const seen = { ...rowOf("a1") };
      store.assets = [];
      return Promise.resolve(seen) as never;
    });

    await expect(
      putAssetBackInService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
      })
    ).rejects.toMatchObject({
      status: 404,
      message:
        "This asset does not exist or does not belong to your workspace.",
    });
    expect(store.notes).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it("answers 404 for an asset of another workspace", async () => {
    store.assets = [brokenAsset("a1", { organizationId: "org-2" })];

    await expect(
      putAssetBackInService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
      })
    ).rejects.toMatchObject({ status: 404 });
    expect(rowOf("a1").outOfServiceAt).toEqual(EARLIER);
  });
});

describe("countActiveBookingsHoldingAsset", () => {
  it("counts bookings, not rows, that hold the asset still to go out", async () => {
    const count = await countActiveBookingsHoldingAsset({
      assetId: "a1",
      organizationId: ORG,
    });

    expect(count).toBe(2);
    expect(db.booking.count).toHaveBeenCalledWith({
      where: {
        organizationId: ORG,
        // Expired reservations are still RESERVED; DRAFT promised nothing.
        status: { in: ["RESERVED", "ONGOING", "OVERDUE"] },
        // Kit-driven rows are rows of the asset too. A row already sent out
        // is not refused over the asset, so its booking is not counted: the
        // dialog says the counted ones cannot be reserved or checked out.
        OR: [
          { bookingAssets: { some: { assetId: "a1", checkedOutAt: null } } },
        ],
      },
    });
  });

  it("also counts bookings that hold one of the asset's kits still to go out", async () => {
    // a1 is in Camera Kit (k1), whose memberships are ak-a1 and ak-body.
    vi.mocked(db.assetKit.findMany)
      .mockResolvedValueOnce([{ kitId: "k1" }] as never)
      .mockResolvedValueOnce([{ id: "ak-a1" }, { id: "ak-body" }] as never);

    await countActiveBookingsHoldingAsset({
      assetId: "a1",
      organizationId: ORG,
    });

    expect(db.assetKit.findMany).toHaveBeenNthCalledWith(1, {
      where: { assetId: "a1", organizationId: ORG },
      select: { kitId: true },
    });
    expect(db.booking.count).toHaveBeenCalledWith({
      where: {
        organizationId: ORG,
        status: { in: ["RESERVED", "ONGOING", "OVERDUE"] },
        OR: [
          { bookingAssets: { some: { assetId: "a1", checkedOutAt: null } } },
          {
            // A row is the kit's when it names the kit or one of its
            // memberships, or is a loose member of it: the kit guard refuses
            // the kit over a1 even when a1 has no row on the booking.
            bookingAssets: {
              some: {
                checkedOutAt: null,
                OR: [
                  { sourceKitId: { in: ["k1"] } },
                  { assetKitId: { in: ["ak-a1", "ak-body"] } },
                  {
                    assetKitId: null,
                    sourceKitId: null,
                    asset: {
                      type: "INDIVIDUAL",
                      assetKits: { some: { kitId: { in: ["k1"] } } },
                    },
                  },
                ],
              },
            },
            // The guard lets a kit through over a member the booking
            // already sent out.
            NOT: {
              bookingAssets: {
                some: { assetId: "a1", checkedOutAt: { not: null } },
              },
            },
          },
        ],
      },
    });
  });
});

describe("bulkTakeAssetsOutOfService", () => {
  it("changes the eligible rows and counts the skipped ones by why", async () => {
    store.assets = [
      asset("a1"),
      asset("a2", { status: "IN_CUSTODY" }),
      asset("q1", { type: "QUANTITY_TRACKED" }),
      asset("x1", { archivedAt: EARLIER }),
      brokenAsset("b1"),
      asset("f1", { organizationId: "org-2" }),
    ];

    const result = await bulkTakeAssetsOutOfService({
      ...BULK,
      assetIds: ["a1", "a2", "q1", "x1", "b1", "f1"],
      reason: "Annual inspection",
      until: "2026-12-15",
    });

    expect(result).toEqual({
      changed: 2,
      skipped: { quantityTracked: 1, archived: 1, unchanged: 1, deleted: 0 },
      modelReservationsShort: 0,
    });
    for (const id of ["a1", "a2"]) {
      expect(rowOf(id)).toMatchObject({
        outOfServiceReason: "Annual inspection",
        outOfServiceUntil: new Date("2026-12-15T00:00:00.000Z"),
        outOfServiceById: USER,
      });
    }
    // The skipped rows, and the other workspace's, are as they were.
    expect(rowOf("b1").outOfServiceReason).toBe("Cracked lens");
    expect(rowOf("f1").outOfServiceAt).toBeNull();
    expect(rowOf("x1").outOfServiceAt).toBeNull();
    // One event and one note per asset changed.
    expect(store.events.map((e) => [e.action, e.assetId])).toEqual([
      ["ASSET_OUT_OF_SERVICE", "a1"],
      ["ASSET_OUT_OF_SERVICE", "a2"],
    ]);
    expect(store.notes.map((n) => n.assetId)).toEqual(["a1", "a2"]);
  });

  it("re-reads the rows under the lock and skips one archived in between", async () => {
    store.assets = [asset("a1"), asset("a2")];
    vi.mocked(lockAssetsForArchiveGuard).mockImplementationOnce(() => {
      rowOf("a2").archivedAt = EARLIER;
      return Promise.resolve();
    });

    const result = await bulkTakeAssetsOutOfService({
      ...BULK,
      assetIds: ["a1", "a2"],
      reason: "Broken",
      until: null,
    });

    expect(result.changed).toBe(1);
    expect(result.skipped).toEqual({
      quantityTracked: 0,
      archived: 1,
      unchanged: 0,
      deleted: 0,
    });
    expect(rowOf("a2").outOfServiceAt).toBeNull();
    expect(store.events.map((e) => e.assetId)).toEqual(["a1"]);
  });

  it.each([
    ["takes out", "take-out"],
    ["puts back", "put-back"],
  ] as const)(
    "%s the rows still there and counts one deleted in between as skipped",
    async (_verb, direction) => {
      const row = direction === "take-out" ? asset : brokenAsset;
      store.assets = [row("a1"), row("a2"), row("a3")];
      vi.mocked(lockAssetsForArchiveGuard).mockImplementationOnce(() => {
        store.assets = store.assets.filter((r) => r.id !== "a2");
        return Promise.resolve();
      });

      const result =
        direction === "take-out"
          ? await bulkTakeAssetsOutOfService({
              ...BULK,
              assetIds: ["a1", "a2", "a3"],
              reason: "Broken",
              until: null,
            })
          : await bulkPutAssetsBackInService({
              ...BULK,
              assetIds: ["a1", "a2", "a3"],
            });

      expect(result.changed).toBe(2);
      expect(result.skipped).toEqual({
        quantityTracked: 0,
        archived: 0,
        unchanged: 0,
        deleted: 1,
      });
      // What changed and what was skipped add up to the selection.
      const { quantityTracked, archived, unchanged, deleted } = result.skipped;
      expect(
        result.changed + quantityTracked + archived + unchanged + deleted
      ).toBe(3);
      expect(store.events.map((e) => e.assetId)).toEqual(["a1", "a3"]);
    }
  );

  it("opens no transaction when nothing is eligible", async () => {
    store.assets = [brokenAsset("b1")];

    const result = await bulkTakeAssetsOutOfService({
      ...BULK,
      assetIds: ["b1"],
      reason: "Broken",
      until: null,
    });

    expect(result).toEqual({
      changed: 0,
      skipped: { quantityTracked: 0, archived: 0, unchanged: 1, deleted: 0 },
      modelReservationsShort: 0,
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("expands select all within the caller's scope and counts short reservations per model", async () => {
    store.assets = [
      asset("a1", { assetModelId: "m1" }),
      asset("a2", { assetModelId: "m1" }),
      asset("a3", { assetModelId: "m2" }),
    ];
    vi.mocked(resolveAssetIdsForBulkOperation).mockResolvedValueOnce([
      "a1",
      "a2",
      "a3",
    ]);
    vi.mocked(findModelReservationsShortAfterArchive).mockResolvedValueOnce([
      { bookingId: "b1", bookingName: "Shoot", modelName: "Cam", short: 1 },
    ]);

    const result = await bulkTakeAssetsOutOfService({
      ...BULK,
      assetIds: ["all-selected"],
      currentSearchParams: "status=AVAILABLE",
      timeZone: "Europe/Amsterdam",
      reason: "Recall",
      until: null,
    });

    expect(result.changed).toBe(3);
    expect(result.modelReservationsShort).toBe(1);
    expect(resolveAssetIdsForBulkOperation).toHaveBeenCalledWith({
      assetIds: ["all-selected"],
      organizationId: ORG,
      currentSearchParams: "status=AVAILABLE",
      settings: BULK.settings,
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      timeZone: "Europe/Amsterdam",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
    });
    expect(findModelReservationsShortAfterArchive).toHaveBeenCalledWith({
      assetModelIds: ["m1", "m2"],
      organizationId: ORG,
      tx: db,
    });
  });
});

describe("bulkPutAssetsBackInService", () => {
  it("puts back the out-of-service rows and counts the rest by why", async () => {
    store.assets = [
      brokenAsset("b1"),
      brokenAsset("b2", { status: "IN_CUSTODY" }),
      asset("a1"),
      brokenAsset("x1", { archivedAt: EARLIER }),
      asset("q1", { type: "QUANTITY_TRACKED" }),
    ];

    const result = await bulkPutAssetsBackInService({
      ...BULK,
      assetIds: ["b1", "b2", "a1", "x1", "q1"],
    });

    expect(result).toEqual({
      changed: 2,
      skipped: { quantityTracked: 1, archived: 1, unchanged: 1, deleted: 0 },
    });
    expect(rowOf("b1")).toEqual(asset("b1"));
    expect(rowOf("b2")).toEqual(asset("b2", { status: "IN_CUSTODY" }));
    // Archived stays frozen, out of service included.
    expect(rowOf("x1").outOfServiceAt).toEqual(EARLIER);
    expect(store.events.map((e) => [e.action, e.assetId])).toEqual([
      ["ASSET_BACK_IN_SERVICE", "b1"],
      ["ASSET_BACK_IN_SERVICE", "b2"],
    ]);
    expect(store.notes.map((n) => n.assetId)).toEqual(["b1", "b2"]);
  });
});

describe("the shortfall count after a take-out", () => {
  let loggedError: MockInstance<typeof Logger.error>;

  beforeEach(() => {
    // why: a failed count is handed to the logger; the spy reads that
    // hand-off and keeps pino and Sentry out of the run.
    loggedError = vi.spyOn(Logger, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    loggedError.mockRestore();
  });

  /** Makes the next shortfall count fail, as a dropped connection would. */
  function failTheCount() {
    vi.mocked(findModelReservationsShortAfterArchive).mockRejectedValueOnce(
      new Error("Connection to the database was lost")
    );
  }

  it("is counted only once the take-out has committed", async () => {
    store.assets = [asset("a1", { assetModelId: "model-1" })];
    let transactionWhenCounted: string | undefined;
    vi.mocked(findModelReservationsShortAfterArchive).mockImplementationOnce(
      () => {
        transactionWhenCounted = vi.mocked(db.$transaction).mock
          .settledResults[0]?.type;
        return Promise.resolve([]);
      }
    );

    await takeAssetOutOfService({
      assetId: "a1",
      organizationId: ORG,
      userId: USER,
      reason: "Broken",
      until: null,
    });

    expect(transactionWhenCounted).toBe("fulfilled");
  });

  it("keeps a single take-out when the count fails, and leaves the count out", async () => {
    store.assets = [asset("a1", { assetModelId: "model-1" })];
    failTheCount();

    const result = await takeAssetOutOfService({
      assetId: "a1",
      organizationId: ORG,
      userId: USER,
      reason: "Broken",
      until: null,
    });

    expect(result.modelReservationsShort).toBeNull();
    expect(rowOf("a1").outOfServiceReason).toBe("Broken");
    expect(store.events.map((e) => [e.action, e.assetId])).toEqual([
      ["ASSET_OUT_OF_SERVICE", "a1"],
    ]);
    expect(store.notes.map((n) => n.assetId)).toEqual(["a1"]);
    expect(loggedError).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: new Error("Connection to the database was lost"),
      })
    );
  });

  it("keeps a bulk take-out when the count fails, and leaves the count out", async () => {
    store.assets = [
      asset("a1", { assetModelId: "model-1" }),
      asset("a2", { assetModelId: "model-1" }),
    ];
    failTheCount();

    const result = await bulkTakeAssetsOutOfService({
      ...BULK,
      assetIds: ["a1", "a2"],
      reason: "Broken",
      until: null,
    });

    expect(result).toEqual({
      changed: 2,
      skipped: { quantityTracked: 0, archived: 0, unchanged: 0, deleted: 0 },
      modelReservationsShort: null,
    });
    expect(rowOf("a1").outOfServiceReason).toBe("Broken");
    expect(rowOf("a2").outOfServiceReason).toBe("Broken");
    expect(store.events.map((e) => e.assetId)).toEqual(["a1", "a2"]);
    expect(loggedError).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: new Error("Connection to the database was lost"),
      })
    );
  });
});

describe("a write never describes a row it did not change", () => {
  /**
   * Stages a re-read under the lock that still sees a2 as it was, while a2
   * has already left its starting state, so the write's own WHERE skips it.
   *
   * @param change - What happened to a2 in between
   */
  function staleReadUnderLock(change: (row: AssetRow) => void) {
    // why: a re-read that disagrees with the write cannot happen while the
    // row lock holds, so the lock stub is where the case is staged.
    vi.mocked(lockAssetsForArchiveGuard).mockImplementationOnce(() => {
      const stale = store.assets.map((row) => ({ ...row }));
      change(rowOf("a2"));
      vi.mocked(db.asset.findMany).mockResolvedValueOnce(stale as never);
      return Promise.resolve();
    });
  }

  it("refuses a take-out that would note a row it did not write, and writes nothing", async () => {
    store.assets = [asset("a1"), asset("a2")];
    staleReadUnderLock((row) => {
      row.archivedAt = EARLIER;
    });

    await expect(
      bulkTakeAssetsOutOfService({
        ...BULK,
        assetIds: ["a1", "a2"],
        reason: "Broken",
        until: null,
      })
    ).rejects.toMatchObject({ status: 500, shouldBeCaptured: true });
    expect(rowOf("a1").outOfServiceAt).toBeNull();
    expect(store.events).toEqual([]);
    expect(store.notes).toEqual([]);
  });

  it("refuses a put-back that would note a row it did not write, and writes nothing", async () => {
    store.assets = [brokenAsset("a1"), brokenAsset("a2")];
    staleReadUnderLock((row) => {
      row.outOfServiceAt = null;
    });

    await expect(
      bulkPutAssetsBackInService({ ...BULK, assetIds: ["a1", "a2"] })
    ).rejects.toMatchObject({ status: 500, shouldBeCaptured: true });
    expect(rowOf("a1").outOfServiceAt).toEqual(EARLIER);
    expect(store.events).toEqual([]);
    expect(store.notes).toEqual([]);
  });
});

describe("the out-of-service stamp", () => {
  const REQUESTED = new Date("2026-12-03T10:00:00.000Z");
  const LOCK_GRANTED = new Date("2026-12-03T10:00:05.000Z");

  beforeEach(() => {
    // why: the stamp is the clock's time; only Date is faked, so the
    // service's promises still run.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(REQUESTED);
    // The row lock is granted later, after another request let go of it.
    vi.mocked(lockAssetsForArchiveGuard).mockImplementationOnce(() => {
      vi.setSystemTime(LOCK_GRANTED);
      return Promise.resolve();
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is the time the single take-out writes under the lock", async () => {
    store.assets = [asset("a1")];

    const result = await takeAssetOutOfService({
      assetId: "a1",
      organizationId: ORG,
      userId: USER,
      reason: "Broken",
      until: null,
    });

    expect(rowOf("a1").outOfServiceAt).toEqual(LOCK_GRANTED);
    expect(result.asset.outOfServiceAt).toEqual(LOCK_GRANTED);
  });

  it("is the time the bulk take-out writes under the lock", async () => {
    store.assets = [asset("a1"), asset("a2")];

    await bulkTakeAssetsOutOfService({
      ...BULK,
      assetIds: ["a1", "a2"],
      reason: "Broken",
      until: null,
    });

    expect(rowOf("a1").outOfServiceAt).toEqual(LOCK_GRANTED);
    expect(rowOf("a2").outOfServiceAt).toEqual(LOCK_GRANTED);
  });
});

describe("a write that fails part-way", () => {
  /** Makes the transaction's next note write fail, as a dropped connection would. */
  function failTheNoteWrite() {
    vi.mocked(transaction.client.note.createMany).mockRejectedValueOnce(
      new Error("Connection to the database was lost")
    );
  }

  it("rolls a take-out back with its event", async () => {
    store.assets = [asset("a1")];
    failTheNoteWrite();

    await expect(
      takeAssetOutOfService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
        reason: "Broken",
        until: null,
      })
    ).rejects.toMatchObject({
      message: "Something went wrong while taking the asset out of service.",
    });
    expect(rowOf("a1")).toEqual(asset("a1"));
    expect(store.events).toEqual([]);
    expect(store.notes).toEqual([]);
  });

  it("rolls a put-back back with its event", async () => {
    store.assets = [brokenAsset("a1")];
    failTheNoteWrite();

    await expect(
      putAssetBackInService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
      })
    ).rejects.toMatchObject({
      message: "Something went wrong while putting the asset back in service.",
    });
    expect(rowOf("a1")).toEqual(brokenAsset("a1"));
    expect(store.events).toEqual([]);
    expect(store.notes).toEqual([]);
  });
});

describe("the archived refusal is worded for the reader", () => {
  it("tells a member who cannot reinstate to ask an admin", async () => {
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    store.assets = [asset("a1", { title: "Camera", archivedAt: EARLIER })];

    await expect(
      takeAssetOutOfService({
        assetId: "a1",
        organizationId: ORG,
        userId: USER,
        reason: "Broken",
        until: null,
      })
    ).rejects.toMatchObject({
      message: '"Camera" is archived. Ask an admin to reinstate it.',
    });
  });
});
