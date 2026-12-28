/**
 * Tests for the booking description length rule.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./booking-description.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BOOKING_DESCRIPTION_TOO_LONG_MESSAGE,
  isBookingDescriptionTooLong,
} from "./booking-description";

test("a description of exactly 5,000 characters can be saved", () => {
  assert.equal(isBookingDescriptionTooLong("a".repeat(5000)), false);
});

test("a description of 5,001 characters cannot be saved", () => {
  assert.equal(isBookingDescriptionTooLong("a".repeat(5001)), true);
});

test("a line break typed on the web counts once", () => {
  assert.equal(isBookingDescriptionTooLong("\r\n".repeat(5000)), false);
  assert.equal(isBookingDescriptionTooLong("\r\n".repeat(5001)), true);
});

test("a stored description over the limit does not block a save that leaves it alone", () => {
  const stored = "a".repeat(6000);
  assert.equal(isBookingDescriptionTooLong(stored, stored), false);
});

test("a stored description over the limit must be brought under it once it is edited", () => {
  const stored = "a".repeat(6000);
  assert.equal(isBookingDescriptionTooLong("a".repeat(5999), stored), true);
  assert.equal(isBookingDescriptionTooLong("a".repeat(5000), stored), false);
});

test("the message reads the same as the web's", () => {
  assert.equal(
    BOOKING_DESCRIPTION_TOO_LONG_MESSAGE,
    "Description must be 5,000 characters or fewer"
  );
});
