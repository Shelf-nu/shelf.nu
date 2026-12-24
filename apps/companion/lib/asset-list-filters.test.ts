/**
 * Tests for the filter chips of the asset list and the kits list.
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
  keptFilterIndex,
} from "./asset-list-filters";
import { kitBadgeState } from "./out-of-service";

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

test("on the kits list a chip says a state as the kit badge does", () => {
  const badgeWords = [
    kitBadgeState({ status: "AVAILABLE", hasOutOfServiceMember: false }),
    kitBadgeState({ status: "IN_CUSTODY", hasOutOfServiceMember: false }),
    kitBadgeState({ status: "CHECKED_OUT", hasOutOfServiceMember: false }),
    kitBadgeState({ status: "AVAILABLE", hasOutOfServiceMember: true }),
  ].map((badge) => badge.label);
  assert.deepEqual(
    assetListFilters(true)
      .filter((filter) => filter.status)
      .map((filter) => filter.label),
    badgeWords
  );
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

test("a chip that goes away falls back to All, and coming back does not reselect it", () => {
  const outOfServiceIndex = assetListFilters(true).length - 1;
  // Workspace B's rows do not carry the state yet: five chips.
  const stored = keptFilterIndex(
    outOfServiceIndex,
    assetListFilters(false).length
  );
  assert.equal(stored, 0);
  // B's rows then carry it and the sixth chip returns; the stored choice holds.
  assert.equal(keptFilterIndex(stored, assetListFilters(true).length), 0);
});

test("a choice that still has its chip is kept", () => {
  assert.equal(
    keptFilterIndex(MY_CUSTODY_FILTER_INDEX, 5),
    MY_CUSTODY_FILTER_INDEX
  );
  assert.equal(keptFilterIndex(5, 6), 5);
});
