import { useState, useEffect, useCallback, useRef } from "react";
import { useFocusEffect } from "expo-router";
import { api, type AssetDetail } from "@/lib/api";
import { announce } from "@/lib/a11y";
import { claimAssetLoad } from "@/lib/asset-load-claim";
import { assetChangeVersion, subscribeAssetChanged } from "@/lib/asset-refresh";

/**
 * A seen change version no asset ever has (versions count up from 0), so the
 * next focus reloads the asset after a quiet reload failed.
 */
const STALE_VERSION = -1;

interface UseAssetDataReturn {
  asset: AssetDetail | null;
  setAsset: React.Dispatch<React.SetStateAction<AssetDetail | null>>;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  fetchAsset: () => Promise<void>;
  /**
   * Reloads the asset and, on failure, keeps the one on screen instead of
   * switching to the error state. For a reload after a change whose own
   * confirmation is still showing.
   *
   * @returns `false` when the reload failed and the asset on screen is older
   *   than the server's, so the caller can tell the member; true once
   *   reloaded; null for a load another one overtook (see `ReloadResult` in
   *   lib/refresh-on-refusal.ts)
   */
  refetchQuietly: () => Promise<boolean | null>;
  /**
   * The error view's Retry: clears the error, shows the skeleton and loads
   * again. Only the newest load to answer ends the skeleton.
   */
  retryLoad: () => void;
  onRefresh: () => Promise<void>;
}

/**
 * Owns the data fetch + lifecycle for the asset-detail screen.
 *
 * Both `assetId` and `orgId` are required by the underlying API; the hook
 * is tolerant of `orgId` being briefly `undefined` (e.g. while the
 * `OrgProvider` hydrates `currentOrg` after sign-in) by keeping
 * `isLoading: true` and deferring the fetch until the value arrives.
 * Without this guard the screen would flash a stale "Asset not found"
 * error state in the gap between first render and org-context resolution.
 *
 * @param assetId - Identifier of the asset to fetch.
 * @param orgId - Caller's current workspace id. When `undefined`, the
 *   hook waits (keeps `isLoading: true`, no fetch fired, no error set).
 *   Once it becomes defined the fetch runs automatically via the effect
 *   dependency.
 * @returns The current asset / loading / error state plus stable
 *   imperative setters for downstream callers that need to refresh or
 *   override.
 */
