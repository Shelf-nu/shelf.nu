/**
 * Opening the camera or photo library, and what the app says when that fails.
 *
 * Both steps can reject: the access request (`requestCameraPermissionsAsync`,
 * `requestMediaLibraryPermissionsAsync`) when the native module cannot ask,
 * and the launch (`launchCameraAsync`, `launchImageLibraryAsync`) when the
 * system picker cannot start, on Android also with "User rejected
 * permissions" after the request said granted. Every photo flow goes through
 * {@link openPicker}, which reports a failed step, and shows the failure
 * notice, so the person learns the photo was not taken instead of nothing
 * happening.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./picker-failure.test.ts}
 */

/** Which picker to open: the camera or the photo library. */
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

/** The step of opening a picker that failed. */
export type PickerStep = "permission" | "launch";

/** Records a failed step (`reportPickerFailure` in the app). */
export type PickerFailureReporter = (
  source: PickerSource,
  step: PickerStep,
  error: unknown
) => void;

/** How opening a picker ended. */
export type PickerOpening<Result> =
  /** The person refused access; nothing was launched. */
  | { kind: "denied" }
  /** A step rejected; it was reported, and the failure notice is due. */
  | { kind: "failed"; step: PickerStep }
  /** The picker ran; `result` is what it returned, a cancel included. */
  | { kind: "opened"; result: Result };

/**
 * Asks for access, then launches the picker, turning a step that rejects into
 * a reported `failed` outcome. The launch starts only once access is granted.
 *
 * @param source - The camera or the photo library
 * @param steps - Starts the access request, starts the launch, and records a
 *   failed step
 * @returns How opening the picker ended
 */
export async function openPicker<Result>(
  source: PickerSource,
  steps: {
    requestAccess: () => Promise<{ granted: boolean }>;
    launch: () => Promise<Result>;
    report: PickerFailureReporter;
  }
): Promise<PickerOpening<Result>> {
  let access: { granted: boolean };
  try {
    access = await steps.requestAccess();
  } catch (error) {
    steps.report(source, "permission", error);
    return { kind: "failed", step: "permission" };
  }
  if (!access.granted) return { kind: "denied" };

  try {
    return { kind: "opened", result: await steps.launch() };
  } catch (error) {
    steps.report(source, "launch", error);
    return { kind: "failed", step: "launch" };
  }
}
