// @vitest-environment node
// why: `booking/service.server.ts` transitively imports scanner-drawer React
// components (for their zod schemas), which pull in `lottie-web`. Under the
// default `happy-dom` environment, lottie-web crashes at import time trying
// to get a 2D canvas context happy-dom doesn't implement. Running this file
// under the plain `node` environment (no DOM) sidesteps that import-time
// crash — same fix `app/modules/user/demotion-booking-visibility.test.ts`
// already uses for the same transitive import.
/**
 * Parity test: `getAssetAvailabilityBatch`'s batched `checkedOut` math vs
 * the real, single-asset `computeCheckedOutForAsset` (`~/modules/booking/service.server`).
 *
 * `getAssetAvailabilityBatch` reimplements `computeCheckedOutForAsset`'s
 * physically-out formula directly (see `computeCheckedOutBatch`'s JSDoc in
 * `availability.server.ts`) rather than calling it per asset, to avoid an
 * N+1 fan-out. Reimplementation means the two formulas can silently drift —
 * exactly the failure mode the whole QT-availability-unification project
 * exists to eliminate. This file runs BOTH real implementations against the
 * SAME in-memory fixture and asserts they agree, for every branch
 * `computeCheckedOutForAsset` has: a legacy all-at-once checkout (zero
 * `PartialBookingCheckout` sessions), a partial checkout with a claimed
 * portion, and multiple active bookings for one asset summed together.
 *
 * // why: this lives in its own file, separate from `availability.server.test.ts`,
 * // because that file's `vitest.mock("~/modules/booking/service.server", ...)`
 * // stubs `computeCheckedOutForAsset` out entirely (by design — it isolates
 * // `getAssetAvailability`'s composition logic from that collaborator's
 * // internals). This suite needs the OPPOSITE: the REAL
 * // `computeCheckedOutForAsset` running against a REAL (in-memory) fixture,
 * // so the two implementations can be compared rather than one standing in
 * // for the other. Only `~/database/db.server` is stubbed (to `{ db: {} }`,
 * // following the same pattern as
 * // `app/modules/user/demotion-booking-visibility.test.ts`) so importing the
 * // real `booking/service.server.ts` module doesn't try to open a live
 * // Postgres connection — neither function under test reads the global `db`
 * // singleton directly; both take their Prisma client as an explicit `tx`/`db`
 * // argument, which this suite always supplies as the fixture-backed fake.
 */
import { BookingStatus } from "@prisma/client";
import { describe, expect, it, vitest } from "vitest";
import { getQuantityData } from "~/components/assets/asset-status-badge/quantity-data";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { computeCheckedOutForAsset } from "~/modules/booking/checked-out.server";
import type { AvailabilityBatchClient } from "./availability.server";
import { getAssetAvailabilityBatch } from "./availability.server";
import {
  getAssetQuantityRows,
  getStillOutBookingRowsByAsset,
} from "./quantity-breakdown.server";

// why: see the module doc above — importing the real `booking/service.server`
// module (for the real `computeCheckedOutForAsset`) transitively imports
// `~/database/db.server`, which calls `createDatabaseClient()` as an
// import-time side effect. Neither function under test touches the global
// `db` singleton (both take an explicit client/tx argument), so a bare stub
// is enough to keep this suite off a real Prisma client.
vitest.mock("~/database/db.server", () => ({ db: {} }));

const ORG_ID = "org1";

/** One `BookingAsset` row in the in-memory fixture. */
type FixtureBookingAsset = {
  /**
   * `BookingAsset.id` — needed to attribute checkout claims per slice. Optional
   * in fixtures: single-slice rows can omit it (a stable id is synthesized);
   * multi-slice rows for the SAME (asset, booking) MUST set distinct ids so the
   * standalone-first greedy attribution can tell them apart.
   */
  id?: string;
  assetId: string;
  bookingId: string;
  quantity: number;
  /** `null`/omitted = standalone (free-pool) slice; a value = kit-driven slice. */
  assetKitId?: string | null;
  /** Stored cumulative departure counter. Omitted = 0. */
  checkedOutQuantity?: number;
  /**
   * Whether the slice carries its `checkedOutAt` marker, which the all-at-once
   * checkout stamps without writing a session. Omitted = not stamped.
   */
  stamped?: boolean;
  /** The slice's source mode. Omitted = LEGACY. */
  sourceAllocation?: "LEGACY" | "KIT" | "AUTO" | "MANUAL";
};

/** One `BookingDispositionShare` row: a disposition's units on one slice. */
type FixtureShare = {
  assetId: string;
  bookingId: string;
  /** The slice the units came off, or `null` once orphaned. */
  bookingAssetId: string | null;
  quantity: number;
};

/** One `ConsumptionLog` row recorded against a booking. */
type FixtureDisposition = {
  assetId: string;
  bookingId: string;
  /** The slice the log names, or `null` when it names only the asset. */
  bookingAssetId?: string | null;
  category: "RETURN" | "CONSUME" | "LOSS" | "DAMAGE" | "CHECKOUT";
  quantity: number;
};

/** One `Asset` row in the in-memory fixture (only `quantity`, the availability `total`). */
type FixtureAsset = {
  id: string;
  quantity: number;
};

