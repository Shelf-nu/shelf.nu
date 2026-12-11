/**
 * Unit test for `planSliceNaming`: naming the slice of every untagged
 * check-out entry and disposition log before a slice leaves a booking.
 *
 * Two promises, checked on hand-built cases and on generated bookings:
 *
 * - naming changes no slice's units out, still out or still to send, which
 *   availability and units out per source read; untagged dispositions are
 *   named by the rule those readers use;
 * - once named, removing a slice changes nothing any reader shows for the
 *   slices that stay, because nothing is left to be credited to them.
 *
 * @see {@link file://./booking-slice-unit-counts.server.ts} module under test
 */
import { describe, expect, it } from "vitest";
import {
  computeBookingSliceUnitCounts,
  planSliceNaming,
  type QtyBookingAssetRow,
  type SliceNamingPlan,
  type StoredCheckoutSession,
  type StoredDispositionLog,
} from "./booking-slice-unit-counts.server";
import {
  checkoutSessionsToLogsByAsset,
  computeSlicesRemainingToCheckOut,
  computeUnitsStillOutBySlice,
} from "./checkout-attribution";

// @vitest-environment node

const OUT_AT = new Date("2026-11-01T09:00:00Z");
const ASSET = "boards";

/** A booking's records for one asset, as the planner and the readers see them. */
type Booking = {
  rows: QtyBookingAssetRow[];
  sessions: StoredCheckoutSession[];
  logs: StoredDispositionLog[];
};

/** The booking once the plan is written. */
function applyNaming(booking: Booking, plan: SliceNamingPlan): Booking {
  const sessions = new Map(plan.sessions.map((s) => [s.id, s]));
  const parts = new Map(plan.logs.map((l) => [l.id, l.parts]));
  return {
    rows: booking.rows,
    sessions: booking.sessions.map((s) => sessions.get(s.id) ?? s),
    logs: booking.logs.flatMap((log) =>
      (parts.get(log.id) ?? [log]).map((part, i) => ({
        ...log,
        ...part,
        id: i === 0 ? log.id : `${log.id}-part${i}`,
      }))
    ),
  };
}

/** The booking once the removed slices and their named logs are gone. */
function remove(booking: Booking, removed: ReadonlySet<string>): Booking {
  return {
    rows: booking.rows.filter((row) => !removed.has(row.id)),
    // An entry naming a deleted slice stays; no reader can place it.
    sessions: booking.sessions,
    logs: booking.logs.filter(
      (log) => !log.bookingAssetId || !removed.has(log.bookingAssetId)
    ),
  };
}

/** Every figure a reader shows per slice, for the given slices. */
function read(booking: Booking, sliceIds: string[]) {
  const counts = computeBookingSliceUnitCounts({
    bookingAssetRowsByAsset: new Map([[ASSET, booking.rows]]),
    dispositionLogs: booking.logs,
    checkoutSessions: booking.sessions,
  });
  const claims =
    checkoutSessionsToLogsByAsset(booking.sessions, () => true).get(ASSET) ??
    [];
  const rows = booking.rows.map((row) => ({
    ...row,
    checkedOutAt: row.checkedOutAt ? new Date(row.checkedOutAt) : null,
    checkedInAt: null,
  }));
  const stillOut = computeUnitsStillOutBySlice({
    slices: rows,
    checkoutClaims: claims,
    dispositions: booking.logs,
  });
  const toSend = computeSlicesRemainingToCheckOut({
    slices: rows,
    checkoutClaims: claims,
    isActiveBooking: true,
  });
  return Object.fromEntries(
    sliceIds.map((id) => [
      id,
      {
        checkedOut: counts.checkedOutByBookingAsset.get(id),
        breakdown: counts.breakdownByBookingAsset.get(id),
        toSend: toSend.get(id),
        stillOut: stillOut.get(id),
      },
    ])
  );
}

/** What each slice has out, still out and still to send, for every slice. */
function readUnits(booking: Booking) {
  const all = read(
    booking,
    booking.rows.map((row) => row.id)
  );
  return Object.fromEntries(
    Object.entries(all).map(([id, { breakdown: _breakdown, ...units }]) => [
      id,
      units,
    ])
  );
}

