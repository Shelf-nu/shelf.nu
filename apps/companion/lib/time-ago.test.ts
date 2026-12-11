/**
 * Tests for the relative time the inbox and the activity show.
 *
 * @see ./time-ago.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { timeAgo } from "./time-ago";

const NOW = Date.UTC(2026, 11, 9, 18, 0, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The web's `timeAgo` (`apps/webapp/app/utils/time-ago.ts`), run in Node. */
function webTimeAgo(input: Date, now: number): string {
  const formatter = new Intl.RelativeTimeFormat("en");
  const ranges = {
    years: 3600 * 24 * 365,
    months: 3600 * 24 * 30,
    weeks: 3600 * 24 * 7,
    days: 3600 * 24,
    hours: 3600,
    minutes: 60,
    seconds: 1,
  } as const;
  const secondsElapsed = (input.getTime() - now) / 1000;
  for (const key of Object.keys(ranges) as (keyof typeof ranges)[]) {
    if (ranges[key] < Math.abs(secondsElapsed)) {
      return formatter.format(Math.round(secondsElapsed / ranges[key]), key);
    }
  }
  return "Just now";
}

test("a row reads how long ago it arrived, in the web inbox's words", () => {
  assert.equal(timeAgo(new Date(NOW - 52 * MINUTE), NOW), "52 minutes ago");
  assert.equal(
    timeAgo(new Date(NOW - 1 * MINUTE - 10 * SECOND), NOW),
    "1 minute ago"
  );
  assert.equal(timeAgo(new Date(NOW - 3 * HOUR), NOW), "3 hours ago");
  assert.equal(timeAgo(new Date(NOW - 26 * HOUR), NOW), "1 day ago");
  assert.equal(timeAgo(new Date(NOW - 9 * DAY), NOW), "1 week ago");
  assert.equal(timeAgo(new Date(NOW - 400 * DAY), NOW), "1 year ago");
  assert.equal(timeAgo(new Date(NOW - 500), NOW), "Just now");
  assert.equal(
    timeAgo(new Date(NOW - 52 * MINUTE).toISOString(), NOW),
    "52 minutes ago"
  );
});

test("the words match the web's Intl formatter for every distance", () => {
  // From a second to three years back, and a little into the future (a
  // phone clock behind the server's).
  const offsets = [
    ...Array.from({ length: 400 }, (_, i) => -Math.round(1.37 ** i * SECOND)),
    2 * SECOND,
    90 * SECOND,
    5 * HOUR,
  ].filter((offset) => Math.abs(offset) < 3 * 365 * DAY);
  for (const offset of offsets) {
    const moment = new Date(NOW + offset);
    assert.equal(
      timeAgo(moment, NOW),
      webTimeAgo(moment, NOW),
      `offset ${offset}`
    );
  }
});
