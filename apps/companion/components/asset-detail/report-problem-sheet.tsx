/**
 * ReportProblemSheet: "Report an issue" on the asset screen.
 *
 * One text field, Send and Cancel. The report goes to the workspace's
 * problem-report audience by email and into the asset's activity. On success
 * the sheet stays open and says where the report went, because a member who
 * cannot see the activity has no other sign that it arrived. The words and
 * the audience are the website dialog's, from `@shelf/labels` and
 * `@shelf/permissions`; the form's phases are `reportFormReducer`.
 *
 * Built from core React Native only, so it ships in an over-the-air update.
 * Follows the house sheet contract (ConfirmDeleteSheet): `<Modal
 * animationType="slide" presentationStyle="pageSheet">` + SafeAreaView +
 * header with a close button.
 *
 * @see {@link file://../../lib/problem-report.ts} the form's state machine and rules
 * @see {@link file://../confirm-delete-sheet.tsx} the sheet it is modelled on
 * @see {@link file://../../../webapp/app/components/assets/report-problem-dialog.tsx} the website's dialog
 */
import { useReducer, useRef, useState } from "react";
import {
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
import {
  PROBLEM_REPORT_LABELS,
  PROBLEM_REPORT_MAX_LENGTH,
  problemReportPrompt,
  problemReportSentMessage,
} from "@shelf/labels";
import { CharacterCount } from "@/components/shared/character-count";
import { announce } from "@/lib/a11y";
import type { ReportProblemResult } from "@/lib/api/problem-report-payload";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import {
  EMPTY_REPORT_FORM,
  PROBLEM_REPORT_AUDIENCE,
  mayCloseReportSheet,
  reportFailureMessage,
  reportFormReducer,
  startReportSend,
} from "@/lib/problem-report";
import { useTheme } from "@/lib/theme-context";
import { useSheetColumnStyle } from "@/lib/use-content-gutter";

/** Ties the visible field label to the input for TalkBack. */
const FIELD_LABEL_ID = "report-problem-label";

type Props = {
  /** Whether the sheet is shown. Each opening starts with an empty form. */
  visible: boolean;
  /** The asset's title, named in bold in the prompt. */
  assetTitle: string;
  /**
   * Sends the report with the text as typed. Resolves with the call's result;
   * `status` is absent when no readable answer arrived.
   */
  onSend: (content: string) => Promise<ReportProblemResult>;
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
  if (renderedVisible !== visible) {
    setRenderedVisible(visible);
    if (visible) dispatch({ type: "opened" });
  }

  const isSending = form.phase === "sending";

  /** Closes the sheet, except while a report is on its way. */
  const requestClose = () => {
    if (!mayCloseReportSheet(form)) return;
    onClose();
  };

  const send = async () => {
    const start = startReportSend(form, sendLock.current);
    if (start.kind === "ignored") return;
    // The reducer is pure, so `start.form` is the state this dispatch produces.
    dispatch({ type: "submitted" });
    if (start.kind === "held") {
      if (start.form.phase === "editing" && start.form.error) {
        announceOnIos(start.form.error);
      }
      return;
    }

    sendLock.current = true;
    let result: ReportProblemResult;
    try {
      result = await onSend(start.text);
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

              <TouchableOpacity
                testID="report-problem-send"
                style={[
                  styles.primaryButton,
                  isSending && styles.buttonDisabled,
                ]}
                onPress={() => void send()}
                disabled={isSending}
                activeOpacity={0.8}
                accessibilityLabel={
                  isSending
                    ? PROBLEM_REPORT_LABELS.SENDING
                    : PROBLEM_REPORT_LABELS.SEND
                }
                accessibilityRole="button"
                accessibilityState={{ disabled: isSending, busy: isSending }}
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
