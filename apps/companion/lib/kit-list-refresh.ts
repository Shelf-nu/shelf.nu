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

/** How the kits list loads: see `fetchKits` in the screen. */
export type KitListLoadMode = "initial" | "refresh" | "quiet" | "more";

/** One page's answer, in the shape every `api.*` call resolves to. */
export type KitPageAnswer<T> = {
  data: { kits: T[]; page: number; totalPages: number } | null;
  error: string | null;
};

/** Where the list asks next: the page after the last one, and whether there is one. */
export type KitListCursor = { nextPage: number; hasMore: boolean };

/** The cursor of a list with no pages loaded yet. */
export const FIRST_KIT_PAGE_CURSOR: KitListCursor = {
  nextPage: 2,
  hasMore: true,
};

/** What a load of the kits list does to the screen. */
export type KitPagesOutcome<T> =
  | { kind: "aborted" }
  | {
      kind: "applied";
      rows: T[];
      error: string | null;
      cursor: KitListCursor;
      /** Whether the rows now answer the current query and change version. */
      fresh: boolean;
    };

/**
 * Merges the answers of one load of the kits list into the rows, error and
 * cursor the screen shows next.
 *
 * - An abandoned load (its signal aborted, or a page cancelled with neither
 *   data nor error) changes nothing: a newer load owns the screen.
 * - A failed page keeps the previous rows and cursor for `refresh`, `quiet`
 *   and `more`. For `initial` it clears the rows, which answered another
 *   query, and resets the cursor, so the next reload asks for one page of the
 *   new query and not the previous query's depth.
 * - Otherwise the pages are joined in order, the first copy of a kit that
 *   shifted between pages wins, `more` appends to the previous rows, and the
 *   cursor comes from the last page.
 *
 * @param args.mode - How the list loaded
 * @param args.answers - The page answers, in page order
 * @param args.aborted - Whether the load's signal was aborted
 * @param args.previous - The rows on screen
 * @param args.cursor - The cursor before the load
 * @returns What the screen applies, or `aborted`
 */
export function mergeKitPages<T extends { id: string }>({
  mode,
  answers,
  aborted,
  previous,
  cursor,
}: {
  mode: KitListLoadMode;
  answers: readonly KitPageAnswer<T>[];
  aborted: boolean;
  previous: readonly T[];
  cursor: KitListCursor;
}): KitPagesOutcome<T> {
  if (aborted || answers.some((answer) => !answer.data && !answer.error)) {
    return { kind: "aborted" };
  }

  const failed = answers.find((answer) => answer.error || !answer.data);
  if (failed) {
    const error = failed.error || "Failed to load kits";
    return mode === "initial"
      ? {
          kind: "applied",
          rows: [],
          error,
          cursor: FIRST_KIT_PAGE_CURSOR,
          fresh: false,
        }
      : { kind: "applied", rows: [...previous], error, cursor, fresh: false };
  }

  const seen = new Set<string>(
    mode === "more" ? previous.map((row) => row.id) : []
  );
  const loaded: T[] = [];
  for (const kit of answers.flatMap((answer) => answer.data?.kits ?? [])) {
    if (seen.has(kit.id)) continue;
    seen.add(kit.id);
    loaded.push(kit);
  }
  const last = answers[answers.length - 1].data!;
  return {
    kind: "applied",
    rows: mode === "more" ? [...previous, ...loaded] : loaded,
    error: null,
    cursor: { nextPage: last.page + 1, hasMore: last.page < last.totalPages },
    fresh: mode !== "more",
  };
}

/**
 * Whether reaching the end of the kits list loads the next page.
 *
 * After a failed page the list waits for the operator: a banner appearing
 * changes the content height, which fires the end-reached callback again, so
 * retrying on it would send one failing request after another. The block
 * lifts when the operator drags the list, taps Retry, or a load succeeds.
 *
 * @param args.hasMore - Whether a next page exists
 * @param args.loadingMore - Whether a page is on its way
 * @param args.resetPending - Whether a reload that replaces the rows is on its way
 * @param args.failedSinceDrag - Whether a page failed since the operator last dragged
 * @returns True when the next page should load
 */
export function mayLoadMoreKits({
  hasMore,
  loadingMore,
  resetPending,
  failedSinceDrag,
}: {
  hasMore: boolean;
  loadingMore: boolean;
  resetPending: boolean;
  failedSinceDrag: boolean;
}): boolean {
  return hasMore && !loadingMore && !resetPending && !failedSinceDrag;
}

/** What happened to the kits list, as {@link nextMoreFailed} reads it. */
export type KitListEvent =
  | "more-failed"
  | "load-succeeded"
  | "reload-started"
  | "drag"
  | "retry";

/**
 * Whether the last failure of the kits list was a next page, after an event.
 * Only a failed load-more sets it, so the banner's Retry loads the next page
 * then. Everything else clears it: a success, the operator dragging the list
 * or tapping Retry, and a reload starting (its own failure then decides what
 * Retry redoes, so Retry reloads page 1 instead of fetching a next page).
 *
 * @param event - What happened
 * @returns Whether a next page is the failure to retry
 */
export function nextMoreFailed(event: KitListEvent): boolean {
  return event === "more-failed";
}

/**
 * What the kits list's Retry loads, from {@link nextMoreFailed}'s flag: the
 * next page after a failed load-more, page 1 after any other failure.
 *
 * @param moreFailed - Whether the last failure was a next page
 * @returns The load mode Retry runs
 */
export function kitRetryMode(moreFailed: boolean): "more" | "refresh" {
  return moreFailed ? "more" : "refresh";
}
