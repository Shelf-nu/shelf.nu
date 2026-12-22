/**
 * Which slices a booking picker may remove, and how a refusal reads.
 *
 * @see {@link file://./picker-removal-guard.ts}
 */
import { describe, expect, it } from "vitest";
import {
  describePickerRemovalBlock,
  hasPickerQuantityEdits,
  withOutItemsTicked,
  withOutQuantitiesShown,
} from "./picker-removal-guard";

const outAt = new Date("2026-12-21T07:27:00Z");
const backAt = new Date("2026-12-21T09:00:00Z");

const slice = (
  title: string,
  checkedOutAt: Date | null,
  checkedInAt: Date | null = null
) => ({ checkedOutAt, checkedInAt, asset: { title } });

describe("describePickerRemovalBlock", () => {
  it("allows removing slices that never left or came back", () => {
    expect(
      describePickerRemovalBlock([
        slice("ZZ Never Out", null),
        slice("ZZ Returned", outAt, backAt),
      ])
    ).toBeNull();
  });

  it("refuses a slice that is out, naming it", () => {
    expect(
      describePickerRemovalBlock([
        slice("ZZ Camera", outAt),
        slice("ZZ Never Out", null),
      ])
    ).toBe(
      '"ZZ Camera" is checked out on this booking, so it cannot be removed here. Check it in first, or use Remove on the booking page.'
    );
  });

  it("treats a check-in older than the latest departure as still out", () => {
    expect(
      describePickerRemovalBlock([slice("ZZ Again", backAt, outAt)])
    ).not.toBeNull();
  });

  it("names three titles and counts the rest", () => {
    const message = describePickerRemovalBlock(
      ["A", "B", "C", "D", "E"].map((t) => slice(`ZZ ${t}`, outAt))
    );
    expect(message).toBe(
      '"ZZ A", "ZZ B", "ZZ C" and 2 more are checked out on this booking, so they cannot be removed here. Check them in first, or use Remove on the booking page.'
    );
  });
});

describe("withOutItemsTicked", () => {
  type Item = { id: string };
  const camera: Item = { id: "asset-camera" };
  const lens: Item = { id: "asset-lens" };
  const tripod: Item = { id: "asset-tripod" };

  it("ticks again the out items a bulk clear unticked", () => {
    expect(withOutItemsTicked<Item>([tripod], [camera, lens])).toEqual([
      tripod,
      camera,
      lens,
    ]);
  });

  it("returns the same selection when every out item is ticked", () => {
    const selected = [camera, tripod];
    expect(withOutItemsTicked<Item>(selected, [camera])).toBe(selected);
  });

  it("never ticks an out item twice", () => {
    expect(withOutItemsTicked<Item>([camera], [camera])).toEqual([camera]);
  });
});

describe("withOutQuantitiesShown", () => {
  const gloves = {
    assetId: "asset-gloves",
    quantity: 5,
    checkedOutAt: outAt,
    checkedInAt: null,
  };

  it("shows the booked quantity of an out row whose entry was dropped on untick", () => {
    expect(withOutQuantitiesShown({ "asset-tape": 2 }, [gloves])).toEqual({
      "asset-tape": 2,
      "asset-gloves": 5,
    });
  });

  it("keeps an unsaved edit on a row that is out", () => {
    const quantities = { "asset-gloves": 3 };
    expect(withOutQuantitiesShown(quantities, [gloves])).toBe(quantities);
  });

  it("leaves an unticked row that is not out without a quantity", () => {
    const quantities = {};
    expect(
      withOutQuantitiesShown(quantities, [
        { ...gloves, checkedOutAt: null },
        { ...gloves, assetId: "asset-back", checkedInAt: backAt },
      ])
    ).toBe(quantities);
  });
});

describe("hasPickerQuantityEdits", () => {
  it("does not count a filled-in quantity as an edit, even when someone else changed it", () => {
    // Opened at 1, unticked (entry dropped), then booked at 5 and checked out
    // by someone else: the row shows the booking's 5.
    expect(
      hasPickerQuantityEdits({
        initial: { "asset-gloves": 1 },
        quantities: {},
        shown: { "asset-gloves": 5 },
      })
    ).toBe(false);
  });

  it("does not count an out row added by someone else after the picker opened", () => {
    expect(
      hasPickerQuantityEdits({
        initial: {},
        quantities: {},
        shown: { "asset-gloves": 5 },
      })
    ).toBe(false);
  });

  it("counts a quantity the user changed", () => {
    expect(
      hasPickerQuantityEdits({
        initial: { "asset-gloves": 5 },
        quantities: { "asset-gloves": 3 },
        shown: { "asset-gloves": 3 },
      })
    ).toBe(true);
  });

  it("counts an unticked row that is not out, whose quantity is gone", () => {
    // Unticked and swapped for another asset: the selection count is the
    // same, so the dropped quantity is what reports the change.
    expect(
      hasPickerQuantityEdits({
        initial: { "asset-gloves": 5 },
        quantities: {},
        shown: {},
      })
    ).toBe(true);
  });

  it("reports nothing when every row shows what it opened with", () => {
    expect(
      hasPickerQuantityEdits({
        initial: { "asset-gloves": 5 },
        quantities: { "asset-gloves": 5 },
        shown: { "asset-gloves": 5 },
      })
    ).toBe(false);
  });
});
