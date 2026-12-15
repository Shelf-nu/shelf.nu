/**
 * Tests for POST /api/mobile/asset/update-location — the mobile twin of the
 * web asset-overview "Update location" dialog. Asserts observable behavior:
 * the per-placement `quantity` handling for QUANTITY_TRACKED assets (partial
 * placement, pool bound, INDIVIDUAL ignoring it), the no-op short-circuit,
 * and the quantity-aware event meta + note phrasing.
 *
 * @see {@link file://../../../../app/routes/api+/mobile+/asset.update-location.ts}
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// why: the route pre-reads the asset + location and opens an interactive
// transaction; stubbing the client avoids the real Prisma client (no DB in
// unit tests). `$transaction` runs its callback against a tx stub so the
// pivot writes and the in-tx re-read stay observable.
// why: the stock ledger's rows come from real placement reads and have their
// own tests (`consumption-log/stock-ledger.test.ts`, the in-memory
// `asset/service.custody-source.test.ts`); this suite is about placements,
// events and notes.
vi.mock("~/modules/consumption-log/stock-ledger.server", () => ({
  readStockState: vi.fn().mockResolvedValue(null),
  readStockStates: vi.fn().mockResolvedValue(new Map()),
  recordStockChanges: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("~/database/db.server", () => ({
  db: {
    asset: { findUnique: vi.fn() },
    location: { findFirst: vi.fn() },
    // why: the location activity log lines are this route's output under
    // test, asserted from the rows handed to `createMany`.
    locationNote: { createMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

// why: `mobile-auth.server` transitively loads the Supabase admin client and
// the real Prisma client (no DB / env in unit tests). The route only calls
// these three gate functions.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(),
  requireOrganizationAccess: vi.fn(),
  requireMobilePermission: vi.fn(),
}));

// why: the lock helper issues a raw `SELECT ... FOR UPDATE`; the test drives
// the quantity validation through its resolved value instead of a DB.
// why: the archived freeze reads the asset's archive state through the
// database; none of these fixtures are archived (issue #382).
vi.mock("~/utils/org-validation.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/utils/org-validation.server")>()),
  assertAssetsAreNotArchived: vi.fn(),
}));

vi.mock("~/modules/consumption-log/quantity-lock.server", () => ({
  lockAssetForQuantityUpdate: vi.fn(),
}));

// why: side-effect writers with their own suites — the route's observable
// job here is WHAT it hands them (event meta quantity, note phrasing).
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vi.fn(),
}));
// why: `createNote` writes through the real Prisma client. The note's wording
// is the observable output under test, so the writer is stubbed and the content
// asserted from the call.
vi.mock("~/modules/note/service.server", () => ({
  createNote: vi.fn(),
}));

import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { lockAssetForQuantityUpdate } from "~/modules/consumption-log/quantity-lock.server";
import {
  readStockState,
  recordStockChanges,
} from "~/modules/consumption-log/stock-ledger.server";
import { recordEvent } from "~/modules/activity-event/service.server";
import { createNote } from "~/modules/note/service.server";
import { action } from "~/routes/api+/mobile+/asset.update-location";
import { ShelfError } from "~/utils/error";
import { assertAssetsAreNotArchived } from "~/utils/org-validation.server";

/** Shape of the `data()` result the route action returns. */
type DataResult<T> = { data: T; init: ResponseInit | null };

/** Runs the action with a JSON body and unwraps the data() envelope. */
async function callAction(body: unknown) {
  const request = new Request(
    "http://localhost/api/mobile/asset/update-location?orgId=org-1",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
  const result = await action({ request, params: {}, context: {} } as never);
  const { data, init } = result as unknown as DataResult<{
    asset?: { id: string; location: { id: string; name: string } | null };
    placedQuantity?: number;
    error?: { message: string };
  }>;
  return { body: data, status: init?.status ?? 200 };
}

/** Tx stub handed to the `$transaction` callback. */
const tx = {
  assetLocation: {
    // The route reads the placements under the asset lock, so this read is what
    // the collapse events, the primary event and the note are all derived from.
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    create: vi.fn(),
  },
  asset: { findUniqueOrThrow: vi.fn() },
  // The collapse re-homes custody taken from a dropped placement: the route
  // reads the operator custody rows before and after the pivot write and
  // re-points any row whose location no longer holds its units.
  custody: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
  },
  // The custody source read also counts units out on bookings per location;
  // none are out in these tests.
  bookingAsset: { findMany: vi.fn() },
};