/** One `AssetKit` membership row in the in-memory fixture (feeds `inKits`). */
type FixtureAssetKit = {
  assetId: string;
  quantity: number;
};

/** One `Booking` row in the in-memory fixture (only the fields these formulas read). */
type FixtureBooking = {
  id: string;
  status: BookingStatus;
  organizationId: string;
};

/** One `PartialBookingCheckout` session row in the in-memory fixture. */
type FixtureSession = {
  bookingId: string;
  assetIds: string[];
  quantities: number[];
  bookingAssetIds: string[];
};

/** A Prisma `{ in: [...] }` / `{ not: ... }` filter, or a bare scalar. */
type ScalarFilter = string | { in: string[] } | { not: string } | undefined;

/** Evaluates the small subset of Prisma scalar filters this fixture needs. */
function matchesFilter(value: string, filter: ScalarFilter): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "string") return value === filter;
  if ("in" in filter) return filter.in.includes(value);
  if ("not" in filter) return value !== filter.not;
  return true;
}

/**
 * Builds an in-memory fake satisfying both {@link AvailabilityBatchClient}
 * (what `getAssetAvailabilityBatch` needs) and the `tx: any` surface
 * `computeCheckedOutForAsset` / `computeCheckedOutBreakdownForAsset` need —
 * driven by the SAME fixture rows, so both real implementations read identical
 * underlying data. `asset`/`assetKit` are backed by optional fixtures so tests
 * that assert `physicalAvailable` (which needs `total` and `inKits`) can supply
 * them; `consumptionLog.findMany` serves the optional `dispositions` fixture
 * (what came back or was used up), and `custody` stays stubbed empty.
 *
 * @param fixture - The booking-assets, bookings, checkout sessions, and
 *   (optionally) assets + kit memberships both formulas under test will query.
 */
