/**
 * Reload decision for the kits list when it comes back into view.
 *
 * A kit's "Has out-of-service asset" chip follows its members, so the list
 * reloads on return when another screen changed an asset since the rows on
 * screen loaded (see `asset-refresh.ts`). Kept free of React so it runs under
 * the node test runner.
 *
 * @see {@link file://./../app/(tabs)/assets/kits/index.tsx} the only consumer
 * @see {@link file://./asset-refresh.ts} the cross-screen change signal
 */

/**
 * How many pages a focus of the kits list reloads, or none.
 *
 * The version is recorded only once a load succeeds, so a failed reload is
 * tried again on the next focus. The reload covers every page already on
 * screen, so an operator scrolled deep into the list stays where they were.
 *
 * @param args.changeVersion - The asset change version now
 * @param args.seenVersion - The version the rows on screen were loaded at
 * @param args.loadedPages - How many pages are on screen
 * @returns The number of pages to reload, or 0 when nothing changed
 */
export function kitsFocusReloadPages({
  changeVersion,
  seenVersion,
  loadedPages,
}: {
  changeVersion: number;
  seenVersion: number;
  loadedPages: number;
}): number {
  if (changeVersion === seenVersion) return 0;
  return Math.max(1, loadedPages);
}