/**
 * A QUANTITY_TRACKED asset with 10 units, all placed at Storage. Individual
 * tests override the pieces their branch exercises.
 */
function qtyAsset(overrides: Record<string, unknown> = {}) {
  return {
    id: "asset-1",
    title: "Cords",
    type: "QUANTITY_TRACKED",
    quantity: 10,
    unitOfMeasure: "pcs",
    assetLocations: [
      {
        quantity: 10,
        location: { id: "loc-storage", name: "Storage" },
      },
    ],
    assetKits: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMobileAuth).mockResolvedValue({
    user: {
      id: "user-1",
      firstName: "Carla",
      lastName: "Tester",
      displayName: null,
    },
  } as never);
  vi.mocked(requireOrganizationAccess).mockResolvedValue("org-1");
  vi.mocked(requireMobilePermission).mockResolvedValue(undefined as never);

  // why: cast — the route selects narrow shapes, not full rows.
  vi.mocked(db.asset.findUnique).mockResolvedValue(qtyAsset() as never);
  vi.mocked(db.location.findFirst).mockResolvedValue({
    id: "loc-van",
    name: "Van",
  } as never);
  vi.mocked(db.$transaction).mockImplementation((async (cb: never) =>
    (cb as (t: typeof tx) => Promise<unknown>)(tx)) as never);
  vi.mocked(lockAssetForQuantityUpdate).mockResolvedValue(qtyAsset() as never);
  // Default locked read: the standard fixture's single placement. Tests that
  // seed a different set of placements override this alongside `db.asset.findUnique`,
  // because the route derives the collapse events, the primary event and the
  // note from THIS read rather than from the pre-transaction one.
  tx.assetLocation.findMany.mockResolvedValue(qtyAsset().assetLocations);
  // No custody out by default, so the re-home has nothing to move.
  tx.custody.findMany.mockResolvedValue([]);
  tx.bookingAsset.findMany.mockResolvedValue([]);
  tx.custody.findFirst.mockResolvedValue(null);
  tx.asset.findUniqueOrThrow.mockResolvedValue({
    id: "asset-1",
    title: "Cords",
    assetLocations: [{ location: { id: "loc-van", name: "Van" } }],
  });
});

