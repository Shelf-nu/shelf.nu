/**
 * ReportProblemSheet: "Report an issue" on the asset screen.
 *
 * A text field, optional photos, Send and Cancel. The report goes to the
 * workspace's problem-report audience by email and into the asset's activity.
 * On success the sheet stays open and says where the report went, because a
 * member who cannot see the activity has no other sign that it arrived. The
 * words, limits and audience are the website dialog's, from `@shelf/labels`
 * and `@shelf/permissions`; the form's phases are `reportFormReducer`.
 *
 * A photo is taken or chosen through the app's shared picker flow
 * (`askPhotoSource`, `pickPhoto`), then re-encoded as a JPEG at most
 * `REPORT_PHOTO_MAX_EDGE` pixels on its longest edge. That turns an iPhone's
 * HEIC, which the server cannot read, into a JPEG, keeps the file far under
 * the size limit, and leaves the photo's metadata (its location included) on
 * the phone.
 *
 * Built from core React Native plus two modules already in the app's native
 * build, `expo-image-picker` and `expo-image-manipulator`, each required
 * lazily as the app's other photo flows do, so it ships in an over-the-air
 * update. A build without the picker shows no photos field; a build without
 * the manipulator sends a photo as picked. Follows the house sheet contract
 * (ConfirmDeleteSheet): `<Modal animationType="slide"
 * presentationStyle="pageSheet">` + SafeAreaView + header with a close button.
 *
 * @see {@link file://../../lib/problem-report.ts} the form's state machine and rules
 * @see {@link file://./report-problem-photos.tsx} the photos field
 * @see {@link file://../confirm-delete-sheet.tsx} the sheet it is modelled on
 * @see {@link file://../../../webapp/app/components/assets/report-problem-dialog.tsx} the website's dialog
 */
import { useEffect, useReducer, useRef, useState } from "react";
import {
  Alert,
  Modal,
  Platform,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type TextInputInstance,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import type { ImagePickerAsset } from "expo-image-picker";
import {
  PROBLEM_REPORT_LABELS,
  PROBLEM_REPORT_MAX_LENGTH,
  problemReportPrompt,
  problemReportSentMessage,
} from "@shelf/labels";
import { ReportProblemPhotos } from "@/components/asset-detail/report-problem-photos";
import { CharacterCount } from "@/components/shared/character-count";
import { announce } from "@/lib/a11y";
import type { ReportProblemResult } from "@/lib/api/problem-report-payload";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { askPhotoSource, pickPhoto } from "@/lib/photo-picker";
import {
  canAddReportPhoto,
  canSendReportPhotoUnconverted,
  EMPTY_REPORT_FORM,
  PROBLEM_REPORT_AUDIENCE,
  REPORT_PHOTO_NOT_PREPARED_MESSAGE,
  readReportPhoto,
  reportFailureMessage,
  reportFormReducer,
  reportPhotoResize,
  type ReportPhoto,
} from "@/lib/problem-report";
import { useTheme } from "@/lib/theme-context";
import { useSheetColumnStyle } from "@/lib/use-content-gutter";

// Native image modules, required lazily below all imports so a build without
// one still opens the sheet.
let ImagePicker: typeof import("expo-image-picker") | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ImagePicker = require("expo-image-picker");
} catch {
  // expo-image-picker not available: the sheet offers no photos
}

let ImageManipulator: typeof import("expo-image-manipulator") | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ImageManipulator = require("expo-image-manipulator");
} catch {
  // expo-image-manipulator not available: photos go as picked
}

/** Ties the visible field label to the input for TalkBack. */
const FIELD_LABEL_ID = "report-problem-label";

/** JPEG quality of the picker's copy and of the re-encoded one. */
const REPORT_PHOTO_QUALITY = 0.8;

/**
 * The file a picked photo is uploaded as: a JPEG copy, shrunk to
 * `REPORT_PHOTO_MAX_EDGE` on its longest edge when larger. The copy's size is
 * not known; at that edge and quality a JPEG stays far under the limit.
 *
 * @param asset - The photo the picker returned
 * @returns The copy. When the manipulator is missing or fails: the picked
 *   file itself if the server can read its format, otherwise null, because
 *   a file the server cannot read (HEIC) would refuse the whole report
 */
