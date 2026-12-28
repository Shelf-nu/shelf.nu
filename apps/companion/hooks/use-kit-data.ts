/**
 * useKitData: loads the kit detail screen's kit and owns its load lifecycle:
 * the spinner, the pull-to-refresh spinner, the load error, the reload on
 * every focus, and the reload when another screen changes the kit.
 *
 * Loads overlap and can answer in any order. Each new load abandons the one
 * in flight, so only the newest writes the screen's state, and the newest
 * load to answer ends every spinner.
 *
 * @see {@link file://../app/(tabs)/assets/kits/[id].tsx}
 * @see {@link file://./use-booking-data.ts} - the booking screen's twin
 * @see {@link file://../lib/kit-refresh.ts} - kit change versions
 */
import { useCallback, useRef, useState } from "react";
import { useFocusEffect } from "expo-router";
import { api, type Organization } from "@/lib/api";
import type { KitDetail } from "@/lib/api/types";
import { kitChangeVersion, subscribeKitChanged } from "@/lib/kit-refresh";
import { createLatestRequest, runNewest } from "@/lib/latest-request";

/** How a kit load shows itself; see `fetchKit`. */
export type KitLoadMode = "initial" | "refresh" | "focus";

/** The kit, its load state and the way to load it again. */
type UseKitDataReturn = {
  /** The kit, only while it was loaded for this kit id and workspace. */
  kit: KitDetail | null;
  /** True while the full-screen spinner shows. */
  isLoading: boolean;
  /** True while a pull to refresh runs. */
  isRefreshing: boolean;
  /** The newest load's error, or null. */
  error: string | null;
  /**
   * Loads the kit.
   *
   * @returns true once its kit is applied, false when it was the newest load
   *   and failed, null when it was overtaken or cancelled (see `ReloadResult`)
   */
  fetchKit: (mode?: KitLoadMode) => Promise<boolean | null>;
};

/**
 * Loads the kit detail screen's kit.
 *
 * @param id - The kit to load
 * @param currentOrg - The workspace selected now; nothing loads without one
 * @returns The kit, its load state and the way to load it again
 */
export function useKitData(
  id: string | undefined,
  currentOrg: Organization | null
): UseKitDataReturn {
  // The kit last loaded, with the kit id and workspace it was loaded for. It
  // shows only while both still match, so after a workspace switch a failed
  // load shows its error instead of the other workspace's kit and actions.
  const [loadedKit, setLoadedKit] = useState<{
    key: string;
    kit: KitDetail;
  } | null>(null);
  const kitKey = `${currentOrg?.id ?? ""}:${id ?? ""}`;
  const kit = loadedKit?.key === kitKey ? loadedKit.kit : null;
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The kit-change version (see lib/kit-refresh.ts) this screen's data
  // reflects. Each load reads the version before its request starts and
  // marks it seen only on success, so a change saved while a request runs,
  // or a refetch that failed, still triggers a refetch.
  const seenChangeVersion = useRef(id ? kitChangeVersion(id) : 0);
  // Loads overlap (a focus reload, a pull to refresh, the refresh after a
  // custody or location change, a refetch after another screen changed the
  // kit) and can answer in any order. Each new load abandons the one in
  // flight, so only the newest writes the screen's state.
  const kitRequest = useRef(createLatestRequest()).current;

  /**
   * Loads the kit. `initial` swaps the screen for the spinner while it runs,
   * `refresh` shows the pull-to-refresh spinner, and `focus` reloads in place,
   * so the spinner shows only while no kit is on screen yet. A failed load
   * keeps a kit already on screen (see `loadErrorPlacement`).
   *
   * Only the newest load writes its answer, error and spinners, so an older
   * response that arrives late never replaces newer data.
   *
   * @returns true once its kit is applied, false when it was the newest load
   * and failed, null when it was overtaken or cancelled (see `ReloadResult`)
   */
  const fetchKit = useCallback(
    async (mode: KitLoadMode = "initial"): Promise<boolean | null> => {
      if (!id || !currentOrg) return null;
      const version = kitChangeVersion(id);
      if (mode === "initial") setIsLoading(true);
      if (mode === "refresh") setIsRefreshing(true);
      setError(null);

      const {
        newest,
        value: { data, error: fetchErr },
      } = await runNewest(kitRequest, (signal) =>
        api.kit(id, currentOrg.id, { signal })
      );
      if (!newest) return null;
      // Request cancelled (navigation): ignore
      if (!data && !fetchErr) return null;
      const loaded = !fetchErr && !!data;
      if (!loaded) {
        setError(fetchErr || "Failed to load kit");
      } else {
        seenChangeVersion.current = version;
        setLoadedKit({ key: `${currentOrg.id}:${id}`, kit: data.kit });
      }
      // The newest load ends every spinner: the one it started, and one left
      // by a load it overtook.
      setIsLoading(false);
      setIsRefreshing(false);
      return loaded;
    },
    [id, currentOrg, kitRequest]
  );

  // Loads each time the screen comes into view. It stays mounted under a
  // member's asset screen, where the member can be taken out of service or
  // put back, which changes what the kit allows. The first focus is the
  // first load, so no mount effect fetches it twice.
  //
  // While the screen stays focused, a change another screen marks on this
  // kit (adding a code) refetches it in place, which covers a save that
  // finishes after the user has already come back.
  useFocusEffect(
    useCallback(() => {
      void fetchKit("focus");
      if (!id) return;
      const unsubscribe = subscribeKitChanged(id, () => {
        if (kitChangeVersion(id) === seenChangeVersion.current) return;
        void fetchKit("focus");
      });
      return unsubscribe;
    }, [id, fetchKit])
  );

  return { kit, isLoading, isRefreshing, error, fetchKit };
}
