/**
 * Takes or chooses one photo for a photo flow (new asset, asset photo, audit
 * evidence).
 *
 * Asks for camera or photo access, opens the picker once access is granted,
 * and tells the person when it cannot: a refusal gets the "Permission
 * needed" notice, a step that rejects is reported to Sentry and gets the
 * "Could not open" notice. The decisions live in `./picker-failure.ts`, which
 * `node:test` covers; this module only wires them to Expo and `Alert`.
 *
 * The image picker module is passed in because each screen loads it lazily
 * (a dev client built without it must still start).
 *
 * @see {@link file://./picker-failure.ts}
 */
import { Alert } from "react-native";
import type * as ImagePickerModule from "expo-image-picker";
import {
  openPicker,
  pickerNoticeFor,
  type PickerSource,
} from "./picker-failure";
import { reportPickerFailure } from "./sentry";

/**
 * Asks for access and opens the camera or photo library.
 *
 * @param picker - The loaded `expo-image-picker` module
 * @param source - The camera or the photo library
 * @param options - The picker options for this flow
 * @returns What the picker returned (a cancel included), or null when it did
 *   not open; the person has already been told why
 */
export async function pickPhoto(
  picker: typeof ImagePickerModule,
  source: PickerSource,
  options: ImagePickerModule.ImagePickerOptions
): Promise<ImagePickerModule.ImagePickerResult | null> {
  const opening = await openPicker(source, {
    requestAccess: () =>
      source === "camera"
        ? picker.requestCameraPermissionsAsync()
        : picker.requestMediaLibraryPermissionsAsync(),
    launch: () =>
      source === "camera"
        ? picker.launchCameraAsync(options)
        : picker.launchImageLibraryAsync(options),
    report: reportPickerFailure,
  });

  const notice = pickerNoticeFor(opening, source);
  if (notice) Alert.alert(notice.title, notice.message);
  return opening.kind === "opened" ? opening.result : null;
}