async function reportPhotoFile(asset: ImagePickerAsset): Promise<{
  uri: string;
  mimeType?: string | null;
  fileSize?: number | null;
} | null> {
  const unconverted = canSendReportPhotoUnconverted(asset.mimeType)
    ? asset
    : null;
  if (!ImageManipulator) return unconverted;
  const resize = reportPhotoResize(asset);
  try {
    const copy = await ImageManipulator.manipulateAsync(
      asset.uri,
      resize ? [{ resize }] : [],
      {
        compress: REPORT_PHOTO_QUALITY,
        format: ImageManipulator.SaveFormat.JPEG,
      }
    );
    return { uri: copy.uri, mimeType: "image/jpeg" };
  } catch {
    return unconverted;
  }
}

type Props = {
  /** Whether the sheet is shown. Each opening starts with an empty form. */
  visible: boolean;
  /** The asset's title, named in bold in the prompt. */
  assetTitle: string;
  /**
   * Sends the report with the text as typed and the attached photos (none
   * for a text-only report). Resolves with the call's result; `status` is
   * absent when no readable answer arrived.
   */
  onSend: (
    content: string,
    photos: readonly ReportPhoto[]
  ) => Promise<ReportProblemResult>;
  /**
   * Whether the member may read the asset's activity (`note: read`). Picks
   * where an unconfirmed send tells them to check before sending again.
   */
  canReadActivity: boolean;
  /** Called once when a report is saved, so the screen can reload the asset. */
  onSent: () => void;
  /** Hides the sheet. Never called while a report is sending. */
  onClose: () => void;
};

/**
 * Speaks a message on iOS. Android reads the same text through the live
 * region it is drawn in, so announcing there too would say it twice.
 *
 * @param message - What changed on the sheet
 */
function announceOnIos(message: string) {
  if (Platform.OS === "ios") announce(message);
}

/**
 * The "Report an issue" sheet.
 *
 * @param props - See {@link Props}.
 * @returns The modal sheet.
 */
