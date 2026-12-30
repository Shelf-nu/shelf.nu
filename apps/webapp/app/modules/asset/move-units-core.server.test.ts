/**
 * Behaviour tests for the transaction-scoped placement move core, run against
 * an in-memory stand-in for the rows it reads and writes.
 *
 * The assertions are about the manual placement rows the move leaves, the
 * activity events it records and what it returns, not about which Prisma
 * calls were made.
 *
 * @see {@link file://./move-units-core.server.ts}
 */

/* eslint-disable @typescript-eslint/require-await -- the in-memory stand-in mirrors Prisma's promise-returning delegates without awaiting anything itself */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordEvents } from "~/modules/activity-event/service.server";
import { ShelfError } from "~/utils/error";
import {
  loadCustodySources,
  rehomeCustodyForPlacementChange,
} from "./custody-source.server";
import type { LoosePlacementMove } from "./move-units-core.server";
import { moveLoosePlacementUnitsInTx } from "./move-units-core.server";

// why: activity events are asserted through the mock, not stored.
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvents: vi.fn().mockResolvedValue(undefined),
}));

// why: the custody re-home rules have their own tests
// (`custody-source.server.test.ts`, `service.custody-source.test.ts`); these
// tests are about the placement rows and events, and only check the re-home
// is handed the state read before the writes.
vi.mock("./custody-source.server", () => ({
  loadCustodySources: vi.fn(),
  rehomeCustodyForPlacementChange: vi.fn(),
}));

type PlacementRow = {
  id: string;
  assetId: string;
  locationId: string;
  quantity: number;
  assetKitId: string | null;
  organizationId: string;
};

/** Rows of the in-memory stand-in, reset before each test. */
const state: {
  asset: {
    id: string;
    organizationId: string;
    type: "QUANTITY_TRACKED";
    quantity: number;
    unitOfMeasure: string;
  };
  placements: PlacementRow[];
  nextId: number;
} = {
  asset: {
    id: "asset-1",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED",
    quantity: 10,
    unitOfMeasure: "boxes",
  },
  placements: [],
  nextId: 1,
};

const locations = [
  { id: "loc-storage", name: "Storage", organizationId: "org-1" },
  { id: "loc-studio", name: "Studio", organizationId: "org-1" },
];

/** Matches the equality filters the core uses (`assetKitId: null` included). */
function matches(row: PlacementRow, where: Partial<PlacementRow>) {
  return Object.entries(where).every(
    ([key, value]) => row[key as keyof PlacementRow] === value
  );
}

/** The slice of the transaction client the core reads and writes through. */
const tx = {
  asset: {
    findFirst: async ({
      where,
    }: {
      where: { id: string; organizationId: string };
    }) =>
      state.asset.id === where.id &&
      state.asset.organizationId === where.organizationId
        ? { ...state.asset }
        : null,
  },
  location: {
    findFirst: async ({
      where,
    }: {
      where: { id: string; organizationId: string };
    }) =>
      locations.find(
        (l) => l.id === where.id && l.organizationId === where.organizationId
      ) ?? null,
  },
  assetLocation: {
    findFirst: async ({ where }: { where: Partial<PlacementRow> }) => {
      const row = state.placements.find((r) => matches(r, where));
      return row ? { id: row.id, quantity: row.quantity } : null;
    },
    aggregate: async ({ where }: { where: Partial<PlacementRow> }) => ({
      _sum: {
        quantity: state.placements
          .filter((r) => matches(r, where))
          .reduce((total, r) => total + r.quantity, 0),
      },
    }),
    create: async ({
      data,
    }: {
      data: Omit<PlacementRow, "id" | "assetKitId">;
    }) => {
      const row = { ...data, assetKitId: null, id: `al-${state.nextId++}` };
      state.placements.push(row);
      return row;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: string };
      data: { quantity: number };
    }) => {
      const row = state.placements.find((r) => r.id === where.id)!;
      row.quantity = data.quantity;
      return row;
    },
    delete: async ({ where }: { where: { id: string } }) => {
      state.placements = state.placements.filter((r) => r.id !== where.id);
      return {};
    },
  },
};

