/**
 * Tests for which filter chip a swipe lands on.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./swipe-filter-index.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { nextSwipeFilterIndex } from "./swipe-filter-index";

test("with 5 chips, a swipe past the last chip wraps to the first", () => {
  assert.equal(
    nextSwipeFilterIndex({
      current: 4,
      count: 5,
      direction: "next",
      wrap: true,
    }),
    0
  );
});

test("with 6 chips, the same swipe reaches the sixth chip", () => {
  // The "Out of service" chip arrives after load: the live count reaches it.
  assert.equal(
    nextSwipeFilterIndex({
      current: 4,
      count: 6,
      direction: "next",
      wrap: true,
    }),
    5
  );
  assert.equal(
    nextSwipeFilterIndex({
      current: 5,
      count: 6,
      direction: "next",
      wrap: true,
    }),
    0
  );
});

test("a swipe back from the first chip wraps to the last of the live count", () => {
  assert.equal(
    nextSwipeFilterIndex({
      current: 0,
      count: 5,
      direction: "previous",
      wrap: true,
    }),
    4
  );
  assert.equal(
    nextSwipeFilterIndex({
      current: 0,
      count: 6,
      direction: "previous",
      wrap: true,
    }),
    5
  );
});

test("without wrap, the ends hold", () => {
  assert.equal(
    nextSwipeFilterIndex({
      current: 5,
      count: 6,
      direction: "next",
      wrap: false,
    }),
    5
  );
  assert.equal(
    nextSwipeFilterIndex({
      current: 0,
      count: 6,
      direction: "previous",
      wrap: false,
    }),
    0
  );
});
