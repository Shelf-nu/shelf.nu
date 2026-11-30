/**
 * Tests for the units one person holds of a pool, and the "3 of 14 pcs" text.
 *
 * @see ./units-held.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { formatCountOfTotal, unitsHeldByUser } from "./units-held";

test("unitsHeldByUser: counts only the holder's own rows", () => {
  const rows = [
    { quantity: 3, custodian: { userId: "user-sam" } },
    { quantity: 9, custodian: { userId: "user-alex" } },
  ];

  assert.equal(unitsHeldByUser(rows, "user-sam"), 3);
});

test("unitsHeldByUser: adds a direct row and a kit row for the same holder", () => {
  const rows = [
    { quantity: 3, custodian: { userId: "user-sam" } },
    { quantity: 2, custodian: { userId: "user-sam" } },
  ];

  assert.equal(unitsHeldByUser(rows, "user-sam"), 5);
});

test("unitsHeldByUser: reads the holder from the nested user as well", () => {
  const rows = [{ quantity: 4, custodian: { user: { id: "user-sam" } } }];

  assert.equal(unitsHeldByUser(rows, "user-sam"), 4);
});

test("unitsHeldByUser: a holder with no account matches nobody", () => {
  const rows = [{ quantity: 4, custodian: { userId: null, user: null } }];

  assert.equal(unitsHeldByUser(rows, "user-sam"), 0);
});

test("unitsHeldByUser: 0 without rows, without a user, or without a count", () => {
  assert.equal(unitsHeldByUser(null, "user-sam"), 0);
  assert.equal(unitsHeldByUser([], "user-sam"), 0);
  assert.equal(
    unitsHeldByUser([{ quantity: 4, custodian: { userId: "user-sam" } }], null),
    0
  );
  assert.equal(
    unitsHeldByUser([{ custodian: { userId: "user-sam" } }], "user-sam"),
    0
  );
});

test("formatCountOfTotal: count, total and unit", () => {
  assert.equal(
    formatCountOfTotal({ count: 3, total: 14, unitOfMeasure: "pcs" }),
    "3 of 14 pcs"
  );
});

test("formatCountOfTotal: no unit when there is none or it is blank", () => {
  assert.equal(
    formatCountOfTotal({ count: 3, total: 14, unitOfMeasure: null }),
    "3 of 14"
  );
  assert.equal(
    formatCountOfTotal({ count: 3, total: 14, unitOfMeasure: "  " }),
    "3 of 14"
  );
});

test("formatCountOfTotal: the count alone when the total is unknown", () => {
  assert.equal(
    formatCountOfTotal({ count: 3, total: null, unitOfMeasure: "pcs" }),
    "3"
  );
});