export function useAssetData(
  assetId: string,
  orgId: string | undefined
): UseAssetDataReturn {
  const [asset, setAsset] = useState<AssetDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Identity of the newest asset request. Every load (mount, pull-to-refresh,
  // an action's reload, the focus refetch below) takes the next number, and
  // only the newest may write state, so an older answer that lands late
  // never replaces a newer one.
  const latestRequest = useRef(0);

  // Whether an asset is on screen. A quiet failure may only stay quiet when
  // there is something to keep showing. It follows the `asset` state rather
  // than the loads, because callers also set the asset through `setAsset`.
  const hasAsset = useRef(false);
  useEffect(() => {
    hasAsset.current = asset !== null;
  }, [asset]);

  // The asset-change version this screen's data reflects (see
  // lib/asset-refresh.ts). Read before each fetch starts, so a change saved
  // while a request is in flight still triggers the next focus refetch.
  const seenChangeVersion = useRef(assetChangeVersion(assetId));

  // The workspace the screen shows now. A load started from a closure made
  // for an earlier workspace stops before taking a request number (see
  // claimAssetLoad).
  const currentOrgId = useRef(orgId);
  // why: declared above the load effects on purpose. React runs passive
  // effects in declaration order, so the ref holds the new workspace before
  // any load for it asks; moved below them, every load after a workspace
  // switch would be refused.
  useEffect(() => {
    currentOrgId.current = orgId;
  }, [orgId]);

  /**
   * Loads the asset and applies the answer if it is still the newest request.
   * Resolves `false` when it was the newest and failed, true once applied,
   * null when it was refused, overtaken or cancelled.
   * Every successful load marks the change version it started at as seen.
   *
   * The newest load to answer, quiet or not, ends the loading skeleton, so an
   * overtaken load never ends it early and a quiet one that overtook the
   * first load still ends it.
   *
   * @param quiet - On failure, keep the asset on screen instead of switching
   *   to the error state. With no asset loaded yet there is nothing to keep,
   *   so the error state shows anyway.
   */
  const loadAsset = useCallback(
    async (
      quiet: boolean,
      onClaimed?: (request: number) => void
    ): Promise<boolean | null> => {
      const request = claimAssetLoad({
        loadOrgId: orgId,
        currentOrgId: currentOrgId.current,
        latestRequest,
      });
      if (request === null || !orgId) return null;
      // Synchronous, before the first await: the caller learns the number
      // this load took, and nothing when the load was refused.
      onClaimed?.(request);
      const version = assetChangeVersion(assetId);
      const { data, error: fetchErr } = await api.asset(assetId, orgId);
      if (request !== latestRequest.current) return null;
      // The workspace may have changed while the request ran, with no newer
      // load claimed yet (the org context still hydrating): an answer about
      // the workspace left behind is never applied.
      if (orgId !== currentOrgId.current) return null;
      // Request cancelled (navigation): ignore
      if (!data && !fetchErr) return null;
      setIsLoading(false);
      if (fetchErr || !data) {
        if (quiet && hasAsset.current) {
          // The asset on screen is older than the server's: the next focus
          // loads it again, whatever the change version says.
          seenChangeVersion.current = STALE_VERSION;
          return false;
        }
        setError(fetchErr || "Failed to load asset details");
        setAsset(null);
        return false;
      }
      seenChangeVersion.current = version;
      setAsset(data.asset);
      setError(null);
      return true;
    },
    [assetId, orgId]
  );

  const fetchAsset = useCallback(async () => {
    await loadAsset(false);
  }, [loadAsset]);
  const refetchQuietly = useCallback(() => loadAsset(true), [loadAsset]);

  useEffect(() => {
    // why: when orgId is briefly undefined (org context still hydrating)
    // we deliberately do nothing — `isLoading` stays at its initial / last
    // `true` so the screen keeps showing the skeleton instead of flashing
    // an "Asset not found" error state. The effect re-runs automatically
    // when orgId resolves because `fetchAsset` closes over it.
    if (!orgId) return;
    seenChangeVersion.current = assetChangeVersion(assetId);
    setIsLoading(true);
    // The newest load to answer ends the skeleton (see loadAsset).
    void fetchAsset();
  }, [assetId, fetchAsset, orgId]);

  const retryLoad = useCallback(() => {
    setError(null);
    setIsLoading(true);
    void fetchAsset();
  }, [fetchAsset]);

  // While the screen is focused, a change another screen made to this asset
  // (the edit form, adding a code) refetches it in place. Quiet on failure:
  // the asset on screen stays rather than being swapped for the error state,
  // and the version is left unseen so the next focus tries again. The check
  // runs when focus arrives and again on every change marked while focused,
  // which covers a save that finishes after the user has already come back.
  useFocusEffect(
    useCallback(() => {
      if (!orgId) return;
      // The number of the quiet refetch this focus started, if any.
      let quietRequest: number | null = null;
      const refetchIfChanged = () => {
        if (assetChangeVersion(assetId) === seenChangeVersion.current) return;
        // The number this refetch took, if any: a refused load (made for an
        // earlier workspace) takes none, so the cleanup cannot cancel another.
        void loadAsset(true, (request) => {
          quietRequest = request;
        });
      };
      refetchIfChanged();
      const unsubscribe = subscribeAssetChanged(assetId, refetchIfChanged);
      // Leaving the screen, or a workspace switch, drops that refetch if it
      // is still the newest request; the version stays unseen for next time.
      return () => {
        unsubscribe();
        if (quietRequest !== null && latestRequest.current === quietRequest) {
          latestRequest.current += 1;
        }
      };
    }, [assetId, orgId, loadAsset])
  );

  const onRefresh = async () => {
    setIsRefreshing(true);
    await fetchAsset();
    setIsRefreshing(false);
    announce("Content refreshed");
  };

  return {
    asset,
    setAsset,
    isLoading,
    isRefreshing,
    error,
    fetchAsset,
    refetchQuietly,
    retryLoad,
    onRefresh,
  };
}
