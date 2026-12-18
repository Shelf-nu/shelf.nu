/**
 * Tests for the kits list's reload-on-return decision.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./kit-list-refresh.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { kitsFocusReloadPages } from "./kit-list-refresh";

test("reloads nothing when no asset changed since the rows loaded", () => {
  assert.equal(
    kitsFocusReloadPages({ changeVersion: 3, seenVersion: 3, loadedPages: 2 }),
    0
  );
});

test("reloads every page on screen after an asset changed elsewhere", () => {
  assert.equal(
    kitsFocusReloadPages({ changeVersion: 4, seenVersion: 3, loadedPages: 3 }),
    3
  );
});

test("reloads page 1 when nothing is on screen yet", () => {
  assert.equal(
    kitsFocusReloadPages({ changeVersion: 4, seenVersion: 3, loadedPages: 0 }),
    1
  );
});
