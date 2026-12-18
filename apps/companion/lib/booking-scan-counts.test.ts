/**
 * Tests for the booking scanner's unit counts: the cap a scan counts up to,
 * the check-in gate for pools, the request a counted list sends, and the rows
 * after a submit.
 *
 * @see {@link file://./booking-scan-counts.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BookingAsset } from "./api/types";
import {
  bookingCountRequest,
  bookingScanCap,
  quantityCheckinBlocker,
  rowsAfterCountedSubmit,
} from "./booking-scan-counts";
import { countAfterScan } from "./scan-count";

function row(overrides: Partial<BookingAsset> & { id: string }): BookingAsset {
  return {
    title: `Asset ${overrides.id}`,
    status: "AVAILABLE",
    mainImage: null,
    kitId: null,
    category: null,
    kit: null,
    ...overrides,
  };
}

const batteries = row({
  id: "bat",
  title: "ZZ Batteries",
  type: "QUANTITY_TRACKED",
  consumptionType: "TWO_WAY",
  remainingToCheckOut: 3,
  remainingToCheckIn: 10,
  dispatchedUnitsTotal: 7,
  dispositionedUnitsTotal: 2,
});
const tape = row({
  id: "tape",
  type: "QUANTITY_TRACKED",
  consumptionType: "ONE_WAY",
  remainingToCheckIn: 4,
  dispatchedUnitsTotal: 4,
  dispositionedUnitsTotal: 0,
});
const camera = row({ id: "cam", type: "INDIVIDUAL" });

describe("bookingScanCap", () => {
  it("caps a check-out at the units left to go out", () => {
    assert.equal(bookingScanCap("checkout", batteries), 3);
  });

  it("caps a check-in at the units out and not back", () => {
    assert.equal(bookingScanCap("checkin", batteries), 5);
  });

  it("does not count an individual asset or a row without counters", () => {
    assert.equal(bookingScanCap("checkout", camera), null);
    assert.equal(
      bookingScanCap("checkin", row({ id: "old", type: "QUANTITY_TRACKED" })),
      null
    );
    assert.equal(bookingScanCap("checkout", undefined), null);
  });

  it("stops repeat scans at the check-out cap", () => {
    const cap = bookingScanCap("checkout", batteries) ?? 0;
    let count: number | undefined;
    const steps = [1, 2, 3, 4].map(() => {
      const step = countAfterScan(count, cap);
      count = step.value;
      return step.kind;
    });
    assert.deepEqual(steps, ["counted", "counted", "counted", "at-limit"]);
    assert.equal(count, 3);
  });
});

describe("quantityCheckinBlocker", () => {
  it("refuses a pool with nothing out on this booking", () => {
    const nothingOut = row({
      ...batteries,
      dispatchedUnitsTotal: 2,
      dispositionedUnitsTotal: 2,
    });
    assert.deepEqual(quantityCheckinBlocker(nothingOut, nothingOut), {
      title: "Not Checked Out",
      message: '"ZZ Batteries" has no units out on this booking.',
    });
  });

  it("takes a pool with units out, whatever its status", () => {
    assert.equal(
      quantityCheckinBlocker(batteries, { ...batteries, status: "AVAILABLE" }),
      null
    );
  });

  it("leaves individual assets to the status rules", () => {
    assert.equal(quantityCheckinBlocker(camera, camera), null);
  });
});

describe("bookingCountRequest", () => {
  it("sends counted rows as quantities and the rest as bare ids", () => {
    assert.deepEqual(
      bookingCountRequest(
        "checkout",
        [{ targetId: "cam" }, { targetId: "bat", scanCount: 2 }],
        [camera, batteries]
      ),
      {
        assetIds: ["cam"],
        checkouts: [{ assetId: "bat", quantity: 2 }],
        checkins: [],
      }
    );
  });

  it("returns a pool's units and consumes a consumable's", () => {
    assert.deepEqual(
      bookingCountRequest(
        "checkin",
        [
          { targetId: "bat", scanCount: 3 },
          { targetId: "tape", scanCount: 1 },
          { targetId: "cam" },
        ],
        [batteries, tape, camera]
      ),
      {
        assetIds: ["cam"],
        checkouts: [],
        checkins: [
          { assetId: "bat", returned: 3 },
          { assetId: "tape", consumed: 1 },
        ],
      }
    );
  });
});

describe("rowsAfterCountedSubmit", () => {
  it("takes the counted units off a check-out and leaves the rest", () => {
    const [after] = rowsAfterCountedSubmit(
      "checkout",
      [batteries],
      [{ targetId: "bat", scanCount: 2 }]
    );
    assert.equal(after.remainingToCheckOut, 1);
    assert.equal(after.status, "CHECKED_OUT");
  });

  it("empties a pool sent as a bare id", () => {
    const [after] = rowsAfterCountedSubmit(
      "checkout",
      [batteries],
      [{ targetId: "bat" }]
    );
    assert.equal(after.remainingToCheckOut, 0);
  });

  it("counts returned units so the next scan sees what is still out", () => {
    const [after] = rowsAfterCountedSubmit(
      "checkin",
      [batteries],
      [{ targetId: "bat", scanCount: 3 }]
    );
    assert.equal(bookingScanCap("checkin", after), 2);
  });

  it("leaves rows that were not sent alone", () => {
    const rows = rowsAfterCountedSubmit("checkout", [batteries, camera], []);
    assert.deepEqual(rows, [batteries, camera]);
  });
});
