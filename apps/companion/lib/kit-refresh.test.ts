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

import {
  kitChangeVersion,
  markKitChanged,
  subscribeKitChanged,
} from "./kit-refresh";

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

test("a subscriber is told about each change to its kit and no other", () => {
  let calls = 0;
  const unsubscribe = subscribeKitChanged("s1", () => {
    calls += 1;
  });
  markKitChanged("s1");
  markKitChanged("s2");
  markKitChanged("s1");
  unsubscribe();
  assert.equal(calls, 2);
});

test("a subscriber sees the new version when it is told", () => {
  const before = kitChangeVersion("s3");
  let seen = before;
  const unsubscribe = subscribeKitChanged("s3", () => {
    seen = kitChangeVersion("s3");
  });
  markKitChanged("s3");
  unsubscribe();
  assert.notEqual(seen, before);
});

test("an unsubscribed listener is not told", () => {
  let calls = 0;
  const unsubscribe = subscribeKitChanged("s4", () => {
    calls += 1;
  });
  unsubscribe();
  markKitChanged("s4");
  assert.equal(calls, 0);
});
