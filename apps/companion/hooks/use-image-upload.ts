import { useState } from "react";
import { Alert } from "react-native";
import * as Haptics from "expo-haptics";
import { api } from "@/lib/api";
import { askPhotoSource, pickPhoto } from "@/lib/photo-picker";

// expo-image-picker requires a native module: lazy-loaded to avoid a crash
// if the dev client hasn't been rebuilt yet
let ImagePicker: typeof import("expo-image-picker") | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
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

    // Asks for access and opens the picker; when it cannot, the person has
    // already been told why.
    const result = await pickPhoto(ImagePicker, source, {
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [4, 3],
      quality: 0.8,
    });
    if (!result) return;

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

    void askPhotoSource({
      title: "Update Image",
      message: "Choose a source",
    }).then((source) => {
      if (source) void pickAndUploadImage(source);
    });
  };

  return { isUploadingImage, pickAndUploadImage, handleImagePress };
}
