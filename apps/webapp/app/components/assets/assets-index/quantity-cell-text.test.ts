/**
 * Tests for the simple asset list's Quantity cell text: the workspace stock
 * on the asset index, the holder's units on a person's Assets tab.
 *
 * @see {@link file://./quantity-cell-text.ts}
 */
import { describe, expect, it } from "vitest";
import { resolveQuantityCellText } from "./quantity-cell-text";

/** A 14-piece pool: Sam holds 3 directly, Alex holds 9. */
const CUSTODY = [
  { quantity: 3, custodian: { user: { id: "user-sam" } } },
  { quantity: 9, custodian: { user: { id: "user-alex" } } },
];

describe("resolveQuantityCellText", () => {
  it("shows the pool's total on the asset index", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: "pcs",
        custody: CUSTODY,
      })
    ).toBe("14 pcs");
  });

  it("shows the units the person holds on their Assets tab", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: "pcs",
        custody: CUSTODY,
        holderUserId: "user-sam",
      })
    ).toBe("3 of 14 pcs");
  });

  it("adds up every row the person holds", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: null,
        custody: [...CUSTODY, CUSTODY[0]],
        holderUserId: "user-sam",
      })
    ).toBe("6 of 14");
  });

  it("adds the units still out on the person's bookings to the units they hold", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: "pcs",
        custody: CUSTODY,
        holderUserId: "user-sam",
        unitsOutOnHolderBookings: 4,
      })
    ).toBe("7 of 14 pcs");
  });

  it("shows the units out on the person's bookings when they hold none in custody", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: "pcs",
        custody: [],
        holderUserId: "user-sam",
        unitsOutOnHolderBookings: 5,
      })
    ).toBe("5 of 14 pcs");
  });

  it("ignores booking units on the asset index, where no person is named", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: "pcs",
        custody: CUSTODY,
        unitsOutOnHolderBookings: 5,
      })
    ).toBe("14 pcs");
  });

  it("falls back to the total when the person's row carries no count", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: "pcs",
        custody: [{ custodian: { user: { id: "user-sam" } } }],
        holderUserId: "user-sam",
      })
    ).toBe("14 pcs");
  });

  it("trims the unit, and leaves a blank one out, in both forms", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: " pcs ",
        custody: CUSTODY,
      })
    ).toBe("14 pcs");
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: "  ",
        custody: CUSTODY,
      })
    ).toBe("14");
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: " pcs ",
        custody: CUSTODY,
        holderUserId: "user-sam",
      })
    ).toBe("3 of 14 pcs");
  });

  it("falls back to the total when the person holds no custody units", () => {
    expect(
      resolveQuantityCellText({
        quantity: 14,
        unitOfMeasure: "pcs",
        custody: CUSTODY,
        holderUserId: "user-kim",
      })
    ).toBe("14 pcs");
  });
});
