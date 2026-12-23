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
  selectModeAfterReload,
  workspaceSwitched,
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

// ---------------------------------------------------------------------------
// A workspace round trip
// ---------------------------------------------------------------------------

test("switching to another workspace and back resets the screen both times", () => {
  assert.equal(workspaceSwitched("org-a", "org-b"), true);
  // Back to the booking's own workspace: B's error must not stay over A's
  // booking, so this is a switch too.
  assert.equal(workspaceSwitched("org-b", "org-a"), true);
  assert.equal(workspaceSwitched("org-a", "org-a"), false);
});

test("a booking reset by a switch is reloaded on focus though it loaded seconds ago", () => {
  // The reset marks it stale (`lastFetchedAt` 0), so its age is the whole
  // clock, past the freshness window.
  assert.equal(
    shouldRefetchBookingOnFocus({
      loaded: true,
      dirty: false,
      ageMs: Date.now() - 0,
      assetChanged: false,
    }),
    true
  );
});

// ---------------------------------------------------------------------------
// The selection mode a reload keeps
// ---------------------------------------------------------------------------

const offered = {
  checkoutStillOffered: true,
  mayRemoveItems: true,
  canCheckin: true,
};

test("a reload keeps a mode the booking still offers", () => {
  for (const mode of ["checkout", "remove", "checkin", null] as const) {
    assert.equal(selectModeAfterReload({ ...offered, mode }), mode);
  }
});

test("a reload ends check-out selection the booking no longer offers", () => {
  assert.equal(
    selectModeAfterReload({
      ...offered,
      mode: "checkout",
      checkoutStillOffered: false,
    }),
    null
  );
});

test("a reload ends removal once the member may no longer remove items", () => {
  assert.equal(
    selectModeAfterReload({
      ...offered,
      mode: "remove",
      mayRemoveItems: false,
    }),
    null
  );
});

test("a reload ends check-in selection once the server no longer offers check-in", () => {
  assert.equal(
    selectModeAfterReload({ ...offered, mode: "checkin", canCheckin: false }),
    null
  );
});

test("one action going away does not end another mode", () => {
  assert.equal(
    selectModeAfterReload({
      mode: "checkin",
      checkoutStillOffered: false,
      mayRemoveItems: false,
      canCheckin: true,
    }),
    "checkin"
  );
});