describe("POST /api/mobile/asset/update-location", () => {
  it("takes custody from the collapsed placement along to the new location", async () => {
    // Read order under the lock: the route's own placements read, then the
    // custody sources before the write, then after it.
    tx.assetLocation.findMany
      .mockResolvedValueOnce(qtyAsset().assetLocations)
      .mockResolvedValueOnce([{ locationId: "loc-storage", quantity: 10 }])
      .mockResolvedValueOnce([{ locationId: "loc-van", quantity: 10 }]);
    tx.custody.findMany.mockResolvedValue([
      {
        id: "custody-1",
        teamMemberId: "tm-1",
        locationId: "loc-storage",
        quantity: 3,
        createdAt: new Date("2026-09-01T00:00:00.000Z"),
      },
    ]);

    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
    });

    expect(status).toBe(200);
    expect(tx.custody.update).toHaveBeenCalledWith({
      where: { id: "custody-1" },
      data: { locationId: "loc-van", sourceUnknown: false },
    });
  });

  it("places a partial quantity and reports it back", async () => {
    const { body, status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 4,
    });

    expect(status).toBe(200);
    expect(body.placedQuantity).toBe(4);
    expect(body.asset?.location).toEqual({ id: "loc-van", name: "Van" });
    expect(tx.assetLocation.create).toHaveBeenCalledWith({
      data: {
        assetId: "asset-1",
        locationId: "loc-van",
        organizationId: "org-1",
        quantity: 4,
      },
    });
    // The replace clears manual rows only — kit-driven rows are the kit
    // flow's to manage.
    expect(tx.assetLocation.deleteMany).toHaveBeenCalledWith({
      where: { assetId: "asset-1", assetKitId: null },
    });
  });

  it("hands the stock ledger the pool's stock from before the collapse", async () => {
    const before = {
      total: 10,
      placed: new Map([["loc-store", 10]]),
      ledgerStartedAt: null,
    };
    vi.mocked(readStockState).mockResolvedValueOnce(before);

    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 4,
    });

    expect(status).toBe(200);
    expect(readStockState).toHaveBeenCalledWith(tx, {
      assetId: "asset-1",
      organizationId: "org-1",
    });
    // Read before the collapse, recorded after it: the ledger diffs the two.
    expect(vi.mocked(readStockState).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(tx.assetLocation.deleteMany).mock.invocationCallOrder[0]
    );
    expect(recordStockChanges).toHaveBeenCalledWith(tx, {
      organizationId: "org-1",
      userId: expect.any(String),
      changes: [{ assetId: "asset-1", before }],
    });
    expect(
      vi.mocked(recordStockChanges).mock.invocationCallOrder[0]
    ).toBeGreaterThan(
      vi.mocked(tx.assetLocation.create).mock.invocationCallOrder[0]
    );
  });

  it("records the placed quantity on the event and in the note", async () => {
    await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 4,
    });

    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ASSET_LOCATION_CHANGED",
        fromValue: "loc-storage",
        toValue: "loc-van",
        meta: { quantity: 4 },
      }),
      tx
    );
    expect(createNote).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("moved 4 pcs from"),
      })
    );
  });

  it("places the full pool when quantity is omitted", async () => {
    const { body, status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
    });

    expect(status).toBe(200);
    expect(body.placedQuantity).toBe(10);
    expect(tx.assetLocation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ quantity: 10 }),
    });
  });

  it("refuses an archived asset even when the request changes nothing (issue #382)", async () => {
    // Already at the requested location with the same quantity: without the
    // early check the no-op short-circuit would answer success for an asset
    // every other request is refused on.
    // why: the guard reports the asset archived.
    vi.mocked(assertAssetsAreNotArchived).mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        title: "Asset is archived",
        message: "Archived assets are read-only.",
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      })
    );

    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
    });

    expect(status).toBe(400);
    expect(assertAssetsAreNotArchived).toHaveBeenCalledWith({
      assetIds: ["asset-1"],
      organizationId: "org-1",
    });
    expect(tx.assetLocation.create).not.toHaveBeenCalled();
  });

  it("re-checks under the row lock for an archive that lands mid-request (issue #382)", async () => {
    // why: the early read finds the asset active; the locked read inside the
    // write transaction finds it archived.
    vi.mocked(assertAssetsAreNotArchived)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new ShelfError({
          cause: null,
          title: "Asset is archived",
          message: "Archived assets are read-only.",
          label: "Assets",
          status: 400,
          shouldBeCaptured: false,
        })
      );

    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
    });

    expect(status).toBe(400);
    expect(assertAssetsAreNotArchived).toHaveBeenLastCalledWith(
      { assetIds: ["asset-1"], organizationId: "org-1" },
      expect.anything()
    );
    expect(tx.assetLocation.create).not.toHaveBeenCalled();
  });

  it("rejects a quantity above the asset's total pool", async () => {
    const { body, status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 11,
    });

    expect(status).toBe(400);
    expect(body.error?.message).toContain("Requested 11");
    expect(tx.assetLocation.create).not.toHaveBeenCalled();
  });

  it("rejects a non-positive quantity via the body schema", async () => {
    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 0,
    });

    expect(status).toBe(400);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("ignores quantity for INDIVIDUAL assets (placement is always 1)", async () => {
    const individual = qtyAsset({
      type: "INDIVIDUAL",
      quantity: null,
      unitOfMeasure: null,
    });
    vi.mocked(db.asset.findUnique).mockResolvedValue(individual as never);
    vi.mocked(lockAssetForQuantityUpdate).mockResolvedValue(
      individual as never
    );

    const { body, status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 4,
    });

    expect(status).toBe(200);
    expect(body.placedQuantity).toBe(1);
    expect(tx.assetLocation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ quantity: 1 }),
    });
    // INDIVIDUAL keeps the original phrasing — no unit count.
    expect(createNote).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("updated the location from"),
      })
    );
  });

  it("short-circuits when location and quantity are both unchanged", async () => {
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-storage",
      name: "Storage",
    } as never);

    const { body, status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
      quantity: 10,
    });

    expect(status).toBe(200);
    expect(body.asset?.location).toEqual({
      id: "loc-storage",
      name: "Storage",
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("re-places at the same location when the quantity differs", async () => {
    tx.asset.findUniqueOrThrow.mockResolvedValue({
      id: "asset-1",
      title: "Cords",
      assetLocations: [{ location: { id: "loc-storage", name: "Storage" } }],
    });
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-storage",
      name: "Storage",
    } as never);

    const { body, status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
      quantity: 6,
    });

    expect(status).toBe(200);
    expect(body.placedQuantity).toBe(6);
    expect(tx.assetLocation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ quantity: 6 }),
    });
  });

  it("still writes through when a multi-placement collapses (the app warns first)", async () => {
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({
        assetLocations: [
          { quantity: 6, location: { id: "loc-storage", name: "Storage" } },
          { quantity: 4, location: { id: "loc-van", name: "Van" } },
        ],
      }) as never
    );
    tx.assetLocation.findMany.mockResolvedValue([
      { quantity: 6, location: { id: "loc-storage", name: "Storage" } },
      { quantity: 4, location: { id: "loc-van", name: "Van" } },
    ]);
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-storage",
      name: "Storage",
    } as never);

    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
      quantity: 6,
    });

    // Same primary location + same row quantity, but a second placement
    // exists — the replace is a real change (it collapses the other row).
    expect(status).toBe(200);
    expect(db.$transaction).toHaveBeenCalled();
  });

  it("records the placement it collapsed, not just the one it kept", async () => {
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({
        assetLocations: [
          { quantity: 6, location: { id: "loc-storage", name: "Storage" } },
          { quantity: 4, location: { id: "loc-van", name: "Van" } },
        ],
      }) as never
    );
    tx.assetLocation.findMany.mockResolvedValue([
      { quantity: 6, location: { id: "loc-storage", name: "Storage" } },
      { quantity: 4, location: { id: "loc-van", name: "Van" } },
    ]);
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-storage",
      name: "Storage",
    } as never);

    await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
      quantity: 6,
    });

    // The Van row is deleted by the pivot replace. Without its own event the
    // asset silently stops being at the Van while reports still show it there.
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ASSET_LOCATION_CHANGED",
        assetId: "asset-1",
        fromValue: "loc-van",
        toValue: null,
      }),
      expect.anything()
    );
  });

  it("describes the placements it found under the lock, not the ones it read first", async () => {
    // The pre-transaction read is stale by the time the lock is held: a
    // concurrent request can have collapsed a placement already. Recording
    // removals from the stale set would invent events for rows that no longer
    // exist and name a primary that has since changed.
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({
        assetLocations: [
          { quantity: 6, location: { id: "loc-storage", name: "Storage" } },
          { quantity: 4, location: { id: "loc-van", name: "Van" } },
        ],
      }) as never
    );
    // Under the lock, the Van row is already gone.
    tx.assetLocation.findMany.mockResolvedValue([
      { quantity: 6, location: { id: "loc-storage", name: "Storage" } },
    ]);
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-van",
      name: "Van",
    } as never);

    await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 6,
    });

    const removals = vi
      .mocked(recordEvent)
      .mock.calls.filter((c: any) => c[0]?.toValue === null);
    expect(
      removals,
      "the Van row was already collapsed, so nothing may claim to remove it"
    ).toHaveLength(0);
  });

  it("places the full pool when quantity is omitted at the current location", async () => {
    // 4 of 10 units are placed at Storage and the caller asks for Storage with
    // no quantity, which means the whole pool. Reading the omission as
    // "unchanged" short-circuits and leaves 4 placed.
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({
        assetLocations: [
          { quantity: 4, location: { id: "loc-storage", name: "Storage" } },
        ],
      }) as never
    );
    tx.assetLocation.findMany.mockResolvedValue([
      { quantity: 4, location: { id: "loc-storage", name: "Storage" } },
    ]);
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-storage",
      name: "Storage",
    } as never);

    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
    });

    expect(status).toBe(200);
    expect(
      db.$transaction,
      "the placement must be rewritten to 10"
    ).toHaveBeenCalled();
    expect(tx.assetLocation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ quantity: 10 }),
      })
    );
  });

  it("describes a same-location edit as a quantity change, not a move", async () => {
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({
        assetLocations: [
          { quantity: 4, location: { id: "loc-storage", name: "Storage" } },
        ],
      }) as never
    );
    tx.assetLocation.findMany.mockResolvedValue([
      { quantity: 4, location: { id: "loc-storage", name: "Storage" } },
    ]);
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-storage",
      name: "Storage",
    } as never);
    tx.asset.findUniqueOrThrow.mockResolvedValue({
      id: "asset-1",
      title: "Cords",
      assetLocations: [{ location: { id: "loc-storage", name: "Storage" } }],
    });

    await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
      quantity: 6,
    });

    const note = vi.mocked(createNote).mock.calls[0][0].content as string;
    expect(
      note,
      "nothing moved, so the note must not describe a journey"
    ).not.toMatch(/moved .* from .* to /);
    expect(note).toContain("changed the quantity");
  });
});

