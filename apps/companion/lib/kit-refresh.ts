/**
 * Cross-screen "this kit changed" signal.
 *
 * A screen that changes a kit (adding a code to it) marks the kit changed
 * after a successful save. The kit detail screen, which loads on mount only,
 * compares the version it last saw with the current one when it regains
 * focus, and refetches when it moved.
 *
 * Versions rather than a consume-once flag: the same kit can be open in more
 * than one stack (the Assets tab and the Audits stack both host the kit
 * detail), and each of them must see the change. The kit twin of
 * `asset-refresh.ts`.
 *
 * Pure (no React Native, Expo or `@/` imports), so its test runs under Node.
 *
 * @see {@link file://./asset-refresh.ts} the asset twin
 * @see {@link file://./../app/(tabs)/assets/kits/[id].tsx} consumer
 * @see {@link file://./../app/(tabs)/assets/add-barcode.tsx} producer
 */

let latestVersion = 0;
const versionByKit = new Map<string, number>();
const listenersByKit = new Map<string, Set<() => void>>();

/**
 * Records that a kit was changed by another screen.
 *
 * @param id - The kit that changed
 */
export function markKitChanged(id: string) {
  latestVersion += 1;
  versionByKit.set(id, latestVersion);
  // A copy, so a listener that unsubscribes while being told is still safe.
  for (const listener of [...(listenersByKit.get(id) ?? [])]) listener();
}

/**
 * Tells a screen when one kit is marked changed, for as long as it stays
 * subscribed. A focused detail screen needs this: the focus check runs once,
 * when focus arrives, and a save that finishes after that would be missed.
 *
 * @param id - The kit to watch
 * @param listener - Called after each change to that kit
 * @returns A function that stops the calls
 */
export function subscribeKitChanged(
  id: string,
  listener: () => void
): () => void {
  const listeners = listenersByKit.get(id) ?? new Set<() => void>();
  listenersByKit.set(id, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByKit.delete(id);
  };
}

/**
 * The change version for one kit. A screen stores the value it last rendered
 * and refetches when the current value differs. `0` means nothing has been
 * marked.
 *
 * @param id - The kit to ask about
 * @returns A number that increases with every change to that kit
 */
export function kitChangeVersion(id: string): number {
  return versionByKit.get(id) ?? 0;
}
