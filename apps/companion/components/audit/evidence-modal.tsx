/**
 * Evidence Modal for Audit Scans
 *
 * Allows users to add condition notes and photos to a scanned asset
 * during an audit. Opens as a bottom sheet when tapping a scanned item.
 *
 * @see POST /api/mobile/audits/note - Create text note
 * @see POST /api/mobile/audits/image - Upload photo with optional note
 */

import { useState, useCallback, useEffect, useRef } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  Modal,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  Alert,
  ActionSheetIOS,
  ScrollView,
} from "react-native";
import { Image } from "expo-image";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { api } from "@/lib/api";
import { AuditPhotoCaption } from "@/components/audit/audit-photo-caption";
import { describeAuditPhotoForUser } from "@/lib/audit-photo-description";
import type { PhotoCapture } from "@/lib/audit-photo-exif";
import { photoCaptureFromPicker } from "@/lib/audit-photo-exif";
import type { AuditEvidenceImage, AuditEvidenceNote } from "@/lib/api/types";
import { useOrg } from "@/lib/org-context";
import { useDateFormatter } from "@/lib/use-date-formatter";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { CONTENT_MAX_WIDTH } from "@/lib/content-column";
import { useCentredSheetSpan } from "@/lib/use-safe-edges";
import type { ScannedItem } from "@/hooks/use-audit-init";
import { LinkedText } from "@/components/links/linked-text";
import { hasUnsentEvidence } from "@/lib/audit-evidence-draft";
import {
  describePickerFailure,
  openPicker,
  type PickerSource,
} from "@/lib/picker-failure";
import { reportPickerFailure } from "@/lib/sentry";

// Lazy-load native image modules below all imports (keeps import/first happy)
// to avoid a crash when the native module isn't present in the current build.
let ImageManipulator: typeof import("expo-image-manipulator") | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ImageManipulator = require("expo-image-manipulator");
} catch {
  // expo-image-manipulator not available
}

let ImagePicker: typeof import("expo-image-picker") | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ImagePicker = require("expo-image-picker");
} catch {
  // expo-image-picker not available
}

/**
 * Converts HEIC/HEIF images to JPEG for server compatibility.
 * iOS captures photos in HEIC format by default, which many servers don't accept.
 */
async function ensureJpegFormat(
  uri: string,
  mimeType: string | null
): Promise<{ uri: string; mimeType: string }> {
  // If already JPEG/PNG/etc, return as-is
  const isHeic =
    mimeType?.includes("heic") ||
    mimeType?.includes("heif") ||
    uri.toLowerCase().endsWith(".heic") ||
    uri.toLowerCase().endsWith(".heif");

  if (!isHeic) {
    return { uri, mimeType: mimeType || "image/jpeg" };
  }

  // If ImageManipulator not available, return as-is and let server handle it
  if (!ImageManipulator) {
    return { uri, mimeType: mimeType || "image/jpeg" };
  }

  // Convert HEIC to JPEG using expo-image-manipulator
  const result = await ImageManipulator.manipulateAsync(uri, [], {
    compress: 0.8,
    format: ImageManipulator.SaveFormat.JPEG,
  });

  return { uri: result.uri, mimeType: "image/jpeg" };
}

/** The device's IANA time zone, or null when the runtime reports none. */
function deviceTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

type EvidenceModalProps = {
  visible: boolean;
  onClose: () => void;
  item: ScannedItem | null;
  auditSessionId: string;
  /** Callback when evidence is added, to update counts */
  onEvidenceAdded: (assetId: string, type: "note" | "image") => void;
  /**
   * Undo this scan. Optional so a caller with no undo to offer can leave it
   * out; the audit scanner always passes it, and reaching that screen is
   * itself the live-audit gate — its entry point renders only for a PENDING or
   * ACTIVE audit. An audit completed while the scanner sits open is caught by
   * the server, which refuses to change a reported record.
   *
   * Return a promise to keep the control busy for the round trip.
   */
  onRemoveScan?: (item: ScannedItem) => void | Promise<void>;
  /**
   * The evidence this scan actually carries, once the sheet has read it.
   *
   * A row's counts come from the scan that created it, so they start at zero —
   * but evidence belongs to the audit's row for the asset and outlives any one
   * scan, so an asset scanned again after an undo already has some. This is
   * what corrects the row.
   */
  onEvidenceCounts?: (
    assetId: string,
    counts: { notes: number; images: number }
  ) => void;
};

