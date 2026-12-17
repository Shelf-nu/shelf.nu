/**
 * Tests for when the booking detail refetches on focus.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./booking-refresh.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkoutSelectionStillOffered,
  BOOKING_FRESH_MS,
  shouldRefetchBookingOnFocus,
} from "./booking-refresh";

/** A loaded, clean, fresh booking with no asset change: nothing to do. */
const quiet = {
  loaded: true,
  dirty: false,
  ageMs: 5_000,
  assetChanged: false,
};

test("a loaded, fresh booking with nothing changed is not refetched", () => {
  assert.equal(shouldRefetchBookingOnFocus(quiet), false);
});

test("an asset changed elsewhere refetches a fresh booking", () => {
  // An asset put back in service from one of the booking's rows, seconds ago.
  assert.equal(
    shouldRefetchBookingOnFocus({ ...quiet, assetChanged: true }),
    true
  );
});

test("a booking marked dirty refetches even when fresh", () => {
  assert.equal(shouldRefetchBookingOnFocus({ ...quiet, dirty: true }), true);
});

test("data at or past the freshness window refetches", () => {
  assert.equal(
    shouldRefetchBookingOnFocus({ ...quiet, ageMs: BOOKING_FRESH_MS - 1 }),
    false
  );
  assert.equal(
    shouldRefetchBookingOnFocus({ ...quiet, ageMs: BOOKING_FRESH_MS }),
    true
  );
});

test("nothing loaded yet always fetches", () => {
  assert.equal(shouldRefetchBookingOnFocus({ ...quiet, loaded: false }), true);
});

test("check-out selection stays open while healthy rows can still go out", () => {
  assert.equal(
    checkoutSelectionStillOffered({
      mayCheckOut: true,
      status: "ONGOING",
      mayCheckOutNow: true,
      hasUnitsLeftToCheckOut: true,
    }),
    true
  );
});

test("check-out selection ends when the booking waits for approval again", () => {
  assert.equal(
    checkoutSelectionStillOffered({
      mayCheckOut: true,
      status: "RESERVED",
      mayCheckOutNow: false,
      hasUnitsLeftToCheckOut: true,
    }),
    false
  );
});

test("check-out selection ends when nothing is left or the booking ended", () => {
  assert.equal(
    checkoutSelectionStillOffered({
      mayCheckOut: true,
      status: "ONGOING",
      mayCheckOutNow: true,
      hasUnitsLeftToCheckOut: false,
    }),
    false
  );
  assert.equal(
    checkoutSelectionStillOffered({
      mayCheckOut: true,
      status: "COMPLETE",
      mayCheckOutNow: true,
      hasUnitsLeftToCheckOut: true,
    }),
    false
  );
});

test("check-out selection ends when the caller may no longer check the booking out", () => {
  assert.equal(
    checkoutSelectionStillOffered({
      mayCheckOut: false,
      status: "RESERVED",
      mayCheckOutNow: true,
      hasUnitsLeftToCheckOut: true,
    }),
    false
  );
});
