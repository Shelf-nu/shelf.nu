/**
 * Whether an asset load may run, and its request number when it may.
 *
 * The asset screen numbers its loads so only the newest writes state. A load
 * started from a closure made for an earlier workspace (a report that
 * finishes after a workspace switch) must stop before it takes a number: a
 * number would cancel the current workspace's load, and its answer would
 * write the other workspace's asset.
 *
 * Pure (no React Native, Expo or `@/` imports) so `node:test` can load it.
 *
 * @see {@link file://../hooks/use-asset-data.ts}
 * @see {@link file://./asset-load-claim.test.ts}
 */

/**
 * Claims the next request number for a load, or refuses the load.
 *
 * @param args.loadOrgId - The workspace the load was created for
 * @param args.currentOrgId - The workspace the screen shows now
 * @param args.latestRequest - The screen's newest request number; advanced
 *   only when the load may run
 * @returns The load's request number, or null when the load must not run
 *   (no workspace yet, or one other than the screen's)
 */
export function claimAssetLoad({
  loadOrgId,
  currentOrgId,
  latestRequest,
}: {
  loadOrgId: string | undefined;
  currentOrgId: string | undefined;
  latestRequest: { current: number };
}): number | null {
  if (!loadOrgId || loadOrgId !== currentOrgId) return null;
  latestRequest.current += 1;
  return latestRequest.current;
}