/** The stand-in as the core's parameter type; it implements only what is used. */
const txClient = tx as unknown as Parameters<
  typeof moveLoosePlacementUnitsInTx
>[0];

/** Manual placement quantities by location, for assertions. */
function placedAt() {
  return Object.fromEntries(
    state.placements.map((r) => [r.locationId, r.quantity])
  );
}

function place(locationId: string, quantity: number) {
  state.placements.push({
    id: `al-${state.nextId++}`,
    assetId: "asset-1",
    locationId,
    quantity,
    assetKitId: null,
    organizationId: "org-1",
  });
}

const baseMove: LoosePlacementMove = {
  assetId: "asset-1",
  organizationId: "org-1",
  userId: "user-1",
  fromLocationId: "loc-storage",
  toLocationId: "loc-studio",
  quantity: 3,
  moveCorrelationId: "move-1",
};

const custodyBefore = { marker: "custody-before" };
const rehomeResult = { moves: [], multiSource: false };

beforeEach(() => {
  vi.clearAllMocks();
  state.asset.quantity = 10;
  state.placements = [];
  state.nextId = 1;
  vi.mocked(loadCustodySources).mockResolvedValue(
    custodyBefore as unknown as Awaited<ReturnType<typeof loadCustodySources>>
  );
  vi.mocked(rehomeCustodyForPlacementChange).mockResolvedValue(rehomeResult);
});

/** The events handed to the one `recordEvents` call, with their meta as a record. */
function recordedEvents() {
  expect(recordEvents).toHaveBeenCalledTimes(1);
  return vi.mocked(recordEvents).mock.calls[0][0].map((event) => ({
    ...event,
    meta: event.meta as Record<string, unknown> | undefined,
  }));
}

