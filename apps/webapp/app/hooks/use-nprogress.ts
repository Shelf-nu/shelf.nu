/**
 * Global progress bar
 *
 * Drives the NProgress bar at the top of the page from route navigation and
 * from fetchers. A fetcher whose UI shows its own feedback (an optimistic
 * update, a spinner of its own) is excluded, so the bar does not flash on top
 * of it.
 */
import { useMemo, useEffect } from "react";
import NProgress from "nprogress";
import { useNavigation, useFetchers } from "react-router";
import { SOURCE_EDITOR_FETCHER_KEY_PREFIX } from "~/modules/booking/sources/source-editor";
import { RECORD_NAVIGATION_FETCHER_PREFIX } from "./use-list-context";

/** Fetcher keys that never move the progress bar. */
const excludeFetchers = [
  "asset-index-settings-show-image",
  "asset-index-settings-freeze-column",
  "updates-change",
  "audit-scan-persist",
  "archive-audit",
  "cancel-audit",
  "sidebar-toggler",
  "team-upgrade-banner",
  "managersCanEditAssets",
  "mark-record-notifications-read",
];

/**
 * Note forms' fetcher keys: each is followed by the record's id, so a note
 * still sending on one record never shows on another.
 */
export const NOTE_FETCHER_KEY_PREFIX = "add-note-";
export const LOCATION_NOTE_FETCHER_KEY_PREFIX = "add-location-note-";
export const AUDIT_NOTE_FETCHER_KEY_PREFIX = "add-audit-note-";
export const USER_NOTE_FETCHER_KEY_PREFIX = "add-user-note-";

/** Prefixes of per-item fetcher keys that never move the progress bar. */
const EXCLUDED_FETCHER_KEY_PREFIXES = [
  NOTE_FETCHER_KEY_PREFIX,
  LOCATION_NOTE_FETCHER_KEY_PREFIX,
  AUDIT_NOTE_FETCHER_KEY_PREFIX,
  USER_NOTE_FETCHER_KEY_PREFIX,
  "inline-edit-",
  "toggle-star-",
  "delete-preset-",
  "audit-asset-note-",
  "quick-image-upload-",
  "mark-update-read-",
  "mark-notification-read-",
  "scan-history-",
  "notification-preference-",
  RECORD_NAVIGATION_FETCHER_PREFIX,
  SOURCE_EDITOR_FETCHER_KEY_PREFIX,
] as const;

/**
 * Whether a fetcher is kept off the progress bar.
 *
 * @param key - The fetcher's key
 * @returns True when the fetcher's UI gives its own feedback
 */
export function isFetcherExcludedFromProgress(key: string): boolean {
  return (
    excludeFetchers.includes(key) ||
    EXCLUDED_FETCHER_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

/** Starts and completes the global progress bar. */
export function useNprogress() {
  const transition = useNavigation();

  const fetchers = useFetchers();

  const filteredFetchers = fetchers.filter(
    (fetcher) => !isFetcherExcludedFromProgress(fetcher.key)
  );

  const state = useMemo<"idle" | "loading">(
    function getGlobalState() {
      const states = [
        transition.state,
        ...filteredFetchers.map((fetcher) => fetcher.state),
      ];
      if (states.every((state) => state === "idle")) return "idle";
      return "loading";
    },
    [transition.state, filteredFetchers]
  );

  useEffect(() => {
    // waiting for the loaders of the next location so we start it
    if (state === "loading") NProgress.start();
    // when the state is idle then we can to complete the progress bar
    if (state === "idle") NProgress.done();
  }, [state]);
}
