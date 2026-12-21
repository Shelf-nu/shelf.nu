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
