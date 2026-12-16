/**
 * Per-source capacity, competing holds, free units over a window and
 * physical units on hand now, against an in-memory transaction.
 *
 * The fake stores real rows per table and applies the filter shapes the
 * readers send (equality, `null`, `{ in }`, `{ not }`, `{ gt }`, `{ lt }`,
 * `OR` / `AND`, and the `booking` / `asset` relations), so a draft, a
 * terminal booking or another workspace's row is filtered the way the real
 * query filters it. CI has no database for unit tests.
 *
 * @see {@link file://./capacity.server.ts}
 */

import { describe, expect, it, vi } from "vitest";

import {
  computeFreeBySource,
  computeFreeBySourceForPools,
  loadCompetingHolds,
  loadCompetingHoldsByPool,
  loadPhysicalNow,
  loadPoolSources,
  loadSourceCapacity,
  type CapacityTx,
} from "./capacity.server";

// why: the readers only use the transaction they are handed; importing the
// real root client (pulled in by the units-out reader) would open a connection.
vi.mock("~/database/db.server", () => ({ db: {} }));

const ORG = "org-1";
const OTHER_ORG = "org-2";
const POOL = "pool-1";

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

type Tables = {
  assets: Row[];
  placements: Row[];
  custody: Row[];
  bookings: Row[];
  slices: Row[];
  sources: Row[];
  logs: Row[];
};

/** True when a stored value satisfies one filter condition. */
function matchesValue(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (typeof cond !== "object" || cond instanceof Date) return value === cond;
  const c = cond as Record<string, unknown>;
  if ("in" in c) return (c.in as unknown[]).includes(value);
  if ("not" in c) {
    return c.not === null ? value != null : value !== c.not;
  }
  if ("gt" in c) return (value as number | Date) > (c.gt as number | Date);
  if ("lt" in c) return (value as number | Date) < (c.lt as number | Date);
  return false;
}

/** Builds an in-memory transaction over the tables the readers use. */
function fakeTx(seed: Partial<Tables>) {
  const t: Tables = {
    assets: [],
    placements: [],
    custody: [],
    bookings: [],
    slices: [],
    sources: [],
    logs: [],
    ...seed,
  };
  const relation = (row: Row, key: string): Row | undefined => {
    if (key === "booking")
      return t.bookings.find((b) => b.id === row.bookingId);
    if (key === "asset") return t.assets.find((a) => a.id === row.assetId);
    return undefined;
  };
  const matches = (row: Row, where: Where | undefined): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, cond]) => {
      if (key === "OR") return (cond as Where[]).some((w) => matches(row, w));
      if (key === "AND") return (cond as Where[]).every((w) => matches(row, w));
      if (key === "booking" || key === "asset") {
        const related = relation(row, key);
        return related !== undefined && matches(related, cond as Where);
      }
      return matchesValue(row[key], cond);
    });
  };
  const withBooking = (row: Row) => ({
    ...row,
    booking: relation(row, "booking"),
  });
  const find = (rows: Row[], map: (r: Row) => Row = (r) => r) =>
    vi.fn((args: { where?: Where }) =>
      Promise.resolve(rows.filter((r) => matches(r, args.where)).map(map))
    );

  return {
    asset: { findMany: find(t.assets) },
    assetLocation: { findMany: find(t.placements) },
    custody: {
      groupBy: vi.fn((args: { by: string[]; where?: Where }) => {
        const groups = new Map<string, Row & { _sum: { quantity: number } }>();
        for (const row of t.custody.filter((r) => matches(r, args.where))) {
          const id = args.by.map((k) => String(row[k] ?? null)).join("|");
          const group = groups.get(id) ?? {
            ...Object.fromEntries(args.by.map((k) => [k, row[k] ?? null])),
            _sum: { quantity: 0 },
          };
          group._sum.quantity += row.quantity as number;
          groups.set(id, group);
        }
        return Promise.resolve([...groups.values()]);
      }),
    },
    bookingAsset: { findMany: find(t.slices, withBooking) },
    bookingAssetSource: { findMany: find(t.sources) },
    consumptionLog: { findMany: find(t.logs) },
  };
}