function createFakeClient(fixture: {
  bookingAssets: FixtureBookingAsset[];
  bookings: FixtureBooking[];
  sessions: FixtureSession[];
  assets?: FixtureAsset[];
  assetKits?: FixtureAssetKit[];
  dispositions?: FixtureDisposition[];
  shares?: FixtureShare[];
}) {
  const bookingById = new Map(fixture.bookings.map((b) => [b.id, b]));
  const assets = fixture.assets ?? [];
  const assetKits = fixture.assetKits ?? [];

  // Pre-assign every BookingAsset row a stable id (synthesized when the fixture
  // omits one) and normalize `assetKitId` to `null` — so both reads return the
  // SAME id for the same row and the per-slice attributor sees unique keys.
  const bookingAssetRows = fixture.bookingAssets.map((row, i) => ({
    id: row.id ?? `ba-${i}`,
    assetId: row.assetId,
    bookingId: row.bookingId,
    quantity: row.quantity,
    assetKitId: row.assetKitId ?? null,
    checkedOutQuantity: row.checkedOutQuantity ?? 0,
    checkedOutAt: row.stamped ? new Date("2026-09-01T09:00:00Z") : null,
    sourceAllocation: row.sourceAllocation ?? "LEGACY",
  }));
  const dispositions = fixture.dispositions ?? [];
  const shares = fixture.shares ?? [];

  return {
    asset: {
      findMany: vitest.fn(({ where }: { where: { id?: { in: string[] } } }) =>
        assets
          .filter((a) => !where.id || where.id.in.includes(a.id))
          .map((a) => ({ id: a.id, quantity: a.quantity }))
      ),
      // `getAssetQuantityRows` reads the asset with its RESERVED / ONGOING /
      // OVERDUE slices nested, each carrying its booking.
      findFirst: vitest.fn(({ where }: { where: { id: string } }) => {
        const asset = assets.find((a) => a.id === where.id);
        if (!asset) return null;
        return {
          id: asset.id,
          type: "QUANTITY_TRACKED",
          quantity: asset.quantity,
          custody: [],
          assetKits: [],
          bookingAssets: bookingAssetRows
            .filter((row) => row.assetId === asset.id)
            .flatMap((row) => {
              const booking = bookingById.get(row.bookingId);
              if (
                !booking ||
                !["RESERVED", "ONGOING", "OVERDUE"].includes(booking.status)
              ) {
                return [];
              }
              return [
                {
                  quantity: row.quantity,
                  assetKitId: row.assetKitId,
                  booking: {
                    id: booking.id,
                    name: booking.id,
                    status: booking.status,
                  },
                },
              ];
            }),
        };
      }),
    },
    custody: { groupBy: vitest.fn().mockResolvedValue([]) },
    assetKit: {
      groupBy: vitest.fn(
        ({ where }: { where: { assetId?: { in: string[] } } }) => {
          const sumByAsset = new Map<string, number>();
          for (const k of assetKits) {
            if (where.assetId && !where.assetId.in.includes(k.assetId))
              continue;
            sumByAsset.set(
              k.assetId,
              (sumByAsset.get(k.assetId) ?? 0) + k.quantity
            );
          }
          return [...sumByAsset].map(([assetId, quantity]) => ({
            assetId,
            _sum: { quantity },
          }));
        }
      ),
    },
    consumptionLog: {
      findMany: vitest.fn(
        ({
          where,
        }: {
          where: {
            assetId?: ScalarFilter;
            bookingId?: ScalarFilter;
            category?: { in: string[] };
          };
        }) =>
          dispositions
            .filter(
              (log) =>
                matchesFilter(log.assetId, where.assetId) &&
                matchesFilter(log.bookingId, where.bookingId) &&
                (!where.category || where.category.in.includes(log.category))
            )
            .map((log) => ({
              bookingId: log.bookingId,
              assetId: log.assetId,
              bookingAssetId: log.bookingAssetId ?? null,
              quantity: log.quantity,
            }))
      ),
      groupBy: vitest.fn().mockResolvedValue([]),
    },
    bookingAsset: {
      findMany: vitest.fn(
        ({
          where,
          select,
        }: {
          where: {
            assetId?: ScalarFilter;
            bookingId?: ScalarFilter;
            assetKitId?: null;
            booking?: { status?: ScalarFilter; organizationId?: string };
          };
          select?: { sourceAllocation?: boolean };
        }) =>
          bookingAssetRows
            .filter((row) => {
              if (!matchesFilter(row.assetId, where.assetId)) return false;
              if (!matchesFilter(row.bookingId, where.bookingId)) return false;
              // Applied when a read asks for standalone slices only. The
              // availability reads ask for every slice.
              if (where.assetKitId === null && row.assetKitId !== null) {
                return false;
              }
              if (where.booking) {
                const booking = bookingById.get(row.bookingId);
                if (!booking) return false;
                if (!matchesFilter(booking.status, where.booking.status))
                  return false;
                if (
                  where.booking.organizationId &&
                  booking.organizationId !== where.booking.organizationId
                ) {
                  return false;
                }
              }
              return true;
            })
            .map((row) => ({
              id: row.id,
              assetId: row.assetId,
              bookingId: row.bookingId,
              quantity: row.quantity,
              assetKitId: row.assetKitId,
              checkedOutQuantity: row.checkedOutQuantity,
              checkedOutAt: row.checkedOutAt,
              // Returned only when selected, like Prisma: a read that stops
              // selecting the mode sees every slice as LEGACY and the parity
              // check below catches it.
              ...(select?.sourceAllocation
                ? { sourceAllocation: row.sourceAllocation }
                : {}),
              // Neither formula under test reads `booking.from`/`.to` for the
              // checked-out computation (that's only consulted by the
              // `reserved` side of `getAssetAvailabilityBatch`, which this
              // suite calls with `window: null`).
              booking: null,
            }))
      ),
    },
    // The reserved side reads a converted slice's source rows. This suite
    // compares checked-out figures only, so the slices hold no source rows.
    bookingAssetSource: { findMany: vitest.fn().mockResolvedValue([]) },
    bookingDispositionShare: {
      findMany: vitest.fn(
        ({
          where,
        }: {
          where: {
            assetId?: ScalarFilter;
            bookingId?: ScalarFilter;
            bookingAssetId?: { not: null };
          };
        }) =>
          shares
            .filter(
              (share) =>
                matchesFilter(share.assetId, where.assetId) &&
                matchesFilter(share.bookingId, where.bookingId) &&
                (!where.bookingAssetId || share.bookingAssetId !== null)
            )
            .map((share) => ({
              bookingId: share.bookingId,
              assetId: share.assetId,
              bookingAssetId: share.bookingAssetId,
              quantity: share.quantity,
            }))
      ),
    },
    booking: {
      findUnique: vitest.fn(({ where }: { where: { id: string } }) => {
        const booking = bookingById.get(where.id);
        return booking ? { status: booking.status } : null;
      }),
      findMany: vitest.fn(
        ({
          where,
        }: {
          where: { id?: { in: string[] }; organizationId?: string };
        }) =>
          fixture.bookings
            .filter(
              (b) =>
                (!where.id || where.id.in.includes(b.id)) &&
                (!where.organizationId ||
                  b.organizationId === where.organizationId)
            )
            .map((b) => ({ id: b.id, name: b.id, status: b.status }))
      ),
    },
    partialBookingCheckout: {
      findMany: vitest.fn(
        ({ where }: { where: { bookingId?: ScalarFilter } }) =>
          fixture.sessions
            .filter((s) => matchesFilter(s.bookingId, where.bookingId))
            .map((s) => ({
              bookingId: s.bookingId,
              assetIds: s.assetIds,
              quantities: s.quantities,
              bookingAssetIds: s.bookingAssetIds,
            }))
      ),
    },
  };
}

