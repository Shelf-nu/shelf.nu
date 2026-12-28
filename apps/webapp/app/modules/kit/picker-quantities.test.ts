import { describe, expect, it } from "vitest";

import { quantitiesToSubmit, shownKitQuantity } from "./picker-quantities";

const bulbs = {
  id: "bulbs",
  type: "QUANTITY_TRACKED",
  quantity: 20,
  pickerMeta: { maxAllowedForThisKit: 2 },
};

describe("quantitiesToSubmit", () => {
  it("submits what the row shows for a row ticked by its checkbox", () => {
    // The checkbox records no quantity; the row shows 2 of 20.
    const submitted = quantitiesToSubmit({
      selected: [bulbs],
      quantities: {},
      initialKitQuantities: {},
    });

    expect(submitted).toEqual({ bulbs: 2 });
    expect(shownKitQuantity(bulbs, {}, {})).toBe(2);
  });

  it("keeps the operator's entry and the kit's current quantity", () => {
    const pens = { id: "pens", type: "QUANTITY_TRACKED", quantity: 50 };

    const submitted = quantitiesToSubmit({
      selected: [bulbs, pens],
      quantities: { bulbs: 1 },
      initialKitQuantities: { pens: 7 },
    });

    expect(submitted).toEqual({ bulbs: 1, pens: 7 });
  });

  it("submits an edited quantity for a member the dialog pre-selected", () => {
    // Members are seeded as `{ id, type }`, with no picker meta.
    const member = { id: "batteries", type: "QUANTITY_TRACKED" };

    expect(
      quantitiesToSubmit({
        selected: [member],
        quantities: { batteries: 6 },
        initialKitQuantities: { batteries: 10 },
      })
    ).toEqual({ batteries: 6 });
  });

  it("submits what the row shows when picker meta changed after the tick", () => {
    // Ticked when this kit could claim 2; the reloaded row now allows 5.
    const reloaded = { ...bulbs, pickerMeta: { maxAllowedForThisKit: 5 } };

    const submitted = quantitiesToSubmit({
      selected: [bulbs],
      current: [reloaded],
      quantities: {},
      initialKitQuantities: {},
    });

    expect(submitted).toEqual({
      bulbs: shownKitQuantity(reloaded, {}, {}),
    });
    expect(submitted).toEqual({ bulbs: 5 });
  });

  it("falls back to the ticked row when it is off the current page", () => {
    expect(
      quantitiesToSubmit({
        selected: [bulbs],
        current: [],
        quantities: {},
        initialKitQuantities: {},
      })
    ).toEqual({ bulbs: 2 });
  });

  it("leaves out individual assets and rows no longer selected", () => {
    const camera = { id: "camera", type: "INDIVIDUAL" };

    const submitted = quantitiesToSubmit({
      selected: [camera],
      quantities: { bulbs: 2 },
      initialKitQuantities: {},
    });

    expect(submitted).toEqual({});
  });

  it("never submits less than 1", () => {
    const empty = { ...bulbs, pickerMeta: { maxAllowedForThisKit: 0 } };

    expect(
      quantitiesToSubmit({
        selected: [empty],
        quantities: {},
        initialKitQuantities: {},
      })
    ).toEqual({ bulbs: 1 });
  });
});
