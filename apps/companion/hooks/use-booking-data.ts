/**
 * useBookingData: loads the booking detail screen's booking and owns the load
 * lifecycle around it: the skeleton, the pull-to-refresh spinner, the load
 * error, the focus reload, and the reset on a workspace switch. The screen
 * applies everything else a load answers (check-in and check-out ids, the
 * action flags, the selection) through `applyLoaded`.
 *
 * Loads overlap (a focus reload, a pull, the reloads after a refused action,
 * a workspace switch) and can answer in any order. Each new load abandons the
 * one in flight, so only the newest writes the screen's state, and the newest
 * load to answer ends the skeleton.
 *
 * @see {@link file://../app/(tabs)/bookings/[id].tsx}
 * @see {@link file://./use-asset-data.ts} - the asset screen's twin
 * @see {@link file://../lib/booking-refresh.ts} - when a focus reloads
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useFocusEffect } from "expo-router";
import * as Haptics from "expo-haptics";
import {
  api,
  type BookingDetail,
  type BookingDetailResponse,
  type Organization,
} from "@/lib/api";
import { announce } from "@/lib/a11y";
import { assetChangeVersion } from "@/lib/asset-refresh";
import {
  consumeBookingDirty,
  shouldRefetchBookingOnFocus,
  workspaceSwitched,
} from "@/lib/booking-refresh";
import { createLatestRequest, runNewest } from "@/lib/latest-request";
import { recordLoadedHere } from "@/lib/refresh-on-refusal";

/** What the hook needs from the screen. */
type UseBookingDataParams = {
  /** The booking to load. */
  id: string;
  /** The workspace selected now; nothing loads without one. */
  currentOrg: Organization | null;
  /**
   * Applies the rest of a successful load to the screen, after the hook has
   * stored the booking. Called with the newest answer only. Read through a
   * ref, so a new function each render does not make `fetchBooking` change.
   */
  applyLoaded: (data: BookingDetailResponse, org: Organization) => void;
};

/** The booking, its load state and the ways to load it again. */
type UseBookingDataReturn = {
  /** The last booking loaded, or null before the first one answers. */
  booking: BookingDetail | null;
  /** True while the skeleton shows. */
  isLoading: boolean;
  /** True while a pull to refresh runs. */
  isRefreshing: boolean;
  /** The newest load's error, or null. */
  error: string | null;
  /**
   * The booking held and the workspaces it and the screen are in, for
   * `detailScreenView`.
   */
  heldBooking: {
    hasRecord: boolean;
    recordOrgId: string | null;
    currentOrgId: string | undefined;
  };
  /**
   * Loads the booking.
   *
   * @returns True when this load was the newest and answered (with the
   *   booking or an error), so the caller may end its spinner; false when a
   *   newer load overtook it or it was cancelled
   */
  fetchBooking: () => Promise<boolean>;
  /** Pull to refresh, also the error view's and the banner's Retry. */
  onRefresh: () => Promise<void>;
};

/**
 * Loads the booking detail screen's booking.
 *
 * @param params - The booking id, the workspace and how to apply a load
 * @returns The booking, its load state and the ways to load it again
 */
export function useBookingData({
  id,
  currentOrg,
  applyLoaded,
}: UseBookingDataParams): UseBookingDataReturn {
  const [booking, setBooking] = useState<BookingDetail | null>(null);
  // The workspace the booking on screen was loaded in. After a workspace
  // switch the booking counts as loaded only once a reload in the new
  // workspace answers, so a failed reload never leaves the other workspace's
  // booking on screen.
  const [bookingOrgId, setBookingOrgId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyLoadedRef = useRef(applyLoaded);
  useEffect(() => {
    applyLoadedRef.current = applyLoaded;
  }, [applyLoaded]);

  const lastFetchedAt = useRef(0);
  // The asset change version the loaded booking reflects (see
  // lib/asset-refresh.ts). Recorded only once a load succeeds, so a failed
  // refetch after an asset change is retried on the next focus.
  const seenAssetVersion = useRef(assetChangeVersion());

  // Each new load abandons the one in flight, so only the newest writes.
  const bookingRequest = useRef(createLatestRequest()).current;

  const fetchBooking = useCallback(async (): Promise<boolean> => {
    if (!id || !currentOrg) return false;
    const assetVersion = assetChangeVersion();
    const {
      newest,
      value: { data, error: fetchErr },
    } = await runNewest(bookingRequest, (signal) =>
      api.booking(id, currentOrg.id, { signal })
    );
    if (!newest) return false;
    // Request cancelled (navigation): ignore
    if (!data && !fetchErr) return false;
    // The newest load to answer ends the skeleton, whichever path started
    // it: a reload after an action can overtake the focus load.
    setIsLoading(false);
    if (fetchErr || !data) {
      setError(fetchErr || "Failed to load booking");
      return true;
    }
    setError(null);
    setBooking(data.booking);
    setBookingOrgId(currentOrg.id);
    applyLoadedRef.current(data, currentOrg);
    lastFetchedAt.current = Date.now();
    seenAssetVersion.current = assetVersion;
    return true;
  }, [id, currentOrg, bookingRequest]);

  // Whether the booking held is one of the workspace now selected. After a
  // workspace switch it is not, so the focus reload always runs and the
  // screen shows nothing from the other workspace (lib/refresh-on-refusal.ts).
  const heldBooking = {
    hasRecord: booking !== null,
    recordOrgId: bookingOrgId,
    currentOrgId: currentOrg?.id,
  };
  const bookingLoadedHere = recordLoadedHere(heldBooking);

  // Every workspace switch, back to the booking's own workspace included,
  // drops the load error (it answered for the workspace left behind) and
  // marks the booking stale, so the focus reload below always runs for the
  // workspace now selected. Declared before that reload on purpose: React
  // runs effects in declaration order.
  const currentOrgId = currentOrg?.id;
  const lastOrgId = useRef(currentOrgId);
  useEffect(() => {
    if (!workspaceSwitched(lastOrgId.current, currentOrgId)) return;
    lastOrgId.current = currentOrgId;
    setError(null);
    lastFetchedAt.current = 0;
  }, [currentOrgId]);

  // Stale-while-revalidate on focus. The rules (dirty flag, asset changed
  // elsewhere, age) live in lib/booking-refresh.ts.
  useFocusEffect(
    useCallback(() => {
      const refetch = shouldRefetchBookingOnFocus({
        loaded: bookingLoadedHere,
        dirty: consumeBookingDirty(id),
        ageMs: Date.now() - lastFetchedAt.current,
        assetChanged: assetChangeVersion() !== seenAssetVersion.current,
      });
      if (!refetch) return;
      // The skeleton shows only while no booking of this workspace is held.
      setIsLoading(!bookingLoadedHere);
      // The newest load to answer ends the skeleton (see fetchBooking), so an
      // overtaken one never drops it while the newer answer is on its way.
      void fetchBooking();
    }, [fetchBooking, bookingLoadedHere, id])
  );

  const onRefresh = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setIsRefreshing(true);
    await fetchBooking();
    setIsRefreshing(false);
    announce("Content refreshed");
  };

  return {
    booking,
    isLoading,
    isRefreshing,
    error,
    heldBooking,
    fetchBooking,
    onRefresh,
  };
}