describe("getAssetAvailabilityBatch vs computeCheckedOutForAsset (real implementations)", () => {
  it("agree on a legacy all-at-once checkout (zero PartialBookingCheckout sessions)", async () => {
    const client = createFakeClient({
      bookingAssets: [
        { assetId: "a1", bookingId: "legacy", quantity: 5, stamped: true },
      ],
      bookings: [
        { id: "legacy", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [],
    });

    const real = await computeCheckedOutForAsset(client, "a1", ORG_ID);
    const batch = await getAssetAvailabilityBatch(["a1"], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });

    expect(real).toBe(5);
    expect(batch.get("a1")?.checkedOut).toBe(real);
  });

  it("agree that an asset added AFTER an all-at-once checkout holds no units", async () => {
    // Both assets sit on the SAME zero-session ONGOING booking. Only the slice
    // marker tells them apart: `a1` was on the booking when it was checked out
    // (stamped), `a2` was added afterwards and never went out.
    const client = createFakeClient({
      bookingAssets: [
        { assetId: "a1", bookingId: "legacy", quantity: 5, stamped: true },
        { assetId: "a2", bookingId: "legacy", quantity: 20 },
      ],
      bookings: [
        { id: "legacy", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [],
    });

    const realA1 = await computeCheckedOutForAsset(client, "a1", ORG_ID);
    const realA2 = await computeCheckedOutForAsset(client, "a2", ORG_ID);
    const batch = await getAssetAvailabilityBatch(["a1", "a2"], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });

    expect(realA1).toBe(5);
    expect(realA2).toBe(0);
    expect(batch.get("a1")?.checkedOut).toBe(realA1);
    expect(batch.get("a2")?.checkedOut).toBe(realA2);
  });

  it("agree that a slice on a booking that never checked it out holds no units", async () => {
    // The asset went out with the button on `b-out`, so the asset as a whole
    // reads checked out. `b-waiting` is also ONGOING and books 8 of it, but
    // never sent any: its slice has no marker and no session.
    const client = createFakeClient({
      bookingAssets: [
        { assetId: "a1", bookingId: "b-out", quantity: 5, stamped: true },
        { assetId: "a1", bookingId: "b-waiting", quantity: 8 },
      ],
      bookings: [
        { id: "b-out", status: BookingStatus.ONGOING, organizationId: ORG_ID },
        {
          id: "b-waiting",
          status: BookingStatus.ONGOING,
          organizationId: ORG_ID,
        },
      ],
      sessions: [],
      assets: [{ id: "a1", quantity: 20 }],
    });

    const real = await computeCheckedOutForAsset(client, "a1", ORG_ID);
    const batch = await getAssetAvailabilityBatch(["a1"], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });

    expect(real).toBe(5);
    expect(batch.get("a1")?.checkedOut).toBe(real);
    expect(batch.get("a1")?.physicalAvailable).toBe(15);
  });

  it("agree on a partial checkout (booked minus claimed remains on the shelf)", async () => {
    const client = createFakeClient({
      bookingAssets: [{ assetId: "a1", bookingId: "partial", quantity: 8 }],
      bookings: [
        {
          id: "partial",
          status: BookingStatus.OVERDUE,
          organizationId: ORG_ID,
        },
      ],
      sessions: [
        {
          bookingId: "partial",
          assetIds: ["a1"],
          quantities: [3],
          bookingAssetIds: [""],
        },
      ],
    });

    const real = await computeCheckedOutForAsset(client, "a1", ORG_ID);
    const batch = await getAssetAvailabilityBatch(["a1"], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });

    expect(real).toBe(3);
    expect(batch.get("a1")?.checkedOut).toBe(real);
  });

  it("agree on multiple active bookings for one asset (legacy + partial summed)", async () => {
    const client = createFakeClient({
      bookingAssets: [
        { assetId: "a1", bookingId: "legacy", quantity: 5, stamped: true },
        { assetId: "a1", bookingId: "partial", quantity: 8, stamped: true },
      ],
      bookings: [
        { id: "legacy", status: BookingStatus.ONGOING, organizationId: ORG_ID },
        {
          id: "partial",
          status: BookingStatus.OVERDUE,
          organizationId: ORG_ID,
        },
      ],
      sessions: [
        {
          bookingId: "partial",
          assetIds: ["a1"],
          quantities: [3],
          bookingAssetIds: [""],
        },
      ],
    });

    const real = await computeCheckedOutForAsset(client, "a1", ORG_ID);
    const batch = await getAssetAvailabilityBatch(["a1"], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });

    // legacy: booked 5, 0 sessions → fully checked out → 5
    // partial: booked 8, claimed 3 → remaining 5 → checked out 3
    expect(real).toBe(8);
    expect(batch.get("a1")?.checkedOut).toBe(real);
  });

  it("agree across multiple assets sharing bookings in one batch call", async () => {
    // A second asset on the SAME bookings, with a different split, proves
    // the batch's per-(booking, asset) grouping doesn't cross-contaminate
    // between assets sharing a booking.
    const client = createFakeClient({
      bookingAssets: [
        { assetId: "a1", bookingId: "legacy", quantity: 5 },
        { assetId: "a2", bookingId: "legacy", quantity: 2 },
        { assetId: "a1", bookingId: "partial", quantity: 8 },
        { assetId: "a2", bookingId: "partial", quantity: 4 },
      ],
      bookings: [
        { id: "legacy", status: BookingStatus.ONGOING, organizationId: ORG_ID },
        {
          id: "partial",
          status: BookingStatus.OVERDUE,
          organizationId: ORG_ID,
        },
      ],
      sessions: [
        {
          bookingId: "partial",
          assetIds: ["a1", "a2"],
          quantities: [3, 1],
          bookingAssetIds: ["", ""],
        },
      ],
    });

    const real1 = await computeCheckedOutForAsset(client, "a1", ORG_ID);
    const real2 = await computeCheckedOutForAsset(client, "a2", ORG_ID);
    const batch = await getAssetAvailabilityBatch(["a1", "a2"], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });

    expect(batch.get("a1")?.checkedOut).toBe(real1);
    expect(batch.get("a2")?.checkedOut).toBe(real2);
  });

  // #2790 ③: a QT asset checked out ENTIRELY via a kit must not have its
  // kit-driven checked-out units subtracted twice in `physicalAvailable`
  // (once via `inKits`, once via `checkedOut`). Before the fix this asset
  // showed `physicalAvailable === -10`.
  it("kit-only checkout: physicalAvailable stays non-negative while checkedOut is the full count", async () => {
    const client = createFakeClient({
      // total 10, fully allocated into one kit (inKits = 10).
      assets: [{ id: "a1", quantity: 10 }],
      assetKits: [{ assetId: "a1", quantity: 10 }],
      // One kit-driven slice (assetKitId set), qty 10, no standalone slice.
      bookingAssets: [
        {
          id: "ba-kit",
          assetId: "a1",
          bookingId: "b1",
          quantity: 10,
          assetKitId: "kit1",
          stamped: true,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      // Legacy all-at-once checkout (zero sessions) → all 10 units off the shelf.
      sessions: [],
    });

    const real = await computeCheckedOutForAsset(client, "a1", ORG_ID);
    const batch = await getAssetAvailabilityBatch(["a1"], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });

    const a1 = batch.get("a1");
    // Displayed "Checked out" is the FULL count (kit + standalone), unchanged.
    expect(real).toBe(10);
    expect(a1?.checkedOut).toBe(10);
    // physicalAvailable = 10 − 0(custody) − 10(inKits) − 0(standaloneCheckedOut)
    // = 0. Was −10 before the fix (full 10 subtracted on top of inKits).
    expect(a1?.inKits).toBe(10);
    expect(a1?.physicalAvailable).toBe(0);
  });

  // #2790 ③: a QT asset with BOTH a standalone free-pool slice and a kit-driven
  // slice on the same booking. Only the standalone checked-out units feed
  // `physicalAvailable`; the displayed `checkedOut` is still the full sum.
  it("mixed standalone + kit: only standalone checked-out feeds physicalAvailable", async () => {
    const client = createFakeClient({
      // total 20, kit membership qty 5 (inKits = 5).
      assets: [{ id: "a1", quantity: 20 }],
      assetKits: [{ assetId: "a1", quantity: 5 }],
      // One ONGOING booking with a standalone slice (qty 8) + a kit-driven
      // slice (qty 5). 10 units are claimed untagged → standalone-first greedy
      // gives standalone 8, kit 2.
      bookingAssets: [
        { id: "ba-standalone", assetId: "a1", bookingId: "b1", quantity: 8 },
        {
          id: "ba-kit",
          assetId: "a1",
          bookingId: "b1",
          quantity: 5,
          assetKitId: "kit1",
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1"],
          quantities: [10],
          bookingAssetIds: [""],
        },
      ],
    });

    const real = await computeCheckedOutForAsset(client, "a1", ORG_ID);
    const batch = await getAssetAvailabilityBatch(["a1"], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });

    const a1 = batch.get("a1");
    // Full checked-out = standalone(8) + kit(2) = 10 — the displayed number.
    expect(real).toBe(10);
    expect(a1?.checkedOut).toBe(10);
    // physicalAvailable = 20 − 0 − 5(inKits) − 8(standaloneCheckedOut) = 7.
    expect(a1?.inKits).toBe(5);
    expect(a1?.physicalAvailable).toBe(7);
  });
});

