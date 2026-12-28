/**
 * Tests for the cross-screen "this asset changed" signal.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./asset-refresh.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assetChangeVersion,
  markAssetChanged,
  subscribeAssetChanged,
} from "./asset-refresh";

test("an asset that was never marked has version 0", () => {
  assert.equal(assetChangeVersion("never-marked"), 0);
});

test("marking an asset moves its version and the any-asset version", () => {
  const seenOne = assetChangeVersion("a1");
  const seenAny = assetChangeVersion();
  markAssetChanged("a1");
  assert.notEqual(assetChangeVersion("a1"), seenOne);
  assert.notEqual(assetChangeVersion(), seenAny);
});

test("reading a version does not clear it, so every screen sees the change", () => {
  markAssetChanged("a2");
  const first = assetChangeVersion("a2");
  assert.equal(assetChangeVersion("a2"), first);
});

test("marking one asset leaves another asset's version alone", () => {
  markAssetChanged("a3");
  const other = assetChangeVersion("a3");
  markAssetChanged("a4");
  assert.equal(assetChangeVersion("a3"), other);
});

test("a subscriber is told about each change to its asset and no other", () => {
  let calls = 0;
  const unsubscribe = subscribeAssetChanged("s1", () => {
    calls += 1;
  });
  markAssetChanged("s1");
  markAssetChanged("s2");
  markAssetChanged("s1");
  unsubscribe();
  assert.equal(calls, 2);
});

test("a subscriber sees the new version when it is told", () => {
  const before = assetChangeVersion("s3");
  let seen = before;
  const unsubscribe = subscribeAssetChanged("s3", () => {
    seen = assetChangeVersion("s3");
  });
  markAssetChanged("s3");
  unsubscribe();
  assert.notEqual(seen, before);
});

test("an unsubscribed listener is not told", () => {
  let calls = 0;
  const unsubscribe = subscribeAssetChanged("s4", () => {
    calls += 1;
  });
  unsubscribe();
  markAssetChanged("s4");
  assert.equal(calls, 0);
});