/**
 * The bottom sheet a scanned row opens: the condition notes and photos
 * recorded against that scan, and the controls to add more.
 *
 * It is also where a scan is undone. That sits at the foot of the sheet, past
 * a divider and only once the scan has reached the server — a scan still in
 * the retry queue has no server row to remove, and removing it locally would
 * leave a retry free to record it again.
 *
 * Evidence belongs to the audit's row for the asset rather than to any one
 * scan, so it outlives an undo. The sheet reads the real counts and reports
 * them back through `onEvidenceCounts`, which is what stops a row scanned
 * again after an undo from claiming it has none.
 *
 * @param props - See {@link EvidenceModalProps}.
 */
export function EvidenceModal({
  visible,
  onClose,
  item,
  auditSessionId,
  onEvidenceAdded,
  onRemoveScan,
  onEvidenceCounts,
}: EvidenceModalProps) {
  const { currentOrg } = useOrg();

  /**
   * The evidence already recorded against this asset.
   *
   * why the modal fetches it: the sheet says how many notes and photos the
   * asset already has, so it lists them too. A field worker on the scanner can
   * check whether a scratch is already recorded without leaving the scan,
   * the same record the read-only viewer shows on the audit detail screen.
   */
  const [existing, setExisting] = useState<{
    notes: AuditEvidenceNote[];
    images: AuditEvidenceImage[];
  }>({ notes: [], images: [] });
  const [existingLoading, setExistingLoading] = useState(false);
  /** Bumped after each write so the list above refreshes with what was added. */
  const [savedCount, setSavedCount] = useState(0);

  const auditAssetId = item?.auditAssetId ?? null;

  useEffect(() => {
    if (!visible || !auditAssetId || !currentOrg?.id) {
      setExisting({ notes: [], images: [] });
      return;
    }
    // Aborts on close or on switching to another asset, so a slow reply for
    // the previous row can never paint over the one now open.
    const controller = new AbortController();
    setExistingLoading(true);
    void (async () => {
      // Narrowed to this asset: the sheet shows one row, and the audit-wide
      // response carries every note and photo in the audit.
      const { data, error } = await api.auditEvidence(
        auditSessionId,
        currentOrg.id,
        controller.signal,
        auditAssetId
      );
      if (controller.signal.aborted) return;
      // A failed read knows nothing. Publishing its empty shape would tell the
      // list this scan has no evidence and overwrite counts that are right —
      // opening a row offline would erase them. (An abort returns no error and
      // is already handled above.)
      if (error) {
        setExistingLoading(false);
        return;
      }
      const evidence = data?.byAuditAsset?.[auditAssetId] ?? {
        notes: [],
        images: [],
      };
      setExisting(evidence);
      setExistingLoading(false);
      if (item) {
        onEvidenceCounts?.(item.assetId, {
          notes: evidence.notes.length,
          images: evidence.images.length,
        });
      }
    })();
    return () => controller.abort();
    // `savedCount` re-runs this after a note or photo is added, so what the
    // sheet shows includes what the person just recorded.
    // `item` and `onEvidenceCounts` are deliberately absent: the effect keys on
    // the auditAssetId that identifies the row, and listing either would re-run
    // the fetch on every parent render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, auditAssetId, currentOrg?.id, auditSessionId, savedCount]);
  const { colors } = useTheme();
  const styles = useStyles();
  const dateFormatter = useDateFormatter();
  // Held to the column and centred between the side insets, so a Duo's rail
  // or a turned foldable's camera cutout never covers the sheet.
  const sheetSpan = useCentredSheetSpan(CONTENT_MAX_WIDTH);

  const [noteText, setNoteText] = useState("");
  const [isSubmittingNote, setIsSubmittingNote] = useState(false);
  const [isSubmittingImage, setIsSubmittingImage] = useState(false);
  /**
   * The undo is a network round trip that leaves this sheet on screen until it
   * answers, and the caller closes the sheet rather than this component — so
   * without a busy state the control looks untouched for the whole wait, and a
   * second tap fires a second removal.
   */
  const [isRemoving, setIsRemoving] = useState(false);
  const [selectedImageUri, setSelectedImageUri] = useState<string | null>(null);
  const [imageMimeType, setImageMimeType] = useState("image/jpeg");
  // When the selected photo was taken, read from the picker before any HEIC
  // to JPEG conversion drops the file's EXIF.
  const [imageCapture, setImageCapture] = useState<PhotoCapture | null>(null);

  const resetState = useCallback(() => {
    setNoteText("");
    setSelectedImageUri(null);
    setImageCapture(null);
    setIsSubmittingNote(false);
    setIsSubmittingImage(false);
  }, []);

  const handleClose = useCallback(() => {
    resetState();
    onClose();
  }, [onClose, resetState]);

  /**
   * Leaving for a link's app screen closes this sheet and drops what is
   * being added, so a note or photo not yet sent asks first: "Keep editing"
   * stays here with the draft as it was. While a note or photo is saving,
   * the link waits: the sheet stays until the save has answered.
   */
  /**
   * The draft and saving state as of the last render, read by
   * `leaveForLink` so the handler keeps one identity while the auditor types
   * (every link in the sheet's notes would re-render otherwise).
   */
  const draftRef = useRef({
    noteText,
    selectedImageUri,
    saving: isSubmittingNote || isSubmittingImage,
  });
  useEffect(() => {
    draftRef.current = {
      noteText,
      selectedImageUri,
      saving: isSubmittingNote || isSubmittingImage,
    };
  }, [noteText, selectedImageUri, isSubmittingNote, isSubmittingImage]);

  const leaveForLink = useCallback((): Promise<boolean> => {
    const draft = draftRef.current;
    if (draft.saving) {
      // why: the save carries on after the sheet closes, so leaving now
      // would add evidence the auditor could no longer see or undo here.
      Alert.alert(
        "Still saving",
        "Wait until your note or photo is added, then open the link."
      );
      return Promise.resolve(false);
    }
    if (!hasUnsentEvidence(draft.noteText, draft.selectedImageUri)) {
      handleClose();
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      Alert.alert(
        "Discard your note?",
        "Opening this link closes the audit sheet. The note or photo you have not added yet will be lost.",
        [
          {
            text: "Keep editing",
            style: "cancel",
            onPress: () => resolve(false),
          },
          {
            text: "Discard and open",
            style: "destructive",
            onPress: () => {
              handleClose();
              resolve(true);
            },
          },
        ],
        // why: Android dismisses the alert on a tap outside it without
        // calling any button; that counts as staying.
        { cancelable: true, onDismiss: () => resolve(false) }
      );
    });
  }, [handleClose]);

  const handleSubmitNote = useCallback(async () => {
    if (!item?.auditAssetId || !currentOrg || !noteText.trim()) return;

    setIsSubmittingNote(true);
    try {
      const { error } = await api.createNote(currentOrg.id, {
        auditSessionId,
        auditAssetId: item.auditAssetId,
        content: noteText.trim(),
      });

      if (error) {
        Alert.alert("Error", error);
        return;
      }

      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onEvidenceAdded(item.assetId, "note");
      setSavedCount((n) => n + 1);
      setNoteText("");
    } catch {
      Alert.alert("Error", "Failed to save note. Please try again.");
    } finally {
      setIsSubmittingNote(false);
    }
  }, [item, currentOrg, auditSessionId, noteText, onEvidenceAdded]);

  const pickImage = useCallback(async (useCamera: boolean) => {
    if (!ImagePicker) {
      Alert.alert("Error", "Image picker not available");
      return;
    }
    const source: PickerSource = useCamera ? "camera" : "library";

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
              quality: 0.8,
              allowsEditing: false,
              exif: true,
            })
          : picker.launchImageLibraryAsync({
              mediaTypes: ["images"],
              quality: 0.8,
              allowsEditing: false,
              exif: true,
            }),
      report: reportPickerFailure,
    });

    if (opening.kind === "denied") {
      Alert.alert(
        "Permission Required",
        `Please grant ${
          source === "camera" ? "camera" : "photo library"
        } access to add photos.`
      );
      return;
    }
    if (opening.kind === "failed") {
      const failure = describePickerFailure(source);
      Alert.alert(failure.title, failure.message);
      return;
    }
    const result = opening.result;

    if (!result.canceled && result.assets[0]) {
      const asset = result.assets[0];
      // Convert HEIC to JPEG if needed (iOS captures in HEIC by default)
      const { uri, mimeType } = await ensureJpegFormat(
        asset.uri,
        asset.mimeType || null
      );
      setSelectedImageUri(uri);
      setImageMimeType(mimeType);
      setImageCapture(
        photoCaptureFromPicker(useCamera, asset.exif, deviceTimeZone())
      );
    }
  }, []);

  const handleImagePress = useCallback(() => {
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: ["Cancel", "Take Photo", "Choose from Library"],
          cancelButtonIndex: 0,
        },
        (buttonIndex) => {
          if (buttonIndex === 1) pickImage(true);
          else if (buttonIndex === 2) pickImage(false);
        }
      );
    } else {
      Alert.alert("Add Photo", "Choose an option", [
        { text: "Cancel", style: "cancel" },
        { text: "Take Photo", onPress: () => pickImage(true) },
        { text: "Choose from Library", onPress: () => pickImage(false) },
      ]);
    }
  }, [pickImage]);

  const handleSubmitImage = useCallback(async () => {
    if (!item?.auditAssetId || !currentOrg || !selectedImageUri) return;

    setIsSubmittingImage(true);
    try {
      const { error } = await api.uploadImage(
        currentOrg.id,
        auditSessionId,
        item.auditAssetId,
        selectedImageUri,
        imageMimeType,
        noteText.trim() || undefined,
        imageCapture
      );

      if (error) {
        Alert.alert("Error", error);
        return;
      }

      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onEvidenceAdded(item.assetId, "image");
      setSavedCount((n) => n + 1);
      // Server also creates a note when text accompanies the image
      if (noteText.trim()) {
        onEvidenceAdded(item.assetId, "note");
        setSavedCount((n) => n + 1);
      }
      setSelectedImageUri(null);
      setNoteText("");
    } catch {
      Alert.alert("Error", "Failed to upload photo. Please try again.");
    } finally {
      setIsSubmittingImage(false);
    }
  }, [
    item,
    currentOrg,
    auditSessionId,
    selectedImageUri,
    imageMimeType,
    imageCapture,
    noteText,
    onEvidenceAdded,
  ]);

  /**
   * Run the undo and hold the control busy until it answers.
   *
   * The caller owns what happens next — including closing this sheet — so the
   * busy state is cleared unconditionally: on the success path the sheet is
   * already gone, and on every other one the control has to come back.
   */
  const handleRemoveScanPress = useCallback(async () => {
    if (!item || !onRemoveScan) return;
    setIsRemoving(true);
    try {
      await onRemoveScan(item);
    } finally {
      setIsRemoving(false);
    }
  }, [item, onRemoveScan]);

  if (!item) return null;

  const canSubmitNote = noteText.trim().length > 0 && !isSubmittingNote;
  const canSubmitImage = selectedImageUri && !isSubmittingImage;
  const isSubmitting = isSubmittingNote || isSubmittingImage;

  // If auditAssetId is not yet available (scan still queued), show a message
  const isPending = !item.auditAssetId;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={handleClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={styles.overlay}
      >
        <TouchableOpacity
          style={styles.backdrop}
          activeOpacity={1}
          onPress={handleClose}
        />
        <View style={[styles.sheet, sheetSpan]}>
          {/* Header - fixed at top */}
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <Ionicons
                name={item.isExpected ? "checkmark-circle" : "alert-circle"}
                size={20}
                color={item.isExpected ? colors.success : colors.warning}
              />
              <Text style={styles.headerTitle} numberOfLines={1}>
                {item.name}
              </Text>
            </View>
            <TouchableOpacity
              onPress={handleClose}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              accessibilityLabel="Close"
            >
              <Ionicons name="close" size={24} color={colors.muted} />
            </TouchableOpacity>
          </View>

          {/* Scrollable content - allows button to remain visible with keyboard */}
          <ScrollView
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.scrollContent}
          >
            {isPending ? (
              <View style={styles.pendingContainer}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={styles.pendingText}>
                  Waiting for scan to sync...
                </Text>
                <Text style={styles.pendingHint}>
                  You can add notes and photos once the scan is confirmed.
                </Text>
              </View>
            ) : (
              <>
                {/* Evidence counts */}
                <View style={styles.countsRow}>
                  <View style={styles.countBadge}>
                    <Ionicons
                      name="document-text-outline"
                      size={14}
                      color={colors.muted}
                    />
                    <Text style={styles.countText}>
                      {item.notesCount ?? 0}{" "}
                      {(item.notesCount ?? 0) === 1 ? "note" : "notes"}
                    </Text>
                  </View>
                  <View style={styles.countBadge}>
                    <Ionicons
                      name="camera-outline"
                      size={14}
                      color={colors.muted}
                    />
                    <Text style={styles.countText}>
                      {item.imagesCount ?? 0}{" "}
                      {(item.imagesCount ?? 0) === 1 ? "photo" : "photos"}
                    </Text>
                  </View>
                </View>

                {/* What is already recorded — the thing the counts point at. */}
                {existingLoading &&
                existing.notes.length === 0 &&
                existing.images.length === 0 ? (
                  <ActivityIndicator
                    style={styles.existingLoading}
                    color={colors.primary}
                  />
                ) : null}

                {existing.images.length > 0 ? (
                  <View style={styles.existingImages}>
                    {existing.images.map((img) => {
                      const photo = describeAuditPhotoForUser(
                        img,
                        dateFormatter
                      );
                      return (
                        <View key={img.id} style={styles.existingPhoto}>
                          <Image
                            source={{ uri: img.thumbnailUrl }}
                            style={styles.existingThumb}
                            contentFit="cover"
                            accessibilityLabel={`Photo. ${photo.detail}${
                              photo.flagLabel ? `. ${photo.flagLabel}` : ""
                            }`}
                          />
                          <AuditPhotoCaption description={photo} width={72} />
                        </View>
                      );
                    })}
                  </View>
                ) : null}

                {existing.notes.map((note) => (
                  <View key={note.id} style={styles.existingNote}>
                    <LinkedText
                      text={note.content}
                      style={styles.existingNoteText}
                      onLeave={leaveForLink}
                    />
                    <Text style={styles.existingNoteMeta}>
                      {note.authorName ?? "Unknown"}
                    </Text>
                  </View>
                ))}

                {/* Image preview / picker */}
                {selectedImageUri ? (
                  <View style={styles.imagePreviewContainer}>
                    <Image
                      key={selectedImageUri}
                      source={{ uri: selectedImageUri }}
                      style={styles.imagePreview}
                      contentFit="cover"
                      cachePolicy="memory-disk"
                    />
                    <TouchableOpacity
                      style={styles.removeImageButton}
                      onPress={() => setSelectedImageUri(null)}
                      accessibilityLabel="Remove photo"
                    >
                      <Ionicons name="close-circle" size={28} color="#fff" />
                    </TouchableOpacity>
                  </View>
                ) : (
                  <TouchableOpacity
                    style={styles.addPhotoButton}
                    onPress={handleImagePress}
                    disabled={isSubmitting}
                    accessibilityLabel="Add photo"
                  >
                    <Ionicons
                      name="camera-outline"
                      size={24}
                      color={colors.primary}
                    />
                    <Text style={styles.addPhotoText}>Add Photo</Text>
                  </TouchableOpacity>
                )}

                {/* Note input */}
                <View style={styles.noteContainer}>
                  <TextInput
                    style={styles.noteInput}
                    placeholder={
                      item.isExpected
                        ? "Add a condition note..."
                        : "Why is this item here?"
                    }
                    placeholderTextColor={colors.muted}
                    value={noteText}
                    onChangeText={setNoteText}
                    multiline
                    maxLength={5000}
                    editable={!isSubmitting}
                    accessibilityLabel={
                      item.isExpected ? "Condition note" : "Explanation note"
                    }
                  />
                </View>

                {/* Submit buttons */}
                <View style={styles.actions}>
                  {selectedImageUri ? (
                    <TouchableOpacity
                      style={[
                        styles.submitButton,
                        !canSubmitImage && styles.submitButtonDisabled,
                      ]}
                      onPress={handleSubmitImage}
                      disabled={!canSubmitImage}
                      accessibilityLabel="Upload photo"
                    >
                      {isSubmittingImage ? (
                        <ActivityIndicator size="small" color="#fff" />
                      ) : (
                        <>
                          <Ionicons
                            name="cloud-upload-outline"
                            size={18}
                            color="#fff"
                          />
                          <Text style={styles.submitButtonText}>
                            Upload Photo{noteText.trim() ? " + Note" : ""}
                          </Text>
                        </>
                      )}
                    </TouchableOpacity>
                  ) : (
                    <TouchableOpacity
                      style={[
                        styles.submitButton,
                        !canSubmitNote && styles.submitButtonDisabled,
                      ]}
                      onPress={handleSubmitNote}
                      disabled={!canSubmitNote}
                      accessibilityLabel="Save note"
                    >
                      {isSubmittingNote ? (
                        <ActivityIndicator size="small" color="#fff" />
                      ) : (
                        <>
                          <Ionicons
                            name="save-outline"
                            size={18}
                            color="#fff"
                          />
                          <Text style={styles.submitButtonText}>Save Note</Text>
                        </>
                      )}
                    </TouchableOpacity>
                  )}
                </View>
              </>
            )}

            {/* A scan that has not reached the server has nothing to remove:
                the endpoint would answer removed:false while its entry sits in
                the retry queue, and a later retry would record the scan the
                person was just told was gone. */}
            {onRemoveScan && !isPending ? (
              <View style={styles.removeScanSection}>
                <TouchableOpacity
                  style={[
                    styles.removeScanButton,
                    isRemoving && styles.removeScanButtonBusy,
                  ]}
                  disabled={isRemoving}
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                    // The confirm lives here rather than in the caller so the
                    // sheet can name the asset; the caller owns what happens
                    // after, including closing this sheet.
                    Alert.alert(
                      "Remove this scan?",
                      `"${
                        item.name?.trim() || "This asset"
                      }" goes back to how it was before you scanned it. You can scan it again.`,
                      [
                        { text: "Cancel", style: "cancel" },
                        {
                          text: "Remove",
                          style: "destructive",
                          onPress: () => void handleRemoveScanPress(),
                        },
                      ]
                    );
                  }}
                  accessibilityRole="button"
                  accessibilityState={{
                    disabled: isRemoving,
                    busy: isRemoving,
                  }}
                  accessibilityLabel={`Remove the scan of ${
                    item.name?.trim() || "this asset"
                  }`}
                >
                  {isRemoving ? (
                    <ActivityIndicator size="small" color={colors.error} />
                  ) : (
                    <Ionicons
                      name="arrow-undo-outline"
                      size={18}
                      color={colors.error}
                    />
                  )}
                  <Text style={styles.removeScanText}>
                    {isRemoving ? "Removing…" : "Remove scan"}
                  </Text>
                </TouchableOpacity>
                {/* Evidence hangs off the audit's row for the asset, not off
                    the scan, so it survives the undo and is still there if the
                    asset is scanned again. Worth saying: without it, undoing a
                    mis-scan looks like it costs you the photos you took. */}
                {(item.notesCount ?? 0) > 0 || (item.imagesCount ?? 0) > 0 ? (
                  <Text style={styles.removeScanHint}>
                    Your notes and photos stay on the audit.
                  </Text>
                ) : null}
              </View>
            ) : null}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const useStyles = createStyles((colors) => ({
  // Sits under the evidence controls, past a divider: undoing a scan is the
  // opposite of the sheet's main job, so it must not read as one of its
  // primary actions.
  removeScanSection: {
    marginTop: spacing.lg,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    gap: spacing.xs,
  },
  removeScanButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
    paddingVertical: spacing.sm,
    borderRadius: borderRadius.md,
  },
  // Dimmed rather than hidden while the removal is in flight: the row it acts
  // on is still on screen, so the control has to stay where the eye left it.
  removeScanButtonBusy: {
    opacity: 0.6,
  },
  removeScanText: {
    color: colors.error,
    fontSize: fontSize.sm,
    fontWeight: "600",
  },
  removeScanHint: {
    color: colors.mutedLight,
    fontSize: fontSize.xs,
    textAlign: "center",
  },
  existingLoading: { marginBottom: spacing.md },
  existingImages: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  existingPhoto: { width: 72 },
  existingThumb: {
    width: 72,
    height: 72,
    borderRadius: borderRadius.sm,
    backgroundColor: colors.borderLight,
  },
  existingNote: {
    backgroundColor: colors.backgroundSecondary,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginBottom: spacing.sm,
    gap: 4,
  },
  existingNoteText: {
    fontSize: fontSize.sm,
    color: colors.foreground,
    lineHeight: 20,
  },
  existingNoteMeta: {
    fontSize: fontSize.xs,
    // why `muted`, not `mutedLight` — the lighter grey misses 4.5:1 at this size.
    color: colors.muted,
  },
  overlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  backdrop: {
    ...Platform.select({
      ios: { flex: 1 },
      android: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)" },
    }),
  },
  sheet: {
    backgroundColor: colors.white,
    borderTopLeftRadius: borderRadius.xl,
    borderTopRightRadius: borderRadius.xl,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.xl + 20, // Extra for safe area
    maxHeight: "80%",
    // The modal covers the whole window, outside any navigator's content
    // column, so the sheet holds itself to the column: on a tablet it stays
    // reading width instead of spanning the window.
    // Width and position come from `useCentredSheetSpan` at render time.
    ...Platform.select({
      ios: {
        shadowColor: "#000",
        shadowOffset: { width: 0, height: -3 },
        shadowOpacity: 0.1,
        shadowRadius: 5,
      },
      android: {
        elevation: 10,
      },
    }),
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: spacing.md,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  scrollContent: {
    flexGrow: 1,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flex: 1,
  },
  headerTitle: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
    flex: 1,
  },
  pendingContainer: {
    alignItems: "center",
    paddingVertical: spacing.xl,
    gap: spacing.sm,
  },
  pendingText: {
    fontSize: fontSize.md,
    fontWeight: "500",
    color: colors.foreground,
  },
  pendingHint: {
    fontSize: fontSize.sm,
    color: colors.muted,
    textAlign: "center",
  },
  countsRow: {
    flexDirection: "row",
    gap: spacing.md,
    marginBottom: spacing.md,
  },
  countBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    backgroundColor: colors.background,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: borderRadius.md,
  },
  countText: {
    fontSize: fontSize.xs,
    color: colors.muted,
  },
  addPhotoButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderStyle: "dashed",
    borderRadius: borderRadius.lg,
    paddingVertical: spacing.lg,
    marginBottom: spacing.md,
  },
  addPhotoText: {
    fontSize: fontSize.md,
    fontWeight: "500",
    color: colors.primary,
  },
  imagePreviewContainer: {
    position: "relative",
    marginBottom: spacing.md,
  },
  imagePreview: {
    width: "100%",
    height: 200,
    borderRadius: borderRadius.lg,
  },
  removeImageButton: {
    position: "absolute",
    top: spacing.sm,
    right: spacing.sm,
    backgroundColor: "rgba(0,0,0,0.5)",
    borderRadius: 14,
  },
  noteContainer: {
    marginBottom: spacing.md,
  },
  noteInput: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    fontSize: fontSize.md,
    color: colors.foreground,
    minHeight: 80,
    textAlignVertical: "top",
  },
  actions: {
    flexDirection: "row",
    gap: spacing.md,
  },
  submitButton: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    backgroundColor: colors.primary,
    borderRadius: borderRadius.md,
    paddingVertical: spacing.md,
  },
  submitButtonDisabled: {
    backgroundColor: colors.primaryLight || "rgba(239, 104, 32, 0.4)",
  },
  submitButtonText: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: "#fff",
  },
}));