/** Casts the fake to the reader's client type. */
function asTx(tx: ReturnType<typeof fakeTx>): CapacityTx {
  return tx as unknown as CapacityTx;
}

/** A booking row. */
function booking(
  id: string,
  status: string,
  from: string,
  to: string,
  organizationId = ORG
): Row {
  return {
    id,
    status,
    organizationId,
    from: new Date(from),
    to: new Date(to),
    createdAt: new Date("2025-12-01"),
  };
}

/** A slice row; converted AUTO standalone unless overridden. */
function slice(id: string, bookingId: string, over: Row = {}): Row {
  return {
    id,
    bookingId,
    assetId: POOL,
    quantity: 0,
    assetKitId: null,
    sourceKitId: null,
    sourceLocationId: null,
    sourceAllocation: "AUTO",
    checkedOutQuantity: 0,
    ...over,
  };
}

/** A source row. */
function row(
  bookingAssetId: string,
  kind: string,
  locationId: string | null,
  counters: { quantity: number; out?: number; released?: number },
  organizationId = ORG
): Row {
  return {
    id: `${bookingAssetId}-${kind}-${locationId ?? ""}`,
    organizationId,
    bookingAssetId,
    kind,
    locationId,
    quantity: counters.quantity,
    outQuantity: counters.out ?? 0,
    releasedQuantity: counters.released ?? 0,
    dispatchedTotal: counters.out ?? 0,
  };
}

/** A pool of `quantity` units with manual placements, oldest first. */
function pool(quantity: number, placements: Array<[string, number]>) {
  return {
    assets: [{ id: POOL, organizationId: ORG, quantity }],
    placements: placements.map(([locationId, q], i) => ({
      id: `pl-${i}`,
      assetId: POOL,
      organizationId: ORG,
      locationId,
      quantity: q,
      assetKitId: null,
    })),
  };
}

const WINDOW = {
  from: new Date("2026-01-10T00:00:00Z"),
  to: new Date("2026-01-20T00:00:00Z"),
};

describe("loadSourceCapacity", () => {
  it("is placed minus custody taken from each source, kit units left out", async () => {
    const base = pool(20, [
      ["loc-a", 8],
      ["loc-b", 5],
    ]);
    const tx = fakeTx({
      ...base,
      placements: [
        ...base.placements,
        // A kit-driven placement is the kit's, not a manual source.
        {
          id: "pl-kit",
          assetId: POOL,
          organizationId: ORG,
          locationId: "loc-a",
          quantity: 4,
          assetKitId: "ak-1",
        },
      ],
      custody: [
        {
          assetId: POOL,
          locationId: "loc-a",
          sourceUnknown: false,
          kitCustodyId: null,
          quantity: 2,
        },
        {
          assetId: POOL,
          locationId: null,
          sourceUnknown: false,
          kitCustodyId: null,
          quantity: 1,
        },
        // Unrecorded source and kit-inherited custody count against no source.
        {
          assetId: POOL,
          locationId: null,
          sourceUnknown: true,
          kitCustodyId: null,
          quantity: 3,
        },
        {
          assetId: POOL,
          locationId: null,
          sourceUnknown: false,
          kitCustodyId: "kc-1",
          quantity: 4,
        },
      ],
    });

    const capacity = await loadSourceCapacity(asTx(tx), {
      organizationId: ORG,
      assetIds: [POOL],
    });

    expect(capacity.get(POOL)).toEqual(
      new Map([
        ["UNPLACED:", 20 - 13 - 1],
        ["LOCATION:loc-a", 6],
        ["LOCATION:loc-b", 5],
      ])
    );
  });

  it("leaves out a pool from another workspace", async () => {
    const tx = fakeTx({
      assets: [{ id: POOL, organizationId: OTHER_ORG, quantity: 5 }],
    });

    const capacity = await loadSourceCapacity(asTx(tx), {
      organizationId: ORG,
      assetIds: [POOL],
    });

    expect(capacity.size).toBe(0);
  });
});

