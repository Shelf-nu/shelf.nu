/**
 * The alert for a change the server accepted whose reload after it failed:
 * the change went through, and the screen still shows the old state. One
 * place, so every screen that reloads after a change says it the same way.
 *
 * @see {@link file://./refresh-on-refusal.ts} - `SAVED_BUT_NOT_REFRESHED`,
 *   `ReloadResult`
 */
import { Alert } from "react-native";
import {
  SAVED_BUT_NOT_REFRESHED,
  type ReloadResult,
} from "@/lib/refresh-on-refusal";

/** Shows {@link SAVED_BUT_NOT_REFRESHED}. */
export function alertSavedButNotRefreshed(): void {
  Alert.alert(SAVED_BUT_NOT_REFRESHED.title, SAVED_BUT_NOT_REFRESHED.message);
}

/**
 * Reloads after an accepted change, and tells the member when that reload
 * failed (resolved `false`). An overtaken reload (null) says nothing: the
 * newer one is on its way.
 *
 * @param reload - The screen's quiet reload
 */
export async function reloadAfterChange(
  reload: () => Promise<ReloadResult>
): Promise<void> {
  if ((await reload()) === false) alertSavedButNotRefreshed();
}
