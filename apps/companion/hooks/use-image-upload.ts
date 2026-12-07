import { useState } from "react";
import { Alert, Platform, ActionSheetIOS } from "react-native";
import * as Haptics from "expo-haptics";
import { api, type AssetDetail } from "@/lib/api";
import { describePickerFailure, openPicker } from "@/lib/picker-failure";
import { reportPickerFailure } from "@/lib/sentry";

// expo-image-picker requires native module — lazy-loaded to avoid crash
// if the dev client hasn't been rebuilt yet
let ImagePicker: typeof import("expo-image-picker") | null = null;
try {
  ImagePicker = require("expo-image-picker");
} catch {
  console.warn(
    "[useImageUpload] expo-image-picker native module not available. Rebuild dev client."
  );
}

interface UseImageUploadParams {
  assetId: string | undefined;
  orgId: string | undefined;
  fetchAsset: () => Promise<void>;
}

interface UseImageUploadReturn {
  isUploadingImage: boolean;
  pickAndUploadImage: (source: "camera" | "library") => Promise<void>;
  handleImagePress: () => void;
}

export function useImageUpload({
  assetId,
  orgId,
  fetchAsset,
}: UseImageUploadParams): UseImageUploadReturn {
  const [isUploadingImage, setIsUploadingImage] = useState(false);

  const pickAndUploadImage = async (source: "camera" | "library") => {
    if (!orgId || !assetId) return;

    if (!ImagePicker) {
      Alert.alert(
        "Rebuild Required",
        "Image picker requires a rebuilt dev client. Run: npx expo run:ios"
      );
      return;
    }

    // Asks for access, then opens the picker. A step that rejects is
    // reported, and the notice tells the person. `picker` holds the module
    // checked above, which the step callbacks cannot narrow on their own.
    const picker = ImagePicker;
    const opening = await openPicker(source, {
      requestAccess: () =>
        source === "camera"
          ? picker.requestCameraPermissionsAsync()
          : picker.requestMediaLibraryPermissionsAsync(),
      launch: () =>
        source === "camera"
          ? picker.launchCameraAsync({
              mediaTypes: ["images"],
              allowsEditing: true,
              aspect: [4, 3],
              quality: 0.8,
            })
          : picker.launchImageLibraryAsync({
              mediaTypes: ["images"],
              allowsEditing: true,
              aspect: [4, 3],
              quality: 0.8,
            }),
      report: reportPickerFailure,
    });

    if (opening.kind === "denied") {
      Alert.alert(
        "Permission needed",
        source === "camera"
          ? "Camera access is required to take photos."
          : "Photo library access is required to select images."
      );
      return;
    }
    if (opening.kind === "failed") {
      const failure = describePickerFailure(source);
      Alert.alert(failure.title, failure.message);
      return;
    }
    const result = opening.result;

    if (result.canceled || !result.assets?.[0]) return;

    const pickedImage = result.assets[0];
    setIsUploadingImage(true);

    try {
      const { error: uploadErr } = await api.updateImage(
        orgId,
        assetId,
        pickedImage.uri,
        pickedImage.mimeType || "image/jpeg"
      );

      if (uploadErr) {
        Alert.alert("Upload Failed", uploadErr);
      } else {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        await fetchAsset();
      }
    } catch {
      Alert.alert("Error", "Something went wrong");
    } finally {
      setIsUploadingImage(false);
    }
  };

  const handleImagePress = () => {
    if (isUploadingImage) return;

    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: ["Cancel", "Take Photo", "Choose from Library"],
          cancelButtonIndex: 0,
        },
        (buttonIndex) => {
          if (buttonIndex === 1) pickAndUploadImage("camera");
          else if (buttonIndex === 2) pickAndUploadImage("library");
        }
      );
    } else {
      Alert.alert("Update Image", "Choose a source", [
        { text: "Cancel", style: "cancel" },
        { text: "Take Photo", onPress: () => pickAndUploadImage("camera") },
        {
          text: "Choose from Library",
          onPress: () => pickAndUploadImage("library"),
        },
      ]);
    }
  };

  return { isUploadingImage, pickAndUploadImage, handleImagePress };
}
