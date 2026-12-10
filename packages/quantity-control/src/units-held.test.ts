/**
 * Tests for the units one person holds of a pool.
 *
 * @see ./units-held.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { unitsHeldByUser } from "./units-held";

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

test("unitsHeldByUser: the nested user decides when a row carries both ids", () => {
  const rows = [
    {
      quantity: 4,
      custodian: { userId: "user-alex", user: { id: "user-sam" } },
    },
  ];

  assert.equal(unitsHeldByUser(rows, "user-sam"), 4);
  assert.equal(unitsHeldByUser(rows, "user-alex"), 0);
});

test("unitsHeldByUser: 0 for a single holder object in place of the rows", () => {
  // Typed as rows, but a caller's data can carry one object instead.
  const notRows = {
    custodian: { user: { id: "user-sam" } },
  } as unknown as Parameters<typeof unitsHeldByUser>[0];

  assert.equal(unitsHeldByUser(notRows, "user-sam"), 0);
});