describe("multi-placed pool without a quantity", () => {
  /** 6 units at Storage and 4 at the Van, as read before and under the lock. */
  const twoPlacements = [
    { quantity: 6, location: { id: "loc-storage", name: "Storage" } },
    { quantity: 4, location: { id: "loc-van", name: "Van" } },
  ];

  it("refuses to merge every placement into one location", async () => {
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({ assetLocations: twoPlacements }) as never
    );

    const { body, status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
    });

    expect(status).toBe(400);
    expect(body.error?.message).toContain("placed at 2 locations");
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.assetLocation.deleteMany).not.toHaveBeenCalled();
    expect(createNote).not.toHaveBeenCalled();
  });

  it("reports an unknown location before the placement refusal", async () => {
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({ assetLocations: twoPlacements }) as never
    );
    vi.mocked(db.location.findFirst).mockResolvedValue(null);

    const { body, status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-elsewhere",
    });

    expect(status).toBe(404);
    expect(body.error?.message).toBe("Location not found");
  });

  it("re-checks under the lock for a placement added mid-request", async () => {
    // One placement when the request is read, two once the asset is locked.
    tx.assetLocation.findMany.mockResolvedValue(twoPlacements);

    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
    });

    expect(status).toBe(400);
    expect(tx.assetLocation.deleteMany).not.toHaveBeenCalled();
    expect(tx.assetLocation.create).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("merges them when the request names the units to place", async () => {
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({ assetLocations: twoPlacements }) as never
    );
    tx.assetLocation.findMany.mockResolvedValue(twoPlacements);

    const { status } = await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 10,
    });

    expect(status).toBe(200);
    expect(tx.assetLocation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ locationId: "loc-van", quantity: 10 }),
    });
  });
});

