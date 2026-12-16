/**
 * Takes or chooses one photo for a photo flow (new asset, asset photo, audit
 * evidence, problem report).
 *
 * {@link askPhotoSource} asks whether to use the camera or the library.
 * {@link pickPhoto} asks for camera or photo access, opens the picker once
 * access is granted, and tells the person when it cannot: a refusal gets the
 * "Permission needed" notice, a step that rejects is reported to Sentry and
 * gets the "Could not open" notice. The decisions live in
 * `./picker-failure.ts`, which `node:test` covers; this module only wires them
 * to Expo and `Alert`.
 *
 * The image picker module is passed in because each screen loads it lazily
 * (a dev client built without it must still start).
 *
 * @see {@link file://./picker-failure.ts}
 */
import { ActionSheetIOS, Alert, Platform } from "react-native";
import type * as ImagePickerModule from "expo-image-picker";
import {
  openPicker,
  pickerNoticeFor,
  type PickerSource,
} from "./picker-failure";
import { reportPickerFailure } from "./sentry";

/** The choices, in the order both prompts list them. */
const SOURCE_CHOICES = ["Cancel", "Take Photo", "Choose from Library"];

/** The source each choice picks, by its index in {@link SOURCE_CHOICES}. */
const SOURCE_BY_CHOICE: readonly (PickerSource | null)[] = [
  null,
  "camera",
  "library",
];

/**
 * Asks whether to take a photo or choose one from the library: an action
 * sheet on iOS, an alert with the same choices on Android.
 *
 * @param prompt - The Android alert's title and message; the iOS sheet shows
 *   the choices only
 * @returns The source picked, or null on Cancel
 */
export function askPhotoSource(prompt: {
  title: string;
  message: string;
}): Promise<PickerSource | null> {
  return new Promise((resolve) => {
    const choose = (index: number) => resolve(SOURCE_BY_CHOICE[index] ?? null);
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        { options: SOURCE_CHOICES, cancelButtonIndex: 0 },
        choose
      );
      return;
    }
    Alert.alert(
      prompt.title,
      prompt.message,
      SOURCE_CHOICES.map((text, index) => ({
        text,
        style: index === 0 ? "cancel" : "default",
        onPress: () => choose(index),
      }))
    );
  });
}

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