describe("moveLoosePlacementUnitsInTx: location to location", () => {
  it("decrements the source and adds to an existing destination row", async () => {
    place("loc-storage", 6);
    place("loc-studio", 4);

    const result = await moveLoosePlacementUnitsInTx(txClient, baseMove, {
      capToAvailable: false,
    });

    expect(placedAt()).toEqual({ "loc-storage": 3, "loc-studio": 7 });
    expect(result).toEqual({
      moved: 3,
      fromQuantity: 3,
      toQuantity: 7,
      sourceRowDeleted: false,
      rehome: rehomeResult,
    });
  });

  it("removes a drained source row and creates the destination row", async () => {
    place("loc-storage", 3);

    const result = await moveLoosePlacementUnitsInTx(txClient, baseMove, {
      capToAvailable: false,
    });

    expect(placedAt()).toEqual({ "loc-studio": 3 });
    expect(result.sourceRowDeleted).toBe(true);
    expect(result.fromQuantity).toBe(0);
  });

  it("records paired from and to events sharing the given correlation id", async () => {
    place("loc-storage", 6);

    await moveLoosePlacementUnitsInTx(txClient, baseMove, {
      capToAvailable: false,
    });

    const events = recordedEvents();
    expect(
      events.map((e) => [e.action, e.locationId, e.meta?.side, e.meta])
    ).toEqual([
      [
        "ASSET_LOCATION_CHANGED",
        "loc-storage",
        "from",
        {
          quantity: 3,
          moveCorrelationId: "move-1",
          side: "from",
          locationId: "loc-storage",
        },
      ],
      [
        "ASSET_LOCATION_CHANGED",
        "loc-studio",
        "to",
        {
          quantity: 3,
          moveCorrelationId: "move-1",
          side: "to",
          locationId: "loc-studio",
        },
      ],
    ]);
  });

  it("hands the re-home the custody read before the writes and the destination", async () => {
    place("loc-storage", 6);

    await moveLoosePlacementUnitsInTx(txClient, baseMove, {
      capToAvailable: false,
    });

    expect(rehomeCustodyForPlacementChange).toHaveBeenCalledWith(txClient, {
      assetId: "asset-1",
      organizationId: "org-1",
      total: 10,
      before: custodyBefore,
      destinationLocationId: "loc-studio",
    });
  });

  it("refuses an over-move with the source's available units when not capped", async () => {
    place("loc-storage", 2);

    const error = await moveLoosePlacementUnitsInTx(txClient, baseMove, {
      capToAvailable: false,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect((error as ShelfError).status).toBe(400);
    expect((error as ShelfError).message).toBe(
      "Only 2 boxes available at Storage."
    );
    expect(placedAt()).toEqual({ "loc-storage": 2 });
  });

  it("refuses a source with no manual placement when not capped", async () => {
    const error = await moveLoosePlacementUnitsInTx(txClient, baseMove, {
      capToAvailable: false,
    }).catch((e: unknown) => e);

    expect((error as ShelfError).status).toBe(400);
    expect((error as ShelfError).message).toBe(
      "Asset is not placed at the source location."
    );
  });

  it("moves only what the source holds when capped", async () => {
    place("loc-storage", 2);

    const result = await moveLoosePlacementUnitsInTx(
      txClient,
      { ...baseMove, quantity: 5 },
      { capToAvailable: true }
    );

    expect(result.moved).toBe(2);
    expect(placedAt()).toEqual({ "loc-studio": 2 });
    expect(recordedEvents().map((e) => e.meta?.quantity)).toEqual([2, 2]);
  });

  it("moves nothing and records nothing when capped and the source is empty", async () => {
    place("loc-studio", 4);

    const result = await moveLoosePlacementUnitsInTx(txClient, baseMove, {
      capToAvailable: true,
    });

    expect(result.moved).toBe(0);
    expect(result.toQuantity).toBe(4);
    expect(placedAt()).toEqual({ "loc-studio": 4 });
    expect(recordEvents).not.toHaveBeenCalled();
  });
});

describe("moveLoosePlacementUnitsInTx: Unplaced to location", () => {
  const fromUnplaced = { ...baseMove, fromLocationId: null };

  it("creates the destination row from the unplaced units", async () => {
    place("loc-storage", 5);

    const result = await moveLoosePlacementUnitsInTx(txClient, fromUnplaced, {
      capToAvailable: false,
    });

    expect(placedAt()).toEqual({ "loc-storage": 5, "loc-studio": 3 });
    expect(result).toEqual({
      moved: 3,
      fromQuantity: null,
      toQuantity: 3,
      sourceRowDeleted: false,
      rehome: rehomeResult,
    });
  });

  it("records only the to-side event", async () => {
    await moveLoosePlacementUnitsInTx(txClient, fromUnplaced, {
      capToAvailable: false,
    });

    const events = recordedEvents();
    expect(events).toHaveLength(1);
    expect(events[0].locationId).toBe("loc-studio");
    expect(events[0].meta).toEqual({
      quantity: 3,
      moveCorrelationId: "move-1",
      side: "to",
      locationId: "loc-studio",
      placeUnplaced: true,
    });
  });

  it("moves only the unplaced units when capped (3 unplaced, 5 asked)", async () => {
    place("loc-storage", 7);

    const result = await moveLoosePlacementUnitsInTx(
      txClient,
      { ...fromUnplaced, quantity: 5 },
      { capToAvailable: true }
    );

    expect(result.moved).toBe(3);
    expect(placedAt()).toEqual({ "loc-storage": 7, "loc-studio": 3 });
  });

  it("refuses more than the unplaced units when not capped", async () => {
    place("loc-storage", 8);

    const error = await moveLoosePlacementUnitsInTx(txClient, fromUnplaced, {
      capToAvailable: false,
    }).catch((e: unknown) => e);

    expect((error as ShelfError).status).toBe(400);
    expect((error as ShelfError).message).toBe("Only 2 boxes unplaced.");
    expect(placedAt()).toEqual({ "loc-storage": 8 });
  });
});
