/**
 * Tests for what the Manage assets picker reports as the user's changes.
 *
 * @see {@link file://./picker-changes.ts}
 */
import { describe, expect, it } from "vitest";
import {
  itemsRemovedByUser,
  newlyBookedItems,
  quantitiesChangedByUser,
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

describe("quantitiesChangedByUser", () => {
  it("sends nothing for a row the user did not edit", () => {
    expect(
      quantitiesChangedByUser({ "asset-gloves": 5 }, { "asset-gloves": 5 })
    ).toEqual({});
  });

  it("sends an edited quantity", () => {
    expect(
      quantitiesChangedByUser(
        { "asset-gloves": 5, "asset-tape": 2 },
        { "asset-gloves": 3, "asset-tape": 2 }
      )
    ).toEqual({ "asset-gloves": 3 });
  });

  it("sends the quantity of a row added in the picker, even when it is 1", () => {
    expect(quantitiesChangedByUser({}, { "asset-tape": 1 })).toEqual({
      "asset-tape": 1,
    });
  });

  it("sends nothing for an unticked row, whose entry is gone", () => {
    expect(quantitiesChangedByUser({ "asset-gloves": 5 }, {})).toEqual({});
  });
});

describe("withBookedQuantitiesShown", () => {
  const gloves = { assetId: "asset-gloves", quantity: 5 };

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

  it("adds no entry the form would submit: a filled-in row is not an edit", () => {
    const shown = withBookedQuantitiesShown({}, [gloves]);
    expect(shown).toEqual({ "asset-gloves": 5 });
    expect(quantitiesChangedByUser({ "asset-gloves": 1 }, {})).toEqual({});
  });
});
