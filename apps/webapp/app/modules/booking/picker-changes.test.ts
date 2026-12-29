/**
 * Tests for what the Manage assets picker reports as the user's changes.
 *
 * @see {@link file://./picker-changes.ts}
 */
import { describe, expect, it } from "vitest";
import {
  bookedQuantitiesOfTickedRows,
  hasPickerChanges,
  hasSelectionChanges,
  itemsRemovedByUser,
  newlyBookedItems,
  withBookedQuantitiesShown,
} from "./picker-changes";

const tripod = { id: "asset-tripod" };
const camera = { id: "asset-camera" };
const lens = { id: "asset-lens" };

describe("newlyBookedItems", () => {
  it("returns the rows someone else added since the picker opened", () => {
    expect(
      newlyBookedItems([tripod, camera, lens], new Set([tripod.id, camera.id]))
    ).toEqual([lens]);
  });

  it("returns nothing when the picker knows every booked row", () => {
    expect(newlyBookedItems([tripod], new Set([tripod.id]))).toEqual([]);
  });
});

describe("itemsRemovedByUser", () => {
  it("reports a booked row the user unticked", () => {
    expect(
      itemsRemovedByUser({
        booked: [tripod, camera],
        knownIds: new Set([tripod.id, camera.id]),
        selectedIds: new Set([tripod.id]),
      })
    ).toEqual([camera]);
  });

  it("does not report a row someone else added that was never ticked", () => {
    expect(
      itemsRemovedByUser({
        booked: [tripod, lens],
        knownIds: new Set([tripod.id]),
        selectedIds: new Set([tripod.id]),
      })
    ).toEqual([]);
  });

  it("reports nothing for a ticked row that is not on the booking", () => {
    expect(
      itemsRemovedByUser({
        booked: [tripod],
        knownIds: new Set([tripod.id]),
        selectedIds: new Set([tripod.id, camera.id]),
      })
    ).toEqual([]);
  });
});

const gloves = { assetId: "asset-gloves", quantity: 5 };

describe("withBookedQuantitiesShown", () => {
  it("shows the booked quantity of a booked row with no entry", () => {
    expect(withBookedQuantitiesShown({ "asset-tape": 2 }, [gloves])).toEqual({
      "asset-tape": 2,
      "asset-gloves": 5,
    });
  });

  it("keeps an unsaved edit", () => {
    const quantities = { "asset-gloves": 3 };
    expect(withBookedQuantitiesShown(quantities, [gloves])).toBe(quantities);
  });

  it("leaves the picker's own quantities untouched", () => {
    const quantities = { "asset-tape": 2 };
    withBookedQuantitiesShown(quantities, [gloves]);
    expect(quantities).toEqual({ "asset-tape": 2 });
  });
});

describe("bookedQuantitiesOfTickedRows", () => {
  it("carries the booked quantity of a ticked row the user did not edit", () => {
    expect(
      bookedQuantitiesOfTickedRows({
        quantities: {},
        booked: [gloves],
        selectedIds: new Set(["asset-gloves"]),
      })
    ).toEqual({ "asset-gloves": 5 });
  });

  it("leaves out a row the user set a quantity on", () => {
    expect(
      bookedQuantitiesOfTickedRows({
        quantities: { "asset-gloves": 3 },
        booked: [gloves],
        selectedIds: new Set(["asset-gloves"]),
      })
    ).toEqual({});
  });

  it("leaves out an unticked row", () => {
    expect(
      bookedQuantitiesOfTickedRows({
        quantities: {},
        booked: [gloves],
        selectedIds: new Set(),
      })
    ).toEqual({});
  });
});

describe("hasPickerChanges", () => {
  const untouched = {
    removedCount: 0,
    selectedIds: new Set(["asset-gloves", tripod.id]),
    bookedIds: new Set(["asset-gloves", tripod.id]),
    quantities: {},
    booked: [gloves],
  };

  it("reports nothing for an untouched picker", () => {
    expect(hasPickerChanges(untouched)).toBe(false);
  });

  it("reports a swap, which keeps the count", () => {
    expect(
      hasPickerChanges({
        ...untouched,
        removedCount: 1,
        selectedIds: new Set(["asset-gloves", camera.id]),
      })
    ).toBe(true);
  });

  it("reports an addition", () => {
    expect(
      hasPickerChanges({
        ...untouched,
        selectedIds: new Set(["asset-gloves", tripod.id, camera.id]),
      })
    ).toBe(true);
  });

  it("reports a quantity the user changed", () => {
    expect(
      hasPickerChanges({ ...untouched, quantities: { "asset-gloves": 3 } })
    ).toBe(true);
  });

  it("reports nothing for a quantity set to what the booking holds", () => {
    expect(
      hasPickerChanges({ ...untouched, quantities: { "asset-gloves": 5 } })
    ).toBe(false);
  });
});

describe("hasSelectionChanges", () => {
  it("reports a swap, which keeps the count", () => {
    expect(
      hasSelectionChanges({
        removedCount: 1,
        selectedCount: 3,
        attachedCount: 3,
      })
    ).toBe(true);
  });

  it("reports an addition", () => {
    expect(
      hasSelectionChanges({
        removedCount: 0,
        selectedCount: 4,
        attachedCount: 3,
      })
    ).toBe(true);
  });

  it("reports nothing for an untouched picker", () => {
    expect(
      hasSelectionChanges({
        removedCount: 0,
        selectedCount: 3,
        attachedCount: 3,
      })
    ).toBe(false);
  });
});
