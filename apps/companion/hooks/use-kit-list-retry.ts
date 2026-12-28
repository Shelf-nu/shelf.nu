/**
 * useKitListRetry: the kits list's bookkeeping for a failed load and its
 * Retry. It remembers whether the last failure was a next page, which both
 * decides what Retry loads and holds back the next page until the operator
 * asks again (see `mayLoadMoreKits` and `nextMoreFailed` in
 * `lib/kit-list-refresh.ts`).
 *
 * The screen's own events go through `record`, so the screen keeps only the
 * calls and these rules stay in one tested place.
 *
 * @see {@link file://../app/(tabs)/assets/kits/index.tsx}
 * @see {@link file://../lib/kit-list-refresh.ts}
 */
import { useCallback, useRef } from "react";
import {
  kitRetryMode,
  nextMoreFailed,
  type KitListEvent,
} from "@/lib/kit-list-refresh";

/** The bookkeeping, and what Retry loads. */
type UseKitListRetryReturn = {
  /** Records what happened to the list: a load's outcome, a drag, a reload. */
  record: (event: KitListEvent) => void;
  /** Whether a next page failed since the operator last asked again. */
  moreFailed: () => boolean;
  /**
   * For the banner's Retry: the mode to load (the next page after a failed
   * load-more, page 1 after any other failure). Lifts the hold on the next
   * page, as the operator has asked again.
   */
  takeRetryMode: () => "more" | "refresh";
};

/**
 * Tracks the kits list's failed load and what its Retry loads.
 *
 * @returns The bookkeeping and the Retry mode
 */
export function useKitListRetry(): UseKitListRetryReturn {
  // Set when a next page fails, cleared when the operator drags the list,
  // taps Retry or a load succeeds.
  const moreFailedRef = useRef(false);

  const record = useCallback((event: KitListEvent) => {
    moreFailedRef.current = nextMoreFailed(event);
  }, []);

  const moreFailed = useCallback(() => moreFailedRef.current, []);

  const takeRetryMode = useCallback(() => {
    const mode = kitRetryMode(moreFailedRef.current);
    moreFailedRef.current = nextMoreFailed("retry");
    return mode;
  }, []);

  return { record, moreFailed, takeRetryMode };
}
