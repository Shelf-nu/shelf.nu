/**
 * Tests for what a Custody tab row says about the units the user holds.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./custody-held-units.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { custodyRowLabel, heldUnitsText } from "./custody-held-units";

/** A 14-piece pool: Sam holds 3, Alex holds 9. */
const GLOVES = {
  type: "QUANTITY_TRACKED",
  quantity: 14,
  unitOfMeasure: "pcs",
  custodyList: [
    { quantity: 3, custodian: { userId: "user-sam" } },
    { quantity: 9, custodian: { userId: "user-alex" } },
  ],
};

test("a quantity-tracked row shows the user's units out of the pool", () => {
  assert.equal(heldUnitsText(GLOVES, "user-sam"), "3 of 14 pcs");
});

test("an individual asset shows no count, even with a custody entry", () => {
  const drill = {
    type: "INDIVIDUAL",
    quantity: null,
    custodyList: [{ quantity: 1, custodian: { userId: "user-sam" } }],
  };

  assert.equal(heldUnitsText(drill, "user-sam"), null);
});

test("no count when the user holds none of the pool", () => {
  assert.equal(heldUnitsText(GLOVES, "user-kim"), null);
});

test("no count when the server sent no holders list or no type", () => {
  assert.equal(
    heldUnitsText({ type: "QUANTITY_TRACKED", quantity: 14 }, "user-sam"),
    null
  );
  assert.equal(heldUnitsText({ ...GLOVES, type: undefined }, "user-sam"), null);
});

test("no count before the user is known", () => {
  assert.equal(heldUnitsText(GLOVES, undefined), null);
});

test("the row label reads the held units after the status", () => {
  assert.equal(
    custodyRowLabel({
      title: "Gloves",
      statusText: "In custody",
      heldText: "3 of 14 pcs",
      categoryName: "Safety",
      locationName: "Store",
    }),
    "Gloves, In custody, you hold 3 of 14 pcs, Safety, Store"
  );
});

test("the row label leaves out what the row does not have", () => {
  assert.equal(
    custodyRowLabel({
      title: "Drill",
      statusText: "In custody",
      heldText: null,
      categoryName: null,
      locationName: undefined,
    }),
    "Drill, In custody"
  );
});