export function ReportProblemSheet({
  visible,
  assetTitle,
  onSend,
  canReadActivity,
  onSent,
  onClose,
}: Props) {
  const { colors } = useTheme();
  const styles = useStyles();
  const sheetColumn = useSheetColumnStyle();
  const inputRef = useRef<TextInputInstance>(null);
  // Held from Send until the answer settles. A ref rather than the form's
  // phase: two taps in one tick both read the phase before it re-renders.
  const sendLock = useRef(false);
  const [form, dispatch] = useReducer(reportFormReducer, EMPTY_REPORT_FORM);
  // The `visible` the form was last rendered for, starting closed so a sheet
  // mounted open counts as an opening too. Compared while rendering, so a new
  // opening is empty in its first frame and never shows the last opening's
  // text or confirmation while it slides in.
  const [renderedVisible, setRenderedVisible] = useState(false);
  // A picked photo is being re-encoded. Send waits for it, so a photo the
  // member just picked is never left out of the report.
  const [addingPhoto, setAddingPhoto] = useState(false);
  if (renderedVisible !== visible) {
    setRenderedVisible(visible);
    if (visible) {
      dispatch({ type: "opened" });
      setAddingPhoto(false);
    }
  }
  // Counts openings and closings. A photo still being picked or re-encoded
  // when the sheet closes belongs to that opening: it must never land in the
  // next one's report.
  const openingRef = useRef(0);
  useEffect(() => {
    openingRef.current += 1;
  }, [visible]);

  const isSending = form.phase === "sending";

  /** Closes the sheet, except while a report is on its way. */
  const requestClose = () => {
    if (isSending) return;
    onClose();
  };

  const addPhoto = async () => {
    if (!ImagePicker) return;
    const opening = openingRef.current;
    const isStale = () => opening !== openingRef.current;
    const source = await askPhotoSource({
      title: PROBLEM_REPORT_LABELS.ADD_PHOTO,
      message: "Choose a source",
    });
    if (!source) return;
    // Asks for access and opens the picker; when it cannot, the person has
    // already been told why.
    const picked = await pickPhoto(ImagePicker, source, {
      mediaTypes: ["images"],
      quality: REPORT_PHOTO_QUALITY,
      allowsEditing: false,
    });
    const asset = picked && !picked.canceled ? picked.assets[0] : undefined;
    if (!asset || isStale()) return;

    setAddingPhoto(true);
    let file: Awaited<ReturnType<typeof reportPhotoFile>>;
    try {
      file = await reportPhotoFile(asset);
    } finally {
      // A new opening has already cleared the flag, and may have set its own.
      if (!isStale()) setAddingPhoto(false);
    }
    if (isStale()) return;
    const read = file
      ? readReportPhoto(file)
      : { refusal: REPORT_PHOTO_NOT_PREPARED_MESSAGE };
    if ("refusal" in read) {
      Alert.alert("Photo not added", read.refusal);
      return;
    }
    dispatch({ type: "photoAdded", photo: read.photo });
    announce("Photo added.");
  };

  const removePhoto = (uri: string) => {
    dispatch({ type: "photoRemoved", uri });
    // The button that had focus is gone with its photo.
    announce("Photo removed.");
  };

  const send = async () => {
    if (sendLock.current) return;
    // The reducer is pure, so this is the state the dispatch below produces.
    const next = reportFormReducer(form, { type: "submitted" });
    dispatch({ type: "submitted" });
    if (next.phase !== "sending") {
      if (next.phase === "editing" && next.error) announceOnIos(next.error);
      return;
    }

    sendLock.current = true;
    let result: ReportProblemResult;
    try {
      result = await onSend(next.text, next.photos);
    } catch {
      // Nothing says whether the report was saved, so it reads like a send
      // that got no answer.
      result = { data: null, error: null };
    } finally {
      sendLock.current = false;
    }

    if (result.data) {
      const { emailed } = result.data;
      dispatch({ type: "accepted", emailed });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      announceOnIos(
        problemReportSentMessage({ emailed, audience: PROBLEM_REPORT_AUDIENCE })
      );
      onSent();
      return;
    }
    const message = reportFailureMessage({ ...result, canReadActivity });
    dispatch({ type: "refused", message });
    announceOnIos(message);
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={requestClose}
      // why: imperative focus once the sheet has actually presented; an
      // autoFocus prop fires before the modal animation and misses the keyboard.
      onShow={() => inputRef.current?.focus()}
    >
      <SafeAreaView
        style={[styles.container, sheetColumn]}
        accessibilityViewIsModal={true}
      >
        <View style={styles.header}>
          <Text
            style={styles.headerTitle}
            numberOfLines={1}
            accessibilityRole="header"
          >
            {form.phase === "sent"
              ? PROBLEM_REPORT_LABELS.SENT_TITLE
              : PROBLEM_REPORT_LABELS.ACTION}
          </Text>
          <TouchableOpacity
            testID="report-problem-dismiss"
            onPress={requestClose}
            disabled={isSending}
            style={[styles.closeButton, isSending && styles.buttonDisabled]}
            accessibilityLabel="Close"
            accessibilityRole="button"
            accessibilityState={{ disabled: isSending }}
          >
            <Ionicons name="close" size={24} color={colors.foreground} />
          </TouchableOpacity>
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.body}
          // why: Send stays reachable with the keyboard up on a small phone,
          // and a tap on it lands on the first try instead of only closing
          // the keyboard.
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          {form.phase === "sent" ? (
            <>
              <Text style={styles.message} accessibilityLiveRegion="polite">
                {problemReportSentMessage({
                  emailed: form.emailed,
                  audience: PROBLEM_REPORT_AUDIENCE,
                })}
              </Text>
              <TouchableOpacity
                testID="report-problem-close"
                style={styles.primaryButton}
                onPress={onClose}
                activeOpacity={0.8}
                accessibilityLabel="Close"
                accessibilityRole="button"
              >
                <Text style={styles.primaryButtonText}>Close</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text style={styles.message}>
                {problemReportPrompt(PROBLEM_REPORT_AUDIENCE)}{" "}
                <Text style={styles.assetTitle}>{assetTitle}</Text>.
              </Text>

              <Text style={styles.label} nativeID={FIELD_LABEL_ID}>
                {PROBLEM_REPORT_LABELS.FIELD}
              </Text>
              <TextInput
                testID="report-problem-input"
                ref={inputRef}
                style={[
                  styles.input,
                  form.phase === "editing" && form.error
                    ? styles.inputInvalid
                    : null,
                ]}
                value={form.text}
                onChangeText={(text) => dispatch({ type: "edited", text })}
                placeholder={PROBLEM_REPORT_LABELS.PLACEHOLDER}
                placeholderTextColor={colors.placeholderText}
                multiline
                numberOfLines={4}
                textAlignVertical="top"
                editable={!isSending}
                accessibilityLabel={PROBLEM_REPORT_LABELS.FIELD}
                accessibilityLabelledBy={FIELD_LABEL_ID}
              />
              <CharacterCount
                count={form.text.length}
                max={PROBLEM_REPORT_MAX_LENGTH}
              />
              {form.phase === "editing" && form.error ? (
                <Text
                  style={styles.error}
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                >
                  {form.error}
                </Text>
              ) : null}

              {ImagePicker ? (
                <ReportProblemPhotos
                  photos={form.photos}
                  canAdd={canAddReportPhoto(form)}
                  adding={addingPhoto}
                  disabled={isSending}
                  onAdd={() => void addPhoto()}
                  onRemove={removePhoto}
                />
              ) : null}

              <TouchableOpacity
                testID="report-problem-send"
                style={[
                  styles.primaryButton,
                  (isSending || addingPhoto) && styles.buttonDisabled,
                ]}
                onPress={() => void send()}
                disabled={isSending || addingPhoto}
                activeOpacity={0.8}
                accessibilityLabel={
                  isSending
                    ? PROBLEM_REPORT_LABELS.SENDING
                    : PROBLEM_REPORT_LABELS.SEND
                }
                accessibilityRole="button"
                accessibilityState={{
                  disabled: isSending || addingPhoto,
                  busy: isSending,
                }}
              >
                <Text style={styles.primaryButtonText}>
                  {isSending
                    ? PROBLEM_REPORT_LABELS.SENDING
                    : PROBLEM_REPORT_LABELS.SEND}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.secondaryButton,
                  isSending && styles.buttonDisabled,
                ]}
                onPress={requestClose}
                disabled={isSending}
                accessibilityLabel="Cancel"
                accessibilityRole="button"
                accessibilityState={{ disabled: isSending }}
              >
                <Text style={styles.secondaryButtonText}>Cancel</Text>
              </TouchableOpacity>
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerTitle: {
    flex: 1,
    fontSize: fontSize.xl,
    fontWeight: "600",
    color: colors.foreground,
    marginRight: spacing.md,
  },
  closeButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: {
    flex: 1,
  },
  body: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.xxl,
    gap: spacing.sm,
  },
  message: {
    fontSize: fontSize.lg,
    color: colors.foregroundSecondary,
    lineHeight: 22,
    marginBottom: spacing.sm,
  },
  assetTitle: {
    fontWeight: "700",
    color: colors.foreground,
  },
  label: {
    fontSize: fontSize.sm,
    fontWeight: "500",
    color: colors.foregroundSecondary,
  },
  input: {
    minHeight: 112,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 12,
    fontSize: fontSize.lg,
    color: colors.foreground,
    ...shadows.sm,
  },
  inputInvalid: {
    borderColor: colors.error,
  },
  error: {
    fontSize: fontSize.sm,
    lineHeight: 18,
    color: colors.errorText,
  },
  primaryButton: {
    minHeight: 44,
    backgroundColor: colors.primary,
    borderRadius: borderRadius.sm,
    paddingVertical: 14,
    alignItems: "center",
    justifyContent: "center",
    marginTop: spacing.md,
    ...shadows.sm,
  },
  primaryButtonText: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: colors.primaryForeground,
  },
  secondaryButton: {
    minHeight: 44,
    borderRadius: borderRadius.sm,
    paddingVertical: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryButtonText: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: colors.foreground,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
}));