describe("loadPoolSources", () => {
  it("lists manual placements oldest first, and never a location with custody but no placement", async () => {
    // The fake returns placements in the order stored and ignores orderBy,
    // so the order the reader asks for is pinned on the call below.
    const tx = fakeTx({
      ...pool(20, [
        ["loc-b", 5],
        ["loc-a", 8],
      ]),
      custody: [
        {
          assetId: POOL,
          locationId: "loc-c",
          sourceUnknown: false,
          kitCustodyId: null,
          quantity: 1,
        },
      ],
    });

    const pools = await loadPoolSources(asTx(tx), {
      organizationId: ORG,
      assetIds: [POOL],
    });

    expect(tx.assetLocation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    );
    expect(pools.get(POOL)?.locationOrder).toEqual(["loc-b", "loc-a"]);
    // Custody taken from loc-c still shows in its capacity.
    expect(pools.get(POOL)?.capacity.get("LOCATION:loc-c")).toBe(-1);
  });
});

describe("computeFreeBySource", () => {
  it("drafts never compete", async () => {
    const tx = fakeTx({
      ...pool(10, [["loc-a", 10]]),
      bookings: [booking("draft", "DRAFT", "2026-01-12", "2026-01-15")],
      slices: [slice("s-draft", "draft")],
      sources: [row("s-draft", "LOCATION", "loc-a", { quantity: 10 })],
    });

    const free = await computeFreeBySource(asTx(tx), {
      organizationId: ORG,
      assetId: POOL,
      window: WINDOW,
    });

    expect(free).toEqual([
      { kind: "UNPLACED", locationId: null, free: 0, createdOrder: -1 },
      { kind: "LOCATION", locationId: "loc-a", free: 10, createdOrder: 0 },
    ]);
  });

  it("back-to-back windows both fit", async () => {
    // [Jan 1, Jan 10) ends exactly when the window [Jan 10, Jan 20) starts.
    const tx = fakeTx({
      ...pool(10, [["loc-a", 10]]),
      bookings: [
        booking(
          "before",
          "RESERVED",
          "2026-01-01T00:00:00Z",
          "2026-01-10T00:00:00Z"
        ),
      ],
      slices: [slice("s-before", "before")],
      sources: [row("s-before", "LOCATION", "loc-a", { quantity: 10 })],
    });

    const free = await computeFreeBySource(asTx(tx), {
      organizationId: ORG,
      assetId: POOL,
      window: WINDOW,
    });

    expect(free.find((s) => s.locationId === "loc-a")?.free).toBe(10);
  });

  it("subtracts the peak of other active holds at the source, never their sum", async () => {
    const tx = fakeTx({
      ...pool(12, [
        ["loc-a", 10],
        ["loc-b", 1],
      ]),
      bookings: [
        booking(
          "r1",
          "RESERVED",
          "2026-01-10T00:00:00Z",
          "2026-01-12T00:00:00Z"
        ),
        booking(
          "r2",
          "RESERVED",
          "2026-01-14T00:00:00Z",
          "2026-01-25T00:00:00Z"
        ),
        // Overdue since Jan 5: its out units have no known return.
        booking(
          "od",
          "OVERDUE",
          "2026-01-01T00:00:00Z",
          "2026-01-05T00:00:00Z"
        ),
        booking(
          "self",
          "RESERVED",
          "2026-01-10T00:00:00Z",
          "2026-01-20T00:00:00Z"
        ),
        booking(
          "done",
          "COMPLETE",
          "2026-01-10T00:00:00Z",
          "2026-01-20T00:00:00Z"
        ),
        booking(
          "legacy",
          "RESERVED",
          "2026-01-10T00:00:00Z",
          "2026-01-20T00:00:00Z"
        ),
        booking(
          "kit",
          "ONGOING",
          "2026-01-10T00:00:00Z",
          "2026-01-20T00:00:00Z"
        ),
      ],
      slices: [
        slice("s-r1", "r1"),
        slice("s-r2", "r2"),
        slice("s-od", "od"),
        slice("s-self", "self"),
        slice("s-done", "done"),
        slice("s-legacy", "legacy", {
          sourceAllocation: "LEGACY",
          quantity: 9,
          sourceLocationId: "loc-a",
        }),
        slice("s-kit", "kit", { sourceAllocation: "KIT", assetKitId: "ak-1" }),
      ],
      sources: [
        row("s-r1", "LOCATION", "loc-a", { quantity: 3 }),
        // 4 planned, 1 came back: 3 still held.
        row("s-r2", "LOCATION", "loc-a", { quantity: 4, released: 1 }),
        row("s-od", "LOCATION", "loc-a", { quantity: 2, out: 2 }),
        row("s-self", "LOCATION", "loc-a", { quantity: 9 }),
        row("s-done", "LOCATION", "loc-a", { quantity: 9, out: 9 }),
        row("s-kit", "KIT", null, { quantity: 5, out: 5 }),
        // A stray LOCATION row on a LEGACY slice: LEGACY slices hold nothing
        // at a source, whatever rows they carry.
        row("s-legacy", "LOCATION", "loc-a", { quantity: 9 }),
        // UNASSIGNED holds no location capacity.
        row("s-r1", "UNASSIGNED", null, { quantity: 6 }),
        row("s-r2", "UNPLACED", null, { quantity: 1 }),
      ],
    });

    const free = await computeFreeBySource(asTx(tx), {
      organizationId: ORG,
      assetId: POOL,
      window: WINDOW,
      excludeBookingId: "self",
    });

    // loc-a: 10 - (overdue 2 + max(r1 3, r2 3)) = 5. Unplaced: 1 - 1 = 0.
    expect(free).toEqual([
      { kind: "UNPLACED", locationId: null, free: 0, createdOrder: -1 },
      { kind: "LOCATION", locationId: "loc-a", free: 5, createdOrder: 0 },
      { kind: "LOCATION", locationId: "loc-b", free: 1, createdOrder: 1 },
    ]);
  });

  it("holds a LEGACY booking's units out at the location they left from", async () => {
    // Studio has 5 placed; an older ongoing booking took 3 out from it and 1
    // came back. A reserved older booking planned no location: it holds none.
    const tx = fakeTx({
      ...pool(10, [
        ["studio", 5],
        ["warehouse", 5],
      ]),
      bookings: [
        booking(
          "old-out",
          "ONGOING",
          "2026-01-01T00:00:00Z",
          "2026-01-15T00:00:00Z"
        ),
        booking(
          "old-late",
          "OVERDUE",
          "2025-12-01T00:00:00Z",
          "2025-12-05T00:00:00Z"
        ),
        booking(
          "old-reserved",
          "RESERVED",
          "2026-01-10T00:00:00Z",
          "2026-01-20T00:00:00Z"
        ),
        booking(
          "self",
          "ONGOING",
          "2026-01-01T00:00:00Z",
          "2026-01-20T00:00:00Z"
        ),
      ],
      slices: [
        slice("s-old-out", "old-out", {
          sourceAllocation: "LEGACY",
          sourceLocationId: "studio",
          quantity: 3,
          checkedOutQuantity: 3,
        }),
        slice("s-old-late", "old-late", {
          sourceAllocation: "LEGACY",
          sourceLocationId: "warehouse",
          quantity: 2,
          checkedOutQuantity: 2,
        }),
        slice("s-old-reserved", "old-reserved", {
          sourceAllocation: "LEGACY",
          quantity: 4,
        }),
        // The booking being admitted never competes with itself.
        slice("s-self", "self", {
          sourceAllocation: "LEGACY",
          sourceLocationId: "studio",
          quantity: 2,
          checkedOutQuantity: 2,
        }),
      ],
      logs: [
        {
          bookingId: "old-out",
          assetId: POOL,
          bookingAssetId: "s-old-out",
          quantity: 1,
          category: "RETURN",
          removedFromBookingAt: null,
        },
      ],
    });

    const free = await computeFreeBySource(asTx(tx), {
      organizationId: ORG,
      assetId: POOL,
      window: WINDOW,
      excludeBookingId: "self",
    });

    // Studio: 5 - (3 out - 1 back) = 3. Warehouse: 5 - 2 overdue = 3.
    expect(free).toEqual([
      { kind: "UNPLACED", locationId: null, free: 0, createdOrder: -1 },
      { kind: "LOCATION", locationId: "studio", free: 3, createdOrder: 0 },
      { kind: "LOCATION", locationId: "warehouse", free: 3, createdOrder: 1 },
    ]);
  });

  it("frees a LEGACY booking's units after its end unless it is overdue", async () => {
    const tx = fakeTx({
      ...pool(5, [["studio", 5]]),
      bookings: [
        // Ongoing, due back before the window opens: its units are expected back.
        booking(
          "old-out",
          "ONGOING",
          "2026-01-01T00:00:00Z",
          "2026-01-08T00:00:00Z"
        ),
      ],
      slices: [
        slice("s-old-out", "old-out", {
          sourceAllocation: "LEGACY",
          sourceLocationId: "studio",
          quantity: 3,
          checkedOutQuantity: 3,
        }),
      ],
    });

    const free = await computeFreeBySource(asTx(tx), {
      organizationId: ORG,
      assetId: POOL,
      window: WINDOW,
    });

    expect(free.find((s) => s.locationId === "studio")?.free).toBe(5);
  });

  it("floors free at 0 when custody and holds exceed what is placed", async () => {
    const tx = fakeTx({
      ...pool(3, [["loc-a", 3]]),
      custody: [
        {
          assetId: POOL,
          locationId: "loc-a",
          sourceUnknown: false,
          kitCustodyId: null,
          quantity: 2,
        },
      ],
      bookings: [booking("r1", "RESERVED", "2026-01-11", "2026-01-12")],
      slices: [slice("s-r1", "r1")],
      sources: [row("s-r1", "LOCATION", "loc-a", { quantity: 3 })],
    });

    const free = await computeFreeBySource(asTx(tx), {
      organizationId: ORG,
      assetId: POOL,
      window: WINDOW,
    });

    expect(free.find((s) => s.locationId === "loc-a")?.free).toBe(0);
  });
});