describe("units that came back or were used up are no longer checked out", () => {
  /** Runs both real implementations and returns their figures for one asset. */
  async function bothFor(
    client: ReturnType<typeof createFakeClient>,
    assetId: string
  ) {
    const real = await computeCheckedOutForAsset(client, assetId, ORG_ID);
    const batch = await getAssetAvailabilityBatch([assetId], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });
    return { real, batch: batch.get(assetId) };
  }

  it("counts a partial check-in's returned units as back on the shelf", async () => {
    // 10 of a 20-unit pool went out, 4 came back: 6 are out, 14 are free.
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 10,
          checkedOutQuantity: 10,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1"],
          quantities: [10],
          bookingAssetIds: [""],
        },
      ],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "RETURN", quantity: 4 },
      ],
      assets: [{ id: "a1", quantity: 20 }],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(6);
    expect(batch?.checkedOut).toBe(real);
    expect(batch?.physicalAvailable).toBe(14);
  });

  it("does not count a consumed unit as both gone from stock and still out", async () => {
    // 20 went out, 10 were used up (the pool dropped from 50 to 40): 10 are
    // still out, so 30 of the remaining 40 are on the shelf.
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 20,
          checkedOutQuantity: 20,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1"],
          quantities: [20],
          bookingAssetIds: [""],
        },
      ],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "CONSUME", quantity: 10 },
      ],
      assets: [{ id: "a1", quantity: 40 }],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(10);
    expect(batch?.checkedOut).toBe(real);
    expect(batch?.physicalAvailable).toBe(30);
  });

  it("ignores CHECKOUT logs, which record a departure rather than a return", async () => {
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 5,
          checkedOutQuantity: 5,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1"],
          quantities: [5],
          bookingAssetIds: ["s1"],
        },
      ],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "CHECKOUT", quantity: 5 },
      ],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(5);
    expect(batch?.checkedOut).toBe(real);
  });

  it("nets returns off an all-at-once checkout too", async () => {
    // No session names the slice and its marker is set: the whole slice went
    // out with the button. 2 of its 5 came back.
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 5,
          stamped: true,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.OVERDUE, organizationId: ORG_ID },
      ],
      sessions: [],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "RETURN", quantity: 2 },
      ],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(3);
    expect(batch?.checkedOut).toBe(real);
  });

  it("keeps a slice sent out a second time counted as out", async () => {
    // Out 10, back 10, out 10 again: the stored counter reads 20 and one trip's
    // worth has come back.
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 10,
          checkedOutQuantity: 20,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1", "a1"],
          quantities: [10, 10],
          bookingAssetIds: ["s1", "s1"],
        },
      ],
      dispositions: [
        {
          assetId: "a1",
          bookingId: "b1",
          bookingAssetId: "s1",
          category: "RETURN",
          quantity: 10,
        },
      ],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(10);
    expect(batch?.checkedOut).toBe(real);
  });

  it("reads zero once both trips of a twice-sent slice are back", async () => {
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 10,
          checkedOutQuantity: 20,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1", "a1"],
          quantities: [10, 10],
          bookingAssetIds: ["", ""],
        },
      ],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "RETURN", quantity: 10 },
        { assetId: "a1", bookingId: "b1", category: "RETURN", quantity: 10 },
      ],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(0);
    expect(batch?.checkedOut).toBe(real);
  });

  it("keeps a slice re-sent with the all-at-once checkout counted as out", async () => {
    // No session ever names the asset, so both trips went out with the button;
    // the stored counter reads 20 and one trip's worth has come back.
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 10,
          checkedOutQuantity: 20,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "RETURN", quantity: 10 },
      ],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(10);
    expect(batch?.checkedOut).toBe(real);
  });

  it("takes an untagged return off the standalone slice first, then the kit slice", async () => {
    // Standalone 5 out + kit 5 out; 7 came back without naming a slice. The
    // standalone slice absorbs 5, the kit slice the other 2.
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s-standalone",
          assetId: "a1",
          bookingId: "b1",
          quantity: 5,
          checkedOutQuantity: 5,
        },
        {
          id: "s-kit",
          assetId: "a1",
          bookingId: "b1",
          quantity: 5,
          assetKitId: "ak1",
          checkedOutQuantity: 5,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1", "a1"],
          quantities: [5, 5],
          bookingAssetIds: ["s-standalone", "s-kit"],
        },
      ],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "RETURN", quantity: 7 },
      ],
      assets: [{ id: "a1", quantity: 30 }],
      assetKits: [{ assetId: "a1", quantity: 5 }],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(3);
    expect(batch?.checkedOut).toBe(real);
    // Only the standalone slice feeds the physical headline: 30 - 5 in kits - 0.
    expect(batch?.physicalAvailable).toBe(25);
  });

  it("does not let a slice that never went out absorb an untagged return", async () => {
    // The standalone slice is booked but still on the shelf; the kit slice is
    // out. A return that names no slice can only have come from the kit.
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s-standalone",
          assetId: "a1",
          bookingId: "b1",
          quantity: 5,
          checkedOutQuantity: 0,
        },
        {
          id: "s-kit",
          assetId: "a1",
          bookingId: "b1",
          quantity: 5,
          assetKitId: "ak1",
          checkedOutQuantity: 5,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1"],
          quantities: [5],
          bookingAssetIds: ["s-kit"],
        },
      ],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "RETURN", quantity: 2 },
      ],
    });

    const { real, batch } = await bothFor(client, "a1");

    expect(real).toBe(3);
    expect(batch?.checkedOut).toBe(real);
  });
});

