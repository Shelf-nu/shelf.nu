/**
 * What the app says when the camera or photo library fails to open after
 * access was granted.
 *
 * `ImagePicker.launchCameraAsync` and `launchImageLibraryAsync` reject when
 * the system picker cannot start (on Android also with "User rejected
 * permissions", even after the permission request said granted). Every photo
 * flow catches that and shows this notice, so the person learns the photo
 * was not taken instead of nothing happening.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./picker-failure.test.ts}
 */

/** Which picker failed to open. */
export type PickerSource = "camera" | "library";

/**
 * The alert title and message for a picker that failed to open.
 *
 * @param source - The camera or the photo library
 * @returns The notice to show
 */
export function describePickerFailure(source: PickerSource): {
  title: string;
  message: string;
} {
  return source === "camera"
    ? {
        title: "Could not open the camera",
        message:
          "Try again. If it keeps failing, check that Shelf may use the camera in your phone's Settings.",
      }
    : {
        title: "Could not open your photos",
        message:
          "Try again. If it keeps failing, check that Shelf may use your photos in your phone's Settings.",
      };
}