/** Total reads the fake answered, across every table method. */
function queryCount(tx: ReturnType<typeof fakeTx>): number {
  return [
    tx.asset.findMany,
    tx.assetLocation.findMany,
    tx.custody.groupBy,
    tx.bookingAsset.findMany,
    tx.bookingAssetSource.findMany,
    tx.consumptionLog.findMany,
  ].reduce((sum, fn) => sum + fn.mock.calls.length, 0);
}

/** `count` pools, each with 10 units at loc-a and a 4-unit reserved hold there. */
function pools(count: number) {
  const ids = Array.from({ length: count }, (_, i) => `pool-${i}`);
  return {
    ids,
    seed: {
      assets: ids.map((id) => ({ id, organizationId: ORG, quantity: 10 })),
      placements: ids.map((id, i) => ({
        id: `pl-${i}`,
        assetId: id,
        organizationId: ORG,
        locationId: "loc-a",
        quantity: 10,
        assetKitId: null,
      })),
      bookings: [booking("other", "RESERVED", "2026-01-12", "2026-01-15")],
      slices: ids.map((id, i) => slice(`s-${i}`, "other", { assetId: id })),
      sources: ids.map((_, i) =>
        row(`s-${i}`, "LOCATION", "loc-a", { quantity: 4 })
      ),
    },
  };
}