describe("a converted group nets its disposition shares, not its raw logs", () => {
  /** Runs both real implementations and returns their figures for one asset. */
  async function bothFor(
    client: ReturnType<typeof createFakeClient>,
    assetId: string
  ) {
    const real = await computeCheckedOutForAsset(client, assetId, ORG_ID);
    const batch = await getAssetAvailabilityBatch([assetId], {
      organizationId: ORG_ID,
      window: null,
      db: client as unknown as AvailabilityBatchClient,
    });
    return { real, batch: batch.get(assetId) };
  }

  /**
   * One AUTO slice of 10 sent out in full on b1. 6 units came back in one
   * RETURN log: 4 of them are shared onto the slice, 2 onto a slice the
   * booking no longer holds (an orphaned share).
   */
  function convertedFixture() {
    return createFakeClient({
      bookingAssets: [
        {
          id: "s-auto",
          assetId: "a1",
          bookingId: "b1",
          quantity: 10,
          checkedOutQuantity: 10,
          sourceAllocation: "AUTO",
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1"],
          quantities: [10],
          bookingAssetIds: ["s-auto"],
        },
      ],
      dispositions: [
        { assetId: "a1", bookingId: "b1", category: "RETURN", quantity: 6 },
      ],
      shares: [
        {
          assetId: "a1",
          bookingId: "b1",
          bookingAssetId: "s-auto",
          quantity: 4,
        },
        { assetId: "a1", bookingId: "b1", bookingAssetId: null, quantity: 2 },
      ],
      assets: [{ id: "a1", quantity: 30 }],
    });
  }

  it("agree that an orphaned share takes nothing off the slices still out", async () => {
    const client = convertedFixture();

    const { real, batch } = await bothFor(client, "a1");

    // 10 out minus the 4 shared onto the slice; the orphaned 2 net nothing.
    expect(real).toBe(6);
    expect(batch?.checkedOut).toBe(real);
    expect(batch?.physicalAvailable).toBe(24);
  });

  it.each([
    // Only standalone units come off the physical shelf figure.
    ["standalone", null, "AUTO" as const, 25],
    ["kit", "ak-1", "KIT" as const, 30],
  ])(
    "agree that a %s slice raised while out has only its sent units out",
    async (_, assetKitId, sourceAllocation, physicalAvailable) => {
      // Booked 5, all 5 sent with the Check out button (no session), then
      // raised to 8: the 3 new units are pending, still on the shelf.
      const client = createFakeClient({
        bookingAssets: [
          {
            id: "s-raised",
            assetId: "a1",
            bookingId: "b1",
            quantity: 8,
            assetKitId,
            checkedOutQuantity: 5,
            stamped: true,
            sourceAllocation,
          },
        ],
        bookings: [
          { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
        ],
        sessions: [],
        assets: [{ id: "a1", quantity: 30 }],
      });

      const { real, batch } = await bothFor(client, "a1");

      expect(real).toBe(5);
      expect(batch?.checkedOut).toBe(real);
      expect(batch?.physicalAvailable).toBe(physicalAvailable);
    }
  );

  it("issues no share read for a LEGACY-only batch", async () => {
    const client = createFakeClient({
      bookingAssets: [
        { assetId: "a1", bookingId: "b1", quantity: 5, stamped: true },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [],
    });

    await bothFor(client, "a1");

    expect(client.bookingDispositionShare.findMany).not.toHaveBeenCalled();
  });
});

describe("the status-badge tooltip and mobile detail agree with the overview", () => {
  /**
   * Runs the rows the tooltip and the mobile asset detail read through
   * `getQuantityData`, next to the overview's own checked-out figure.
   */
  async function tooltipAndOverviewFor(
    client: ReturnType<typeof createFakeClient>,
    assetId: string
  ) {
    const rows = await getAssetQuantityRows(
      client as unknown as ExtendedPrismaClient,
      { assetId, organizationId: ORG_ID }
    );
    const overview = await computeCheckedOutForAsset(client, assetId, ORG_ID);
    return { rows, breakdown: getQuantityData(rows), overview };
  }

  it("counts a partial check-in's returned units as back on the shelf", async () => {
    // All 10 went out on an ONGOING booking and 7 came back: 3 are out, 7 free.
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 10,
          checkedOutQuantity: 10,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
      ],
      sessions: [
        {
          bookingId: "b1",
          assetIds: ["a1"],
          quantities: [10],
          bookingAssetIds: ["s1"],
        },
      ],
      dispositions: [
        {
          assetId: "a1",
          bookingId: "b1",
          bookingAssetId: "s1",
          category: "RETURN",
          quantity: 7,
        },
      ],
      assets: [{ id: "a1", quantity: 10 }],
    });

    const { rows, breakdown, overview } = await tooltipAndOverviewFor(
      client,
      "a1"
    );

    expect(overview).toBe(3);
    expect(rows.bookingAssets).toEqual([
      expect.objectContaining({ quantity: 3, booking: expect.anything() }),
    ]);
    expect(breakdown?.checkedOut).toBe(overview);
    expect(breakdown?.available).toBe(7);
  });

  it("drops a booking whose units have all come back, and keeps RESERVED rows", async () => {
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 4,
          checkedOutQuantity: 4,
        },
        { id: "s2", assetId: "a1", bookingId: "b2", quantity: 5 },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.OVERDUE, organizationId: ORG_ID },
        { id: "b2", status: BookingStatus.RESERVED, organizationId: ORG_ID },
      ],
      sessions: [],
      dispositions: [
        {
          assetId: "a1",
          bookingId: "b1",
          bookingAssetId: "s1",
          category: "RETURN",
          quantity: 4,
        },
      ],
      assets: [{ id: "a1", quantity: 10 }],
    });

    const { rows, breakdown, overview } = await tooltipAndOverviewFor(
      client,
      "a1"
    );

    expect(overview).toBe(0);
    expect(rows.bookingAssets).toEqual([
      expect.objectContaining({
        quantity: 5,
        booking: expect.objectContaining({ id: "b2", status: "RESERVED" }),
      }),
    ]);
    expect(breakdown?.checkedOut).toBe(0);
    expect(breakdown?.reserved).toBe(5);
  });
});