describe("location activity log", () => {
  const actor =
    '{% link to="/settings/team/users/user-1" text="Carla Tester" /%}';
  const cords = '{% link to="/assets/asset-1" text="Cords" /%}';
  const storage = '{% link to="/locations/loc-storage" text="Storage" /%}';
  const van = '{% link to="/locations/loc-van" text="Van" /%}';

  /** Every LocationNote row the action wrote, in write order. */
  function locationNoteRows() {
    return vi
      .mocked(db.locationNote.createMany)
      .mock.calls.flatMap(([args]) => args?.data ?? []);
  }

  /** Builds the row the route hands to `createMany`. */
  const row = (locationId: string, content: string) => ({
    locationId,
    type: "UPDATE",
    userId: "user-1",
    content,
  });

  /** Seeds the asset's manual placements, as read under the lock. */
  function placedAt(rows: Array<[string, string, number]>) {
    const placements = rows.map(([id, name, quantity]) => ({
      quantity,
      location: { id, name },
    }));
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({ assetLocations: placements }) as never
    );
    tx.assetLocation.findMany.mockResolvedValue(placements);
  }

  it("names the units that moved and the units left unplaced", async () => {
    // 10 at Storage, 4 placed at the Van: 4 moved, 6 are now unplaced.
    await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 4,
    });

    expect(locationNoteRows()).toEqual([
      row(
        "loc-van",
        `${actor} added 4 pcs of ${cords} to ${van}. Moved from ${storage}.`
      ),
      row(
        "loc-storage",
        `${actor} removed 4 pcs of ${cords} from ${storage}. Moved to ${van}.`
      ),
      row("loc-storage", `${actor} removed 6 pcs of ${cords} from ${storage}.`),
    ]);
  });

  it("leaves a location out when its amount does not change", async () => {
    // 6 at Storage and 4 at the Van; 4 placed at the Van. The Van keeps its 4.
    placedAt([
      ["loc-storage", "Storage", 6],
      ["loc-van", "Van", 4],
    ]);

    await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 4,
    });

    expect(locationNoteRows()).toEqual([
      row("loc-storage", `${actor} removed 6 pcs of ${cords} from ${storage}.`),
    ]);
  });

  it("takes the units added to a location from the unplaced pool", async () => {
    // Only 4 at the Van; the full pool of 10 is placed there.
    placedAt([["loc-van", "Van", 4]]);

    await callAction({ assetId: "asset-1", locationId: "loc-van" });

    expect(locationNoteRows()).toEqual([
      row("loc-van", `${actor} added 6 pcs of ${cords} to ${van}.`),
    ]);
  });

  it("reads the placements oldest first, so the result does not depend on row order", async () => {
    await callAction({ assetId: "asset-1", locationId: "loc-van" });

    expect(tx.assetLocation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    );
  });

  it("logs a removal on every placement the replace collapsed", async () => {
    const placements = [
      { quantity: 6, location: { id: "loc-storage", name: "Storage" } },
      { quantity: 4, location: { id: "loc-van", name: "Van" } },
    ];
    vi.mocked(db.asset.findUnique).mockResolvedValue(
      qtyAsset({ assetLocations: placements }) as never
    );
    tx.assetLocation.findMany.mockResolvedValue(placements);
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-storage",
      name: "Storage",
    } as never);

    await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
      quantity: 6,
    });

    expect(locationNoteRows()).toEqual([
      {
        locationId: "loc-van",
        type: "UPDATE",
        userId: "user-1",
        content: `${actor} removed 4 pcs of ${cords} from ${van}.`,
      },
    ]);
  });

  it("does not log a removal from the location the asset is moved to", async () => {
    // 6 at Storage and 4 at the Van; the full pool of 10 goes to the Van.
    placedAt([
      ["loc-storage", "Storage", 6],
      ["loc-van", "Van", 4],
    ]);

    await callAction({
      assetId: "asset-1",
      locationId: "loc-van",
      quantity: 10,
    });

    expect(locationNoteRows()).toEqual([
      row(
        "loc-van",
        `${actor} added 6 pcs of ${cords} to ${van}. Moved from ${storage}.`
      ),
      row(
        "loc-storage",
        `${actor} removed 6 pcs of ${cords} from ${storage}. Moved to ${van}.`
      ),
    ]);
  });

  it("writes nothing when the request moves nothing", async () => {
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-storage",
      name: "Storage",
    } as never);

    await callAction({
      assetId: "asset-1",
      locationId: "loc-storage",
      quantity: 10,
    });

    expect(locationNoteRows()).toEqual([]);
  });
});
