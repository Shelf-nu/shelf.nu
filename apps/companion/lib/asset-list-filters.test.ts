/**
 * Tests for the asset list's filter chips.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./asset-list-filters.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MY_CUSTODY_FILTER_INDEX,
  assetListFilters,
} from "./asset-list-filters";

test("a server without the state gets the five chips it always had", () => {
  assert.deepEqual(
    assetListFilters(false).map((filter) => [filter.label, filter.status]),
    [
      ["All", ""],
      ["My custody", ""],
      ["Available", "AVAILABLE"],
      ["In custody", "IN_CUSTODY"],
      ["Checked out", "CHECKED_OUT"],
    ]
  );
});

test("a server that knows the state adds Out of service last, sending OUT_OF_SERVICE", () => {
  const filters = assetListFilters(true);
  assert.deepEqual(filters.slice(0, 5), assetListFilters(false));
  assert.deepEqual(filters[5], {
    label: "Out of service",
    status: "OUT_OF_SERVICE",
  });
});

test("My custody keeps its index whichever chips show", () => {
  for (const supported of [false, true]) {
    assert.equal(
      assetListFilters(supported)[MY_CUSTODY_FILTER_INDEX].myCustody,
      true
    );
  }
});

test("the same answer gives the same list, so a screen's memo holds", () => {
  assert.equal(assetListFilters(true), assetListFilters(true));
  assert.equal(assetListFilters(false), assetListFilters(false));
});
