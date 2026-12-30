/**
 * Tests for the audit result split both apps report: how a located line
 * reads, and the line counts it splits.
 *
 * @see ./audit-result.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  auditLineCountsFromRows,
  locatedLineKind,
  summarizeAudit,
  type AuditResultRow,
} from "./audit-result";

test("locatedLineKind: an individual asset is found", () => {
  assert.equal(
    locatedLineKind({ expectedQuantity: null, foundQuantity: null }),
    "found"
  );
  assert.equal(
    locatedLineKind({ expectedQuantity: undefined, foundQuantity: undefined }),
    "found"
  );
});

test("locatedLineKind: a pool counted below what was expected is counted short", () => {
  assert.equal(
    locatedLineKind({ expectedQuantity: 2, foundQuantity: 1 }),
    "countedShort"
  );
  assert.equal(
    locatedLineKind({ expectedQuantity: 2, foundQuantity: 0 }),
    "countedShort"
  );
});

test("locatedLineKind: a pool counted at or above what was expected is found", () => {
  assert.equal(
    locatedLineKind({ expectedQuantity: 2, foundQuantity: 2 }),
    "found"
  );
  assert.equal(
    locatedLineKind({ expectedQuantity: 2, foundQuantity: 3 }),
    "found"
  );
});

test("locatedLineKind: a pool without a count is not counted", () => {
  assert.equal(
    locatedLineKind({ expectedQuantity: 2, foundQuantity: null }),
    "notCounted"
  );
});

test("summarizeAudit: splits the located lines and leaves unexpected pools alone", () => {
  const rows: AuditResultRow[] = [
    { expected: true, status: "FOUND", expectedQuantity: 2, foundQuantity: 1 },
    {
      expected: true,
      status: "FOUND",
      expectedQuantity: 3,
      foundQuantity: null,
    },
    {
      expected: true,
      status: "FOUND",
      expectedQuantity: null,
      foundQuantity: null,
    },
    {
      expected: true,
      status: "PENDING",
      expectedQuantity: null,
      foundQuantity: null,
    },
    // A pool the audit did not expect, counted at 1 of a pool of 5: it stays
    // unexpected and is never counted short.
    {
      expected: false,
      status: "UNEXPECTED",
      expectedQuantity: 5,
      foundQuantity: 1,
    },
    // The expected flag decides, not the status: an unexpected row marked
    // FOUND is still not split.
    { expected: false, status: "FOUND", expectedQuantity: 4, foundQuantity: 0 },
  ];
  const result = summarizeAudit({
    lines: auditLineCountsFromRows(rows),
    rows,
    isAuditCompleted: false,
  });
  assert.equal(result.expected, 4);
  assert.equal(result.located, 3);
  assert.equal(result.found, 1);
  assert.equal(result.countedShort, 1);
  assert.equal(result.notCounted, 1);
  assert.equal(result.missing, 1);
  assert.equal(result.unexpected, 2);
});