describe("the asset index badge agrees with the asset page", () => {
  /**
   * The index ships each asset's booking rows raw (booked units) and only the
   * first active one. Two active bookings for `a1`: 10 out with 4 back, and 3
   * out. `a2`'s only booking has all its units back. `a3` is INDIVIDUAL.
   */
  function indexFixture() {
    const client = createFakeClient({
      bookingAssets: [
        {
          id: "s1",
          assetId: "a1",
          bookingId: "b1",
          quantity: 10,
          checkedOutQuantity: 10,
        },
        {
          id: "s2",
          assetId: "a1",
          bookingId: "b2",
          quantity: 3,
          checkedOutQuantity: 3,
        },
        {
          id: "s3",
          assetId: "a2",
          bookingId: "b1",
          quantity: 5,
          checkedOutQuantity: 5,
        },
      ],
      bookings: [
        { id: "b1", status: BookingStatus.ONGOING, organizationId: ORG_ID },
        { id: "b2", status: BookingStatus.OVERDUE, organizationId: ORG_ID },
      ],
      sessions: [],
      dispositions: [
        {
          assetId: "a1",
          bookingId: "b1",
          bookingAssetId: "s1",
          category: "RETURN",
          quantity: 4,
        },
        {
          assetId: "a2",
          bookingId: "b1",
          bookingAssetId: "s3",
          category: "RETURN",
          quantity: 5,
        },
      ],
      assets: [
        { id: "a1", quantity: 20 },
        { id: "a2", quantity: 5 },
      ],
    });

    const b1 = { id: "b1", status: "ONGOING" };
    const indexAssets = [
      {
        id: "a1",
        type: "QUANTITY_TRACKED",
        quantity: 20,
        bookingAssets: [{ quantity: 10, assetKitId: null, booking: b1 }],
      },
      {
        id: "a2",
        type: "QUANTITY_TRACKED",
        quantity: 5,
        bookingAssets: [{ quantity: 5, assetKitId: null, booking: b1 }],
      },
      {
        id: "a3",
        type: "INDIVIDUAL",
        quantity: null,
        bookingAssets: [{ quantity: 1, assetKitId: null, booking: b1 }],
      },
    ];
    return { client, indexAssets };
  }

  it("gives each asset the same booking rows as its asset page, in one batched read", async () => {
    const { client, indexAssets } = indexFixture();

    const byAsset = await getStillOutBookingRowsByAsset(
      client as unknown as ExtendedPrismaClient,
      { assets: indexAssets, organizationId: ORG_ID }
    );
    const assetPage = await getAssetQuantityRows(
      client as unknown as ExtendedPrismaClient,
      { assetId: "a1", organizationId: ORG_ID }
    );

    // Both of a1's active bookings, although the index row carried only b1.
    expect(byAsset.get("a1")).toEqual(assetPage.bookingAssets);
    expect(byAsset.get("a1")?.map((row) => row.quantity)).toEqual([6, 3]);
    // a2 is on an active booking but nothing of it is still out.
    expect(byAsset.get("a2")).toEqual([]);
    // INDIVIDUAL assets never read these rows.
    expect(byAsset.has("a3")).toBe(false);
  });

  it("makes the badge read the netted rows over the raw ones", async () => {
    const { client, indexAssets } = indexFixture();
    const byAsset = await getStillOutBookingRowsByAsset(
      client as unknown as ExtendedPrismaClient,
      { assets: indexAssets, organizationId: ORG_ID }
    );

    const breakdown = getQuantityData({
      ...indexAssets[0],
      stillOutBookingAssets: byAsset.get("a1"),
    } as Parameters<typeof getQuantityData>[0]);

    expect(breakdown?.checkedOut).toBe(
      await computeCheckedOutForAsset(client, "a1", ORG_ID)
    );
    expect(breakdown?.checkedOut).toBe(9);
  });

  it("reads assets whose rows carry no booking slices at all (advanced mode)", async () => {
    // The advanced index ships no `bookingAssets`, so it cannot say up front
    // which assets are on an active booking: every quantity-tracked one is read.
    const { client } = indexFixture();

    const byAsset = await getStillOutBookingRowsByAsset(
      client as unknown as ExtendedPrismaClient,
      {
        assets: [
          { id: "a1", type: "QUANTITY_TRACKED" },
          { id: "a3", type: "INDIVIDUAL" },
        ],
        organizationId: ORG_ID,
      }
    );

    expect(byAsset.get("a1")?.map((row) => row.quantity)).toEqual([6, 3]);
    expect(byAsset.has("a3")).toBe(false);
  });

  it("reads nothing when no quantity-tracked asset is on an active booking", async () => {
    const { client, indexAssets } = indexFixture();

    const byAsset = await getStillOutBookingRowsByAsset(
      client as unknown as ExtendedPrismaClient,
      { assets: [indexAssets[2]], organizationId: ORG_ID }
    );

    expect(byAsset.size).toBe(0);
    expect(client.bookingAsset.findMany).not.toHaveBeenCalled();
  });
});
