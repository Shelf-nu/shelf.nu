/**
 * Reloading a detail screen when the server refuses an action on it.
 *
 * A detail screen offers its actions from the record it loaded. When someone
 * changes that record elsewhere (the web, another phone), the screen keeps
 * offering what no longer applies: an asset taken out of service on the web
 * still shows "Available" and an enabled Assign Custody here. The server
 * refuses the action with a sentence that says why, but the screen behind the
 * alert must then show the state that sentence describes, so a refusal
 * reloads the record. Acceptance reloads too, as every action already does.
 *
 * Pure, and free of React Native, Expo and `@/`-aliased imports, so the
 * `lib/**` node test runner can exercise it. The caller supplies the alert
 * and the reload.
 *
 * @see {@link file://./../hooks/use-custody-actions.ts} asset custody
 * @see {@link file://./../hooks/use-kit-actions.ts} kit custody
 * @see {@link file://./../app/(tabs)/assets/[id].tsx} take out of service and put back
 */

/** What an action's request resolves to: every `api.*` call's shape. */
export type RefusableResponse = { error: string | null };

/**
 * Sends one action, then reloads the record whether the server accepted or
 * refused it. A reload that fails keeps the screen as it is: the caller's
 * reload decides that, so pass one that does not swap the screen for an
 * error state.
 *
 * @param args.request - The mutation. A throw is left to the caller.
 * @param args.reload - Reloads the record the screen shows
 * @param args.onRefused - Shows the server's sentence; runs before the reload
 *   so the alert is up while the screen behind it changes
 * @returns The server's refusal, or null once accepted
 */
export async function sendThenReload<TResponse extends RefusableResponse>({
  request,
  reload,
  onRefused,
}: {
  request: () => Promise<TResponse>;
  reload: () => Promise<void>;
  onRefused: (message: string) => void;
}): Promise<string | null> {
  const { error } = await request();
  if (error) onRefused(error);
  await reload();
  return error;
}

/**
 * Whether a detail screen swaps itself for its full error view. Only while no
 * record is on screen: a failed background reload (on focus, or after an
 * action) keeps the record that is already showing, as an asset screen does.
 *
 * @param error - The last load error, or null
 * @param loaded - Whether a record is on screen
 * @returns True when the error view replaces the screen
 */
export function showsLoadErrorScreen(
  error: string | null,
  loaded: boolean
): boolean {
  return error !== null && !loaded;
}

/** Where a detail screen shows its last load error. */
export type LoadErrorPlacement = "none" | "screen" | "banner";

/**
 * Where a detail screen shows its last load error: nowhere when there is
 * none, as the full error view while no record is on screen, and as a banner
 * over the record when one is, so a failed reload (after a refused action, or
 * on focus) keeps the record and the operator's selection visible.
 *
 * @param error - The last load error, or null
 * @param loaded - Whether a record is on screen
 * @returns Where to show the error
 */
export function loadErrorPlacement(
  error: string | null,
  loaded: boolean
): LoadErrorPlacement {
  if (error === null) return "none";
  return showsLoadErrorScreen(error, loaded) ? "screen" : "banner";
}

/** A detail record on screen, and the workspace it was loaded in. */
type HeldRecord = {
  /** Whether a record is held at all. */
  hasRecord: boolean;
  /** The workspace the held record was loaded in, or null. */
  recordOrgId: string | null;
  /** The workspace now selected, or null while none is. */
  currentOrgId: string | null | undefined;
};

/**
 * Whether the held record counts as loaded in the workspace now selected.
 * After a workspace switch a record from the other workspace does not, so a
 * focus reload always runs and nothing from that workspace is shown.
 *
 * @param args - The held record and the workspaces
 * @returns True when a record of the current workspace is held
 */
export function recordLoadedHere({
  hasRecord,
  recordOrgId,
  currentOrgId,
}: HeldRecord): boolean {
  return hasRecord && currentOrgId != null && recordOrgId === currentOrgId;
}

/** What a detail screen draws: see {@link detailScreenView}. */
export type DetailScreenView = "skeleton" | "screen" | "banner" | "content";

/**
 * What a detail screen draws for its held record and last load error:
 * - no record: the full error view (`screen`), with Retry;
 * - a record of another workspace: the skeleton while its reload runs, the
 *   full error view once that reload fails;
 * - a record of this workspace: the record, with the error in a banner over
 *   it when the last reload failed.
 *
 * @param args - The held record, the workspaces and the last load error
 * @returns The view to draw
 */
export function detailScreenView({
  error,
  ...held
}: HeldRecord & { error: string | null }): DetailScreenView {
  if (!held.hasRecord) return "screen";
  if (!recordLoadedHere(held)) return error === null ? "skeleton" : "screen";
  return error === null ? "content" : "banner";
}