/** Names the booking's records, then removes `removed` from it. */
function removeSlices(booking: Booking, removed: string[]) {
  const plan = planSliceNaming({
    bookingAssetRowsByAsset: new Map([[ASSET, booking.rows]]),
    checkoutSessions: booking.sessions,
    dispositionLogs: booking.logs,
  });
  const named = applyNaming(booking, plan);
  const after = remove(named, new Set(removed));
  const staying = after.rows.map((row) => row.id);
  return {
    plan,
    named,
    namedRead: read(named, staying),
    afterRead: read(after, staying),
  };
}

/** A disposition log on the booking. */
function log(
  id: string,
  quantity: number,
  extra: Partial<StoredDispositionLog> = {}
): StoredDispositionLog {
  return {
    id,
    assetId: ASSET,
    bookingAssetId: null,
    category: "RETURN",
    quantity,
    stockChange: null,
    ...extra,
  };
}

/** A slice of the asset. */
function slice(
  id: string,
  quantity: number,
  kit: boolean,
  sent: number
): QtyBookingAssetRow {
  return {
    id,
    quantity,
    assetKitId: kit ? `ak-${id}` : null,
    checkedOutAt: sent > 0 ? OUT_AT : null,
    checkedOutQuantity: sent,
  };
}

describe("planSliceNaming", () => {
  it("keeps an unnamed check-out of a removed slice off the slice that never left", () => {
    // Four units went out by phone naming no slice (credited to the loose
    // slice), came back, and the loose slice is removed.
    const booking: Booking = {
      rows: [slice("a-loose", 4, false, 4), slice("b-kit", 4, true, 0)],
      sessions: [
        { id: "s1", assetIds: [ASSET], quantities: [4], bookingAssetIds: [""] },
      ],
      logs: [log("r1", 4, { bookingAssetId: "a-loose" })],
    };

    const { plan, afterRead } = removeSlices(booking, ["a-loose"]);

    expect(plan.sessions).toEqual([
      {
        id: "s1",
        assetIds: [ASSET],
        quantities: [4],
        bookingAssetIds: ["a-loose"],
      },
    ]);
    expect(afterRead["b-kit"]).toMatchObject({
      checkedOut: 0,
      stillOut: 0,
      toSend: 4,
    });
  });

  it("takes unnamed returns credited to a removed slice off the slices that stay", () => {
    // Both slices out; 3 returns named no slice and were credited to the
    // loose slice.
    const booking: Booking = {
      rows: [slice("a-loose", 5, false, 5), slice("b-kit", 5, true, 5)],
      sessions: [],
      logs: [log("r1", 3)],
    };

    const { plan, afterRead } = removeSlices(booking, ["a-loose"]);

    expect(plan.logs).toEqual([
      {
        id: "r1",
        parts: [{ bookingAssetId: "a-loose", quantity: 3, stockChange: null }],
      },
    ]);
    expect(afterRead["b-kit"]).toMatchObject({
      stillOut: 5,
      breakdown: { returned: 0, consumed: 0, lost: 0, damaged: 0 },
    });
  });

  it("splits a log over the slices it was credited to, keeping its stock change whole", () => {
    // 5 consumed units naming no slice: 3 fill the loose slice, 2 the kit.
    const booking: Booking = {
      rows: [slice("a-loose", 3, false, 3), slice("b-kit", 4, true, 4)],
      sessions: [],
      logs: [log("c1", 5, { category: "CONSUME", stockChange: -5 })],
    };

    const { plan, namedRead, afterRead } = removeSlices(booking, ["a-loose"]);

    expect(plan.logs).toEqual([
      {
        id: "c1",
        parts: [
          { bookingAssetId: "a-loose", quantity: 3, stockChange: -3 },
          { bookingAssetId: "b-kit", quantity: 2, stockChange: -2 },
        ],
      },
    ]);
    expect(afterRead).toEqual(namedRead);
  });

  it("splits a session entry over the slices it was credited to", () => {
    const booking: Booking = {
      rows: [slice("a-loose", 2, false, 2), slice("b-kit", 3, true, 3)],
      sessions: [
        { id: "s1", assetIds: [ASSET], quantities: [5], bookingAssetIds: [""] },
      ],
      logs: [],
    };

    const { plan } = removeSlices(booking, ["a-loose"]);

    expect(plan.sessions).toEqual([
      {
        id: "s1",
        assetIds: [ASSET, ASSET],
        quantities: [2, 3],
        bookingAssetIds: ["a-loose", "b-kit"],
      },
    ]);
  });

  it("leaves units no slice has room for untagged", () => {
    const booking: Booking = {
      rows: [slice("a-loose", 2, false, 2)],
      sessions: [
        { id: "s1", assetIds: [ASSET], quantities: [3], bookingAssetIds: [""] },
      ],
      logs: [log("r1", 3)],
    };

    const { plan } = removeSlices(booking, []);

    expect(plan.sessions[0]).toMatchObject({
      assetIds: [ASSET, ASSET],
      quantities: [1, 2],
      bookingAssetIds: ["", "a-loose"],
    });
    expect(plan.logs[0].parts).toEqual([
      { bookingAssetId: "a-loose", quantity: 2, stockChange: null },
      { bookingAssetId: null, quantity: 1, stockChange: null },
    ]);
  });

  it("changes nothing when every record names its slice", () => {
    const booking: Booking = {
      rows: [slice("a-loose", 2, false, 2), slice("b-kit", 3, true, 3)],
      sessions: [
        {
          id: "s1",
          assetIds: [ASSET, ASSET],
          quantities: [2, 3],
          bookingAssetIds: ["a-loose", "b-kit"],
        },
      ],
      logs: [log("r1", 2, { bookingAssetId: "a-loose" })],
    };

    expect(removeSlices(booking, ["a-loose"]).plan).toEqual({
      sessions: [],
      logs: [],
    });
  });

  it("names a slice's returns across its trips the way availability reads them", () => {
    // The loose slice went out twice (8 units) and all 8 came back, naming no
    // slice; kit A's 4 are still out; kit B never left and is removed.
    const booking: Booking = {
      rows: [
        slice("a-loose", 4, false, 8),
        slice("b-kitA", 4, true, 4),
        slice("c-kitB", 4, true, 0),
      ],
      sessions: [],
      logs: [log("r1", 8)],
    };

    const { plan, afterRead } = removeSlices(booking, ["c-kitB"]);

    expect(plan.logs).toEqual([
      {
        id: "r1",
        parts: [{ bookingAssetId: "a-loose", quantity: 8, stockChange: null }],
      },
    ]);
    expect(afterRead["a-loose"].stillOut).toBe(0);
    expect(afterRead["b-kitA"].stillOut).toBe(4);
  });

  it("names records without changing what is out, and removal moves nothing, on generated bookings", () => {
    // A small seeded generator, so a failure names a reproducible run.
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const categories = ["RETURN", "CONSUME", "LOSS", "DAMAGE"] as const;

    for (let run = 0; run < 400; run++) {
      const rows = Array.from({ length: 2 + random(3) }, (_, i) => {
        const quantity = 1 + random(6);
        const sent =
          random(3) === 0
            ? 0
            : quantity + (random(3) === 0 ? random(quantity + 1) : 0);
        return slice(`s${i}`, quantity, random(2) === 1, sent);
      });
      const pickTag = () =>
        random(2) === 0 ? "" : rows[random(rows.length)].id;
      const sessions: StoredCheckoutSession[] = Array.from(
        { length: random(3) },
        (_, i) => {
          const entries = 1 + random(3);
          return {
            id: `cs${i}`,
            assetIds: Array.from({ length: entries }, () => ASSET),
            quantities: Array.from({ length: entries }, () => 1 + random(5)),
            bookingAssetIds: Array.from({ length: entries }, pickTag),
          };
        }
      );
      const logs = Array.from({ length: random(5) }, (_, i) => {
        const quantity = 1 + random(5);
        const category = categories[random(4)];
        return log(`l${i}`, quantity, {
          bookingAssetId: pickTag() || null,
          category,
          stockChange: category === "RETURN" ? null : -quantity,
        });
      });
      const removed = rows.filter(() => random(3) === 0).map((row) => row.id);
      if (removed.length === rows.length) continue;

      const booking = { rows, sessions, logs };
      const { plan, named, namedRead, afterRead } = removeSlices(
        booking,
        removed
      );

      expect({ run, units: readUnits(named) }).toEqual({
        run,
        units: readUnits(booking),
      });
      expect({ run, read: afterRead }).toEqual({ run, read: namedRead });
      // A split moves units between slices, never units or stock in total.
      for (const { id, parts } of plan.logs) {
        const original = logs.find((l) => l.id === id)!;
        expect(parts.reduce((sum, p) => sum + p.quantity, 0)).toBe(
          original.quantity
        );
        if (original.stockChange !== null) {
          expect(parts.reduce((sum, p) => sum + (p.stockChange ?? 0), 0)).toBe(
            original.stockChange
          );
        }
      }
    }
  });
});
