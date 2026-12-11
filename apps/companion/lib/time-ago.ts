/**
 * How long ago something happened, in words ("52 minutes ago", "1 day ago").
 *
 * The inbox and the booking activity show this beside each row, with the
 * exact date and time for screen readers, as the web inbox does.
 *
 * MIRROR of `apps/webapp/app/utils/time-ago.ts` (`timeAgo`), which formats
 * with `Intl.RelativeTimeFormat("en")`. The phone writes the same English
 * words itself, so they never depend on the JS engine's `Intl` support;
 * `time-ago.test.ts` checks the words against `Intl` in Node.
 * Display only. Extraction target: `@shelf/datetime`.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./time-ago.test.ts}
 */

/** Each unit and its length in seconds, largest first (the web's ranges). */
const RANGES: readonly (readonly [unit: string, seconds: number])[] = [
  ["year", 3600 * 24 * 365],
  ["month", 3600 * 24 * 30],
  ["week", 3600 * 24 * 7],
  ["day", 3600 * 24],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

/**
 * How long ago (or, for a time ahead, in how long) a moment is.
 *
 * @param input - The moment, as a Date or an ISO string
 * @param now - The current time in milliseconds; defaults to the clock
 * @returns e.g. "52 minutes ago", "1 day ago", "in 2 hours", or "Just now"
 *   within a second
 */
export function timeAgo(
  input: Date | string,
  now: number = Date.now()
): string {
  const secondsElapsed = (new Date(input).getTime() - now) / 1000;
  for (const [unit, seconds] of RANGES) {
    if (seconds < Math.abs(secondsElapsed)) {
      // Rounded as the web's copy rounds; past the unit, so never zero.
      const delta = Math.round(secondsElapsed / seconds);
      const count = Math.abs(delta);
      const words = `${count} ${unit}${count === 1 ? "" : "s"}`;
      return delta < 0 ? `${words} ago` : `in ${words}`;
    }
  }
  return "Just now";
}
