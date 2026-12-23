/**
 * What "Create assets from stock" names the assets, how many it offers, and
 * what it says when nothing can be taken or when bookings plan the units.
 *
 * @see {@link file://./create-from-stock.ts}
 */
import { describe, expect, it } from "vitest";
import {
  assetsFromStockBlockedReason,
  assetsFromStockMax,
  assetsFromStockTitles,
  plannedUnitsWarning,
} from "./create-from-stock";

describe("assetsFromStockTitles", () => {
  it("keeps the typed name for one asset, trimmed", () => {
    expect(assetsFromStockTitles("  Drill  ", 1)).toEqual(["Drill"]);
  });

  it("numbers several assets from 1", () => {
    expect(assetsFromStockTitles("Drill", 3)).toEqual([
      "Drill 1",
      "Drill 2",
      "Drill 3",
    ]);
  });

  it("continues a first batch's names, repeating none", () => {
    const first = assetsFromStockTitles("Drill", 25);
    const second = assetsFromStockTitles("Drill", 25, 26);

    expect(second[0]).toBe("Drill 26");
    expect(second.at(-1)).toBe("Drill 50");
    expect(new Set([...first, ...second]).size).toBe(50);
  });

  it("can start at 0, and ignores the start number for one asset", () => {
    expect(assetsFromStockTitles("Drill", 2, 0)).toEqual([
      "Drill 0",
      "Drill 1",
    ]);
    expect(assetsFromStockTitles("Drill", 1, 7)).toEqual(["Drill"]);
  });
});

describe("assetsFromStockMax", () => {
  it("is the smallest of free units, the source's units left and the cap", () => {
    expect(assetsFromStockMax(7, 4)).toBe(4);
    expect(assetsFromStockMax(3, 5)).toBe(3);
    expect(assetsFromStockMax(40, 30)).toBe(25);
  });

  it("is zero when nothing is free or the source is empty", () => {
    expect(assetsFromStockMax(0, 5)).toBe(0);
    expect(assetsFromStockMax(5, 0)).toBe(0);
    expect(assetsFromStockMax(-2, 5)).toBe(0);
  });
});

describe("assetsFromStockBlockedReason", () => {
  const van = { label: "Van", left: 0 };

  it("says the stock is empty when it has no units at all", () => {
    expect(
      assetsFromStockBlockedReason({
        total: 0,
        free: 0,
        source: null,
        unitLabel: "reels",
      })
    ).toBe("This stock has no reels. Add some with Adjust quantity first.");
  });

  it("says what holds the units when the stock has some but none are free", () => {
    expect(
      assetsFromStockBlockedReason({
        total: 5,
        free: 0,
        source: { label: "Van", left: 5 },
        unitLabel: "reels",
      })
    ).toBe(
      "No reels are free: every unit is in custody, in a kit or reserved by a booking."
    );
  });

  it("names the source when only that place has nothing left", () => {
    expect(
      assetsFromStockBlockedReason({
        total: 5,
        free: 3,
        source: van,
        unitLabel: "reels",
      })
    ).toBe("Van has no free reels left.");
  });

  it("asks for a source when the chosen one is no longer in the stock", () => {
    const reason = (lostSource: string | null) =>
      assetsFromStockBlockedReason({
        total: 5,
        free: 3,
        source: null,
        lostSource,
        unitLabel: "reels",
      });

    expect(reason("Van")).toBe(
      "Van no longer has reels of this stock. Choose where the units come from."
    );
    expect(reason(null)).toBe("Choose where the units come from.");
  });

  it("is null when at least one unit can be taken", () => {
    expect(
      assetsFromStockBlockedReason({
        total: 5,
        free: 3,
        source: { label: "Van", left: 1 },
        unitLabel: "reels",
      })
    ).toBeNull();
  });
});

describe("plannedUnitsWarning", () => {
  /** 10 at the van, 2 of them in custody, 5 planned by bookings. */
  const source = {
    label: "Van",
    placed: 10,
    inCustody: 2,
    left: 8,
    planned: 5,
  };
  const warn = (count: number, over: Partial<typeof source> = {}) =>
    plannedUnitsWarning({
      source: { ...source, ...over },
      count,
      unitLabel: "reels",
    });

  it("is null while what stays covers the bookings' plan", () => {
    // 10 placed - 2 in custody - 3 taken = the 5 planned.
    expect(warn(3)).toBeNull();
    expect(warn(8, { planned: 0 })).toBeNull();
  });

  it("says how many units bookings plan there and what is left for them", () => {
    expect(warn(4)).toBe(
      'Bookings plan up to 5 reels from Van at one time. Taking 4 leaves 4 for them, so a booking may show "Short at Van".'
    );
  });

  it("counts units already out as placed, because the plan counts them too", () => {
    // 10 placed, 6 of them out on the booking that planned them.
    expect(warn(4, { inCustody: 0, left: 4, planned: 6 })).toBeNull();
    expect(warn(4, { inCustody: 0, left: 4, planned: 7 })).toContain(
      "Bookings plan up to 7 reels from Van"
    );
  });

  it("says nothing for a count the submit refuses", () => {
    for (const count of [0, -1, 1.5, Number.NaN, 9]) {
      expect(warn(count)).toBeNull();
    }
  });
});
