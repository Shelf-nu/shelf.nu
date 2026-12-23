/**
 * Tests for the unit-count formatters: the unit label and its "units" default,
 * and the "3 of 14 pcs" text.
 *
 * @see ./format.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { formatCountOfTotal, formatUnitCount } from "./format";

test("formatUnitCount: uses the supplied unit of measure", () => {
  assert.equal(formatUnitCount(10, "boxes"), "10 boxes");
});

test("formatUnitCount: defaults to 'units' when unit is missing/blank", () => {
  assert.equal(formatUnitCount(10), "10 units");
  assert.equal(formatUnitCount(10, null), "10 units");
  assert.equal(formatUnitCount(10, ""), "10 units");
  assert.equal(formatUnitCount(10, "   "), "10 units");
});

test("formatUnitCount: renders zero and singular counts verbatim", () => {
  assert.equal(formatUnitCount(0, "kg"), "0 kg");
  assert.equal(formatUnitCount(1, "pcs"), "1 pcs");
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
