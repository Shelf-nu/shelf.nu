/**
 * Which filter chip a horizontal swipe lands on.
 *
 * Pure (no React Native, Expo or `@/` imports) so its test runs under Node.
 * The swipe hook reads the chip count live: the asset list gains its
 * "Out of service" chip after it loads, and a count captured when the hook
 * was created would leave that chip out of reach.
 *
 * @see {@link file://./use-swipe-filters.ts} the hook
 * @see ./swipe-filter-index.test.ts
 */

/**
 * The chip index after one swipe.
 *
 * @param args.current - The chip showing now
 * @param args.count - How many chips show now
 * @param args.direction - `next` for a swipe left, `previous` for a swipe right
 * @param args.wrap - Whether a swipe past either end goes round to the other
 * @returns The new index; the same index when the swipe goes nowhere
 */
export function nextSwipeFilterIndex({
  current,
  count,
  direction,
  wrap,
}: {
  current: number;
  count: number;
  direction: "next" | "previous";
  wrap: boolean;
}): number {
  if (direction === "next") {
    const next = current + 1;
    return next >= count ? (wrap ? 0 : count - 1) : next;
  }
  const previous = current - 1;
  return previous < 0 ? (wrap ? count - 1 : 0) : previous;
}