describe("computeFreeBySourceForPools", () => {
  it("issues the same number of queries for one pool as for three", async () => {
    const one = pools(1);
    const three = pools(3);
    const txOne = fakeTx(one.seed);
    const txThree = fakeTx(three.seed);

    const freeOne = await computeFreeBySourceForPools(asTx(txOne), {
      organizationId: ORG,
      assetIds: one.ids,
      window: WINDOW,
    });
    const freeThree = await computeFreeBySourceForPools(asTx(txThree), {
      organizationId: ORG,
      assetIds: three.ids,
      window: WINDOW,
    });

    expect(queryCount(txOne)).toBe(6);
    expect(queryCount(txThree)).toBe(queryCount(txOne));
    expect(freeOne.size).toBe(1);
    expect(freeThree.size).toBe(3);
    for (const id of three.ids) {
      // Each pool sees only its own hold: 10 placed minus 4 held.
      expect(freeThree.get(id)?.find((s) => s.kind === "LOCATION")?.free).toBe(
        6
      );
    }
  });
});

describe("loadCompetingHoldsByPool", () => {
  it("groups the holds of several pools by pool in three queries", async () => {
    const three = pools(3);
    const tx = fakeTx(three.seed);

    const byPool = await loadCompetingHoldsByPool(asTx(tx), {
      organizationId: ORG,
      assetIds: three.ids,
      window: WINDOW,
    });

    expect(queryCount(tx)).toBe(3);
    expect([...byPool.keys()].sort()).toEqual(three.ids);
    expect(byPool.get("pool-1")?.map((h) => h.sliceId)).toEqual(["s-1"]);
  });
});

