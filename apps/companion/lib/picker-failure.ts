/**
 * What the app says when the camera or photo library fails to open after
 * access was granted.
 *
 * `ImagePicker.launchCameraAsync` and `launchImageLibraryAsync` reject when
 * the system picker cannot start (on Android also with "User rejected
 * permissions", even after the permission request said granted). Every photo
 * flow launches the picker through {@link launchPickerOrNull}, which reports
 * the failure, and shows this notice, so the person learns the photo was not
 * taken instead of nothing happening.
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

/**
 * Waits for a picker launch, turning a picker that fails to open into null.
 * The error goes to `report` first, so the failure is recorded even though
 * the person only sees the notice.
 *
 * @param source - The camera or the photo library
 * @param launch - The pending `launchCameraAsync` or `launchImageLibraryAsync`
 * @param report - Records the failure (`reportPickerFailure` in the app)
 * @returns The picker result, or null when the picker failed to open
 */
export async function launchPickerOrNull<T>(
  source: PickerSource,
  launch: Promise<T>,
  report: (source: PickerSource, error: unknown) => void
): Promise<T | null> {
  try {
    return await launch;
  } catch (error) {
    report(source, error);
    return null;
  }
}
