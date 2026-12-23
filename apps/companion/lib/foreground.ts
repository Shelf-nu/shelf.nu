/**
 * Waits until the app is on screen.
 *
 * React Native on Android drops an alert opened while the app is in the
 * background: it is not shown on return, and neither its buttons nor its
 * `onDismiss` ever fire. Anything a request has to tell or ask when its answer
 * arrives waits here first.
 */
import { AppState } from "react-native";

/**
 * @returns a promise that resolves at once while the app is on screen, or else
 *   when the user comes back to it
 */
export function whenInForeground(): Promise<void> {
  if (AppState.currentState !== "background") return Promise.resolve();
  return new Promise((resolve) => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") return;
      subscription.remove();
      resolve();
    });
  });
}
