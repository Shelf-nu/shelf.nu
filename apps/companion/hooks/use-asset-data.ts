import { useState, useEffect, useCallback, useRef } from "react";
import { useFocusEffect } from "expo-router";
import { api, type AssetDetail } from "@/lib/api";
import { announce } from "@/lib/a11y";
import { assetChangeVersion, subscribeAssetChanged } from "@/lib/asset-refresh";

interface UseAssetDataReturn {
  asset: AssetDetail | null;
  setAsset: React.Dispatch<React.SetStateAction<AssetDetail | null>>;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  setIsLoading: React.Dispatch<React.SetStateAction<boolean>>;
  fetchAsset: () => Promise<void>;
  /**
   * The error view's Retry: clears the error, shows the skeleton and loads
   * again. Only the newest load ends the skeleton.
   */
  retryLoad: () => void;
  /**
   * Reloads the asset in place. On failure the asset on screen stays instead
   * of being swapped for the error state, so it suits a reload after an
   * action, where an error screen would hide the action's own alert.
   */
  reloadAsset: () => Promise<void>;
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

  // The workspace selected now, read by loads that close over an older one.
  const currentOrgIdRef = useRef(orgId);
  currentOrgIdRef.current = orgId;

  /**
   * Loads the asset and applies the answer if it is still the newest request.
   * Every successful load marks the change version it started at as seen.
   *
   * @param quiet - On failure, keep the asset on screen instead of switching
   *   to the error state. With no asset loaded yet there is nothing to keep,
   *   so the error state shows anyway.
   * The newest load to answer, quiet or not, ends the loading skeleton, so an
   * overtaken load never ends it early and a quiet one that overtook the
   * first load still ends it.
   *
   * @returns True when this load was the newest and answered; false when a
   *   newer load overtook it, it was cancelled, or it belongs to a workspace
   *   no longer selected
   */
  const loadAsset = useCallback(
    async (quiet: boolean): Promise<boolean> => {
      // A reload kept by an action that started in another workspace (a
      // put-back finishing after a switch) neither starts nor applies.
      if (!orgId || orgId !== currentOrgIdRef.current) return false;
      const request = ++latestRequest.current;
      const version = assetChangeVersion(assetId);
      const { data, error: fetchErr } = await api.asset(assetId, orgId);
      if (request !== latestRequest.current) return false;
      if (orgId !== currentOrgIdRef.current) return false;
      // Request cancelled (navigation): ignore
      if (!data && !fetchErr) return false;
      // The newest load that answers ends the skeleton, quiet or not: a quiet
      // refetch can overtake the first load, and then no other load will.
      setIsLoading(false);
      if (fetchErr || !data) {
        if (quiet && hasAsset.current) return true;
        setError(fetchErr || "Failed to load asset details");
        setAsset(null);
      } else {
        seenChangeVersion.current = version;
        setAsset(data.asset);
        setError(null);
      }
      return true;
    },
    [assetId, orgId]
  );

  const fetchAsset = useCallback(async () => {
    await loadAsset(false);
  }, [loadAsset]);
  const reloadAsset = useCallback(async () => {
    await loadAsset(true);
  }, [loadAsset]);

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
    void loadAsset(false);
  }, [assetId, loadAsset, orgId]);

  const retryLoad = useCallback(() => {
    setError(null);
    setIsLoading(true);
    void loadAsset(false);
  }, [loadAsset]);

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
        void loadAsset(true);
        // loadAsset claims its request number before its first await.
        quietRequest = latestRequest.current;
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
    setError,
    setIsLoading,
    fetchAsset,
    retryLoad,
    reloadAsset,
    onRefresh,
  };
}