describe("loadCompetingHolds", () => {
  it("splits each hold into out and pending over its booking interval", async () => {
    const tx = fakeTx({
      ...pool(10, [["loc-a", 10]]),
      bookings: [
        booking(
          "on",
          "ONGOING",
          "2026-01-11T00:00:00Z",
          "2026-01-13T00:00:00Z"
        ),
        booking(
          "draft",
          "DRAFT",
          "2026-01-11T00:00:00Z",
          "2026-01-13T00:00:00Z"
        ),
      ],
      slices: [slice("s-on", "on"), slice("s-draft", "draft")],
      sources: [
        row("s-on", "LOCATION", "loc-a", { quantity: 6, out: 2, released: 1 }),
        // Fully released: nothing left to hold.
        row("s-on", "UNPLACED", null, { quantity: 2, released: 2 }),
        row("s-draft", "LOCATION", "loc-a", { quantity: 4 }),
      ],
    });

    const holds = await loadCompetingHolds(asTx(tx), {
      organizationId: ORG,
      assetIds: [POOL],
      window: WINDOW,
    });

    expect(holds).toEqual([
      {
        sliceId: "s-on",
        sourceKey: "LOCATION:loc-a",
        bookingFrom: new Date("2026-01-11T00:00:00Z"),
        bookingCreatedAt: new Date("2025-12-01"),
        bookingId: "on",
        from: new Date("2026-01-11T00:00:00Z"),
        to: new Date("2026-01-13T00:00:00Z"),
        out: 2,
        pending: 3,
      },
    ]);
  });
});

