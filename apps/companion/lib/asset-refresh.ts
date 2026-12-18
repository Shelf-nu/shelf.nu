/**
 * Cross-screen "this asset changed" signal.
 *
 * The edit screen marks an asset changed after a successful save. Screens
 * that show asset data loaded earlier (the asset detail, which loads on mount
 * only, and the assets list, which skips refetches for 60s) compare the
 * version they last saw with the current one when they regain focus, and
 * refetch when it moved.
 *
 * Versions rather than a consume-once flag: the same asset can be open in
 * more than one stack (Assets tab and Audits tab both host the detail
 * screen), and each of them, plus the list, must see the change.
 *
 * Same purpose as `booking-refresh.ts` (see there for why a router param does
 * not work for this).
 *
 * @see {@link file://./../app/(tabs)/assets/[id].tsx} consumer (one asset)
 * @see {@link file://./../app/(tabs)/assets/index.tsx} consumer (any asset)
 * @see {@link file://./../app/(tabs)/assets/edit.tsx} producer
 */

let latestVersion = 0;
const versionByAsset = new Map<string, number>();
const listenersByAsset = new Map<string, Set<() => void>>();

/**
 * Records that an asset was changed by another screen.
 *
 * @param id - The asset that changed
 */
export function markAssetChanged(id: string) {
  latestVersion += 1;
  versionByAsset.set(id, latestVersion);
  // A copy, so a listener that unsubscribes while being told is still safe.
  for (const listener of [...(listenersByAsset.get(id) ?? [])]) listener();
}

/**
 * Tells a screen when one asset is marked changed, for as long as it stays
 * subscribed. A focused detail screen needs this: the focus check runs once,
 * when focus arrives, and a save that finishes after that would be missed.
 *
 * @param id - The asset to watch
 * @param listener - Called after each change to that asset
 * @returns A function that stops the calls
 */
export function subscribeAssetChanged(
  id: string,
  listener: () => void
): () => void {
  const listeners = listenersByAsset.get(id) ?? new Set<() => void>();
  listenersByAsset.set(id, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByAsset.delete(id);
  };
}

/**
 * The change version for one asset, or for all assets when `id` is omitted.
 * A screen stores the value it last rendered and refetches when the current
 * value differs. `0` means nothing has been marked.
 *
 * @param id - The asset to ask about; omit to ask "has any asset changed?"
 * @returns A number that increases with every change it covers
 */
export function assetChangeVersion(id?: string): number {
  if (id === undefined) return latestVersion;
  return versionByAsset.get(id) ?? 0;
}
