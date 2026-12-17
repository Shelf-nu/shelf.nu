/**
 * Cross-screen "this booking changed" signal.
 *
 * Flows that mutate a booking from another screen (e.g. the scanner's
 * scan-to-add mode) mark it dirty before navigating back; the booking
 * detail's focus effect consumes the flag and bypasses its 60s
 * stale-while-revalidate gate.
 *
 * why not a router param: expo-router's `navigate` dedupes to the existing
 * screen instance WITHOUT delivering changed search params, so a
 * `?refresh=<ts>` token never reaches a mounted detail screen.
 *
 * @see {@link file://./../app/(tabs)/bookings/[id].tsx} consumer
 * @see {@link file://./../app/(tabs)/scanner.tsx} producer (scan-to-add)
 */

// A set (not a single slot) so two bookings marked dirty before either is
// consumed don't clobber each other.
const dirtyBookingIds = new Set<string>();

/** Mark a booking as mutated by another screen. */
export function markBookingDirty(id: string) {
  dirtyBookingIds.add(id);
}

/**
 * Returns true (once) if the given booking was marked dirty; clears the
 * flag so subsequent focuses fall back to the normal freshness gate.
 */
export function consumeBookingDirty(id: string): boolean {
  // Set.delete returns true iff the id was present (and removes it).
  return dirtyBookingIds.delete(id);
}

// A lifecycle mutation on the detail screen (reserve/cancel/archive/delete/
// duplicate) changes a row's status or existence, but the bookings index keeps
// its own 60s stale-while-revalidate gate. This flag lets the detail screen
// force the list to refetch on next focus instead of showing stale rows.
let bookingsListDirty = false;

/** Mark the bookings LIST as needing a refresh after a lifecycle mutation. */
export function markBookingsListDirty() {
  bookingsListDirty = true;
}

/**
 * Returns true (once) if the bookings list was marked dirty; clears the flag so
 * subsequent focuses fall back to the normal freshness gate.
 */
export function consumeBookingsListDirty(): boolean {
  if (!bookingsListDirty) return false;
  bookingsListDirty = false;
  return true;
}

/** How long a loaded booking counts as fresh when nothing marked it changed. */
export const BOOKING_FRESH_MS = 60_000;

/**
 * Whether the booking detail refetches when it comes back into view.
 *
 * It refetches when nothing is loaded yet, when another screen marked this
 * booking dirty, when any asset changed since the last load (an asset taken
 * out of service or put back from one of its rows changes what the booking
 * may do; see `lib/asset-refresh.ts`), or when the data is older than
 * {@link BOOKING_FRESH_MS}.
 *
 * @param args.loaded - Whether a booking is on screen
 * @param args.dirty - The booking's dirty flag, already consumed
 * @param args.ageMs - Time since the last successful load
 * @param args.assetChanged - Whether the asset change version moved since
 *   the last successful load
 * @returns True when the screen should refetch
 */
export function shouldRefetchBookingOnFocus({
  loaded,
  dirty,
  ageMs,
  assetChanged,
}: {
  loaded: boolean;
  dirty: boolean;
  ageMs: number;
  assetChanged: boolean;
}): boolean {
  return !loaded || dirty || assetChanged || ageMs >= BOOKING_FRESH_MS;
}

/**
 * Whether a reloaded booking still offers check-out selection.
 *
 * Selection is the progressive path, so it follows that path's conditions,
 * not the full check-out's `canCheckout`: an out-of-service member blocks
 * "Check out all" but the healthy rows can still be picked. The mode ends when
 * the booking left the active states, waits for approval again, or has nothing
 * left to go out, or the caller may no longer check it out (role or
 * ownership).
 *
 * @param args.mayCheckOut - Whether the caller may still check this booking
 *   out: the check-out permission and the booking write rule
 * @param args.status - The booking's status as reloaded
 * @param args.mayCheckOutNow - The approval view's answer as reloaded
 * @param args.hasUnitsLeftToCheckOut - Whether any row can still go out
 * @returns True when check-out selection stays open
 */
export function checkoutSelectionStillOffered({
  mayCheckOut,
  status,
  mayCheckOutNow,
  hasUnitsLeftToCheckOut,
}: {
  mayCheckOut: boolean;
  status: string;
  mayCheckOutNow: boolean;
  hasUnitsLeftToCheckOut: boolean;
}): boolean {
  return (
    mayCheckOut &&
    ["RESERVED", "ONGOING", "OVERDUE"].includes(status) &&
    mayCheckOutNow &&
    hasUnitsLeftToCheckOut
  );
}