describe("loadPhysicalNow", () => {
  it("physical-now ignores kit departures", async () => {
    // 5 manual units at A; a kit at A took its own 5 out, both as a
    // converted KIT row and as a LEGACY kit slice recording A.
    const base = pool(10, [["loc-a", 5]]);
    const tx = fakeTx({
      ...base,
      bookings: [
        booking("kit-new", "ONGOING", "2026-01-01", "2026-01-20"),
        booking("kit-old", "OVERDUE", "2026-01-01", "2026-01-05"),
      ],
      slices: [
        slice("s-kit-new", "kit-new", {
          sourceAllocation: "KIT",
          assetKitId: "ak-1",
        }),
        slice("s-kit-old", "kit-old", {
          sourceAllocation: "LEGACY",
          assetKitId: "ak-1",
          sourceLocationId: "loc-a",
          quantity: 5,
          checkedOutQuantity: 5,
        }),
      ],
      sources: [row("s-kit-new", "KIT", null, { quantity: 5, out: 5 })],
    });

    const now = await loadPhysicalNow(asTx(tx), {
      organizationId: ORG,
      assetIds: [POOL],
    });

    expect(now.get(POOL)?.get("LOCATION:loc-a")).toBe(5);
  });

  it("subtracts converted rows out now and LEGACY units out, never terminal bookings", async () => {
    const tx = fakeTx({
      ...pool(10, [["loc-a", 6]]),
      bookings: [
        booking("on", "ONGOING", "2026-01-01", "2026-01-20"),
        booking("legacy", "ONGOING", "2026-01-01", "2026-01-20"),
        booking("done", "COMPLETE", "2026-01-01", "2026-01-05"),
        booking("cancelled", "CANCELLED", "2026-01-01", "2026-01-05"),
        booking("reserved", "RESERVED", "2026-01-01", "2026-01-20"),
      ],
      slices: [
        slice("s-on", "on"),
        slice("s-legacy", "legacy", {
          sourceAllocation: "LEGACY",
          sourceLocationId: "loc-a",
          quantity: 1,
          checkedOutQuantity: 1,
        }),
        slice("s-done", "done"),
        slice("s-cancelled", "cancelled"),
        slice("s-reserved", "reserved"),
      ],
      sources: [
        row("s-on", "LOCATION", "loc-a", { quantity: 2, out: 2 }),
        row("s-on", "UNPLACED", null, { quantity: 1, out: 1 }),
        // UNKNOWN units out charge no loose source.
        row("s-on", "UNKNOWN", null, { quantity: 3, out: 3 }),
        // Terminal bookings keep their counters but never count.
        row("s-done", "LOCATION", "loc-a", { quantity: 3, out: 3 }),
        row("s-cancelled", "UNPLACED", null, { quantity: 2, out: 2 }),
        row("s-reserved", "LOCATION", "loc-a", { quantity: 4 }),
      ],
    });

    const now = await loadPhysicalNow(asTx(tx), {
      organizationId: ORG,
      assetIds: [POOL],
    });

    // loc-a: 6 - 2 converted - 1 legacy = 3. Unplaced: 4 - 1 = 3.
    expect(now.get(POOL)).toEqual(
      new Map([
        ["UNPLACED:", 3],
        ["LOCATION:loc-a", 3],
      ])
    );
  });

  it("Cancelled ONGOING booking with units out stops counting in physical-now", async () => {
    // One booking, 4 units out at A. Cancelling changes only its status:
    // the source row keeps its counters, and physical-now stops counting it.
    const bookings = [booking("b", "ONGOING", "2026-01-01", "2026-01-20")];
    const sources = [row("s", "LOCATION", "loc-a", { quantity: 4, out: 4 })];
    const tx = fakeTx({
      ...pool(10, [["loc-a", 6]]),
      bookings,
      slices: [slice("s", "b", { quantity: 4, checkedOutQuantity: 4 })],
      sources,
    });

    const ongoing = await loadPhysicalNow(asTx(tx), {
      organizationId: ORG,
      assetIds: [POOL],
    });
    bookings[0].status = "CANCELLED";
    const cancelled = await loadPhysicalNow(asTx(tx), {
      organizationId: ORG,
      assetIds: [POOL],
    });

    expect(ongoing.get(POOL)?.get("LOCATION:loc-a")).toBe(2);
    expect(cancelled.get(POOL)?.get("LOCATION:loc-a")).toBe(6);
    expect(sources[0]).toMatchObject({ quantity: 4, outQuantity: 4 });
  });
});
