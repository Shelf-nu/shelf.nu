/**
 * Tests for the cross-screen "this kit changed" signal.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./kit-refresh.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { kitChangeVersion, markKitChanged } from "./kit-refresh";

test("a kit that was never marked has version 0", () => {
  assert.equal(kitChangeVersion("never-marked"), 0);
});

test("marking a kit moves its version", () => {
  const seen = kitChangeVersion("k1");
  markKitChanged("k1");
  assert.notEqual(kitChangeVersion("k1"), seen);
});

test("reading a version does not clear it, so every screen sees the change", () => {
  markKitChanged("k2");
  const first = kitChangeVersion("k2");
  assert.equal(kitChangeVersion("k2"), first);
});

test("marking one kit leaves another kit's version alone", () => {
  markKitChanged("k3");
  const other = kitChangeVersion("k3");
  markKitChanged("k4");
  assert.equal(kitChangeVersion("k3"), other);
});
