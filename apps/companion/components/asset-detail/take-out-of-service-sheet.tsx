/**
 * TakeOutOfServiceSheet: the page sheet that takes an asset out of service.
 * Mobile twin of the web's take-out dialog
 * (`apps/webapp/app/components/assets/take-out-of-service-dialog.tsx`): a
 * required reason with a character counter, an optional date-only expected
 * back date, and a line saying how many upcoming or ongoing bookings hold the
 * asset (hidden for none, and when the server cannot say).
 *
 * Follows the house sheet contract (`AdjustQuantitySheet`): the submit does
 * not close the sheet. The caller sends the request with the sheet still open
 * and answers with the server's refusal, or null once it is accepted; the
 * inputs lock and dismissal waits while it runs, so a refusal keeps what was
 * typed and shows the server's sentence word for word.
 *
 * @see {@link file://../../lib/out-of-service.ts} the reason rule and wording
 * @see {@link file://../adjust-quantity-sheet.tsx} the sheet contract
 * @see {@link file://../../app/(tabs)/assets/[id].tsx} the consumer
 */
import { useEffect, useReducer, useRef } from "react";
import {
  ActivityIndicator,
  Modal,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type TextInputInstance,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import {
  OUT_OF_SERVICE_ACTION_LABELS,
  OUT_OF_SERVICE_REASON_MAX_LENGTH,
  OUT_OF_SERVICE_REASON_MIN_LENGTH,
} from "@shelf/labels";

import { DateFieldInput } from "@/components/asset-edit/custom-field-input";
import { api } from "@/lib/api";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import {
  bookingsHoldingAssetSentence,
  outOfServiceReasonError,
} from "@/lib/out-of-service";
import { useTheme } from "@/lib/theme-context";
import { useSheetColumnStyle } from "@/lib/use-content-gutter";

/** What the member entered, as the caller sends it. */
export type TakeOutOfServiceInput = {
  reason: string;
  /** A bare `YYYY-MM-DD`, or null for no expected-back date. */
  until: string | null;
};

type Props = {
  /** Whether the sheet is shown. */
  visible: boolean;
  /** The workspace, for the bookings count. */
  orgId: string;
  /** The asset to take out. */
  assetId: string;
  /** Its title, named in the sheet. */
  assetTitle: string;
  /**
   * Sends the take-out. Resolves with the server's refusal to show in the
   * sheet, or null once it is accepted (the caller then closes the sheet).
   */
  onSubmit: (input: TakeOutOfServiceInput) => Promise<string | null>;
  /** Called when the member dismisses the sheet. Never while submitting. */
  onClose: () => void;
  /**
   * Called once the sheet has finished closing (iOS only, where the Modal
   * reports it). The result alert of an accepted take-out waits for it.
   */
  onDismissed?: () => void;
};

/** Whether the bookings count is known yet. */
type Impact =
  | { status: "loading" }
  | { status: "known"; count: number }
  | { status: "unknown" };

/** The sheet's state for one opening. */
type SheetState = {
  reason: string;
  /** `YYYY-MM-DD` or `""` for none. */
  until: string;
  /** Set once a submit was tried, so a short reason is pointed out. */
  triedSubmit: boolean;
  submitting: boolean;
  /** The server's refusal of the last submit, until the member edits. */
  serverError: string | null;
  impact: Impact;
};

type SheetAction =
  | { type: "opened" }
  | { type: "reasonChanged"; reason: string }
  | { type: "untilChanged"; until: string }
  | { type: "submitTried" }
  | { type: "submitStarted" }
  | { type: "submitRefused"; message: string }
  | { type: "submitAccepted" }
  | { type: "impactKnown"; count: number }
  | { type: "impactUnknown" };

const INITIAL_STATE: SheetState = {
  reason: "",
  until: "",
  triedSubmit: false,
  submitting: false,
  serverError: null,
  impact: { status: "loading" },
};

/**
 * The sheet's transitions. Editing clears the server's refusal: it answered
 * what was sent, not what is on screen now.
 */
function sheetReducer(state: SheetState, action: SheetAction): SheetState {
  switch (action.type) {
    case "opened":
      return INITIAL_STATE;
    case "reasonChanged":
      return { ...state, reason: action.reason, serverError: null };
    case "untilChanged":
      return { ...state, until: action.until, serverError: null };
    case "submitTried":
      return { ...state, triedSubmit: true };
    case "submitStarted":
      return {
        ...state,
        triedSubmit: true,
        submitting: true,
        serverError: null,
      };
    case "submitRefused":
      return { ...state, submitting: false, serverError: action.message };
    case "submitAccepted":
      return { ...state, submitting: false };
    case "impactKnown":
      return { ...state, impact: { status: "known", count: action.count } };
    case "impactUnknown":
      return { ...state, impact: { status: "unknown" } };
  }
}

/** The input's id, shared by the date picker's testID. */
const UNTIL_FIELD_ID = "out-of-service-until";

/**
 * The take-out sheet.
 *
 * @param props - See {@link Props}
 * @returns The modal sheet element
 */
export function TakeOutOfServiceSheet({
  visible,
  orgId,
  assetId,
  assetTitle,
  onSubmit,
  onClose,
  onDismissed,
}: Props) {
  const { colors } = useTheme();
  const styles = useStyles();
  const sheetColumn = useSheetColumnStyle();
  const reasonRef = useRef<TextInputInstance>(null);
  const [state, dispatch] = useReducer(sheetReducer, INITIAL_STATE);

  // Each opening starts empty and reads the bookings count afresh. An answer
  // for an earlier opening is dropped.
  useEffect(() => {
    if (!visible) return;
    dispatch({ type: "opened" });
    let current = true;
    void api.outOfServiceImpact(orgId, assetId).then(({ data }) => {
      if (!current) return;
      if (data && typeof data.activeBookingCount === "number") {
        dispatch({ type: "impactKnown", count: data.activeBookingCount });
      } else {
        dispatch({ type: "impactUnknown" });
      }
    });
    return () => {
      current = false;
    };
  }, [visible, orgId, assetId]);

  const reasonError = outOfServiceReasonError(state.reason);
  // A reason that is too long shows at once; one that is too short only once
  // a submit was tried, so the field does not open on a complaint.
  const shownReasonError =
    state.reason.length > OUT_OF_SERVICE_REASON_MAX_LENGTH || state.triedSubmit
      ? reasonError
      : null;
  const impactSentence =
    state.impact.status === "known"
      ? bookingsHoldingAssetSentence(state.impact.count)
      : null;

  const submit = async () => {
    if (state.submitting) return;
    if (reasonError) {
      dispatch({ type: "submitTried" });
      return;
    }
    dispatch({ type: "submitStarted" });
    const refusal = await onSubmit({
      reason: state.reason,
      until: state.until || null,
    });
    dispatch(
      refusal === null
        ? { type: "submitAccepted" }
        : { type: "submitRefused", message: refusal }
    );
  };

  /** Every dismissal waits for a submit in flight to settle. */
  const requestClose = () => {
    if (state.submitting) return;
    onClose();
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={requestClose}
      onDismiss={onDismissed}
      // why: imperative focus once the sheet has presented; an autoFocus prop
      // fires before the modal animation and misses the keyboard.
      onShow={() => reasonRef.current?.focus()}
    >
      <SafeAreaView
        style={[styles.container, sheetColumn]}
        accessibilityViewIsModal={true}
        testID="take-out-of-service-sheet"
      >
        <View style={styles.header}>
          <Text style={styles.headerTitle}>
            {OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT}
          </Text>
          <TouchableOpacity
            onPress={requestClose}
            disabled={state.submitting}
            style={[
              styles.closeButton,
              state.submitting && styles.dismissDisabled,
            ]}
            accessibilityLabel="Close take out of service"
            accessibilityRole="button"
            accessibilityState={{ disabled: state.submitting }}
          >
            <Ionicons name="close" size={24} color={colors.foreground} />
          </TouchableOpacity>
        </View>

        {/* Scrolls, and moves above the keyboard, so Submit stays reachable
            on a small phone with the keyboard up or the inline calendar open. */}
        <ScrollView
          contentContainerStyle={styles.body}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          automaticallyAdjustKeyboardInsets
        >
          <Text style={styles.subtitle}>
            Nothing new can start on &ldquo;{assetTitle}&rdquo; (no custody,
            booking or check-out) until it is put back in service. Anything
            already running can still end.
          </Text>

          <View style={styles.field}>
            <Text style={styles.label}>Reason</Text>
            <TextInput
              ref={reasonRef}
              testID="out-of-service-reason-input"
              style={[styles.input, shownReasonError && styles.inputInvalid]}
              value={state.reason}
              onChangeText={(reason) =>
                dispatch({ type: "reasonChanged", reason })
              }
              placeholder="For example: the screen is cracked, sent for repair."
              placeholderTextColor={colors.placeholderText}
              editable={!state.submitting}
              multiline
              numberOfLines={3}
              textAlignVertical="top"
              accessibilityLabel={
                shownReasonError
                  ? `Reason, invalid: ${shownReasonError}`
                  : "Reason"
              }
              accessibilityHint={`Between ${OUT_OF_SERVICE_REASON_MIN_LENGTH} and ${OUT_OF_SERVICE_REASON_MAX_LENGTH} characters. Everyone who can see the asset can read it.`}
            />
            <View style={styles.reasonFooter}>
              <Text style={styles.hint}>
                Everyone who can see the asset can read it.
              </Text>
              <Text
                style={[
                  styles.counter,
                  state.reason.length > OUT_OF_SERVICE_REASON_MAX_LENGTH &&
                    styles.counterOver,
                ]}
                accessibilityLabel={`${state.reason.length} of ${OUT_OF_SERVICE_REASON_MAX_LENGTH} characters`}
              >
                {state.reason.length}/{OUT_OF_SERVICE_REASON_MAX_LENGTH}
              </Text>
            </View>
            {shownReasonError ? (
              <Text style={styles.error} accessibilityRole="alert">
                {shownReasonError}
              </Text>
            ) : null}
          </View>

          <View
            style={styles.field}
            pointerEvents={state.submitting ? "none" : "auto"}
          >
            <Text style={styles.label}>Expected back (optional)</Text>
            <DateFieldInput
              fieldId={UNTIL_FIELD_ID}
              fieldName="expected back date"
              value={state.until}
              onChange={(until) => dispatch({ type: "untilChanged", until })}
              accessibilityLabel="Expected back date"
              accessibilityHint="Optional. Nothing happens on the date; it then reads as overdue."
            />
          </View>

          {state.impact.status === "loading" ? (
            <Text style={styles.hint} accessibilityRole="text">
              Checking which bookings hold this asset...
            </Text>
          ) : impactSentence ? (
            <View style={styles.impact} testID="out-of-service-impact">
              <Text style={styles.impactText}>{impactSentence}</Text>
            </View>
          ) : null}

          {state.serverError ? (
            <Text
              style={styles.error}
              accessibilityRole="alert"
              testID="out-of-service-server-error"
            >
              {state.serverError}
            </Text>
          ) : null}

          <TouchableOpacity
            testID="out-of-service-submit"
            style={[styles.confirm, state.submitting && styles.confirmDisabled]}
            onPress={() => void submit()}
            disabled={state.submitting}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT}
            accessibilityState={{
              disabled: state.submitting,
              busy: state.submitting,
            }}
          >
            {state.submitting ? (
              <ActivityIndicator
                size="small"
                color={colors.primaryForeground}
              />
            ) : (
              <Text style={styles.confirmText}>
                {OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT}
              </Text>
            )}
          </TouchableOpacity>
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
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerTitle: {
    fontSize: fontSize.xl,
    fontWeight: "600",
    color: colors.foreground,
  },
  closeButton: {
    padding: spacing.xs,
  },
  dismissDisabled: {
    opacity: 0.5,
  },
  body: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    gap: spacing.md,
  },
  subtitle: {
    fontSize: fontSize.base,
    color: colors.foregroundSecondary,
    lineHeight: 21,
  },
  field: {
    gap: spacing.xs,
  },
  label: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.gray700,
  },
  input: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: fontSize.lg,
    color: colors.foreground,
    minHeight: 88,
    ...shadows.sm,
  },
  inputInvalid: {
    borderColor: colors.error,
  },
  reasonFooter: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: spacing.sm,
  },
  hint: {
    flex: 1,
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  counter: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  counterOver: {
    color: colors.errorText,
    fontWeight: "600",
  },
  error: {
    fontSize: fontSize.sm,
    color: colors.errorText,
  },
  impact: {
    borderWidth: 1,
    borderColor: colors.warning,
    backgroundColor: colors.warningBg,
    borderRadius: borderRadius.md,
    padding: spacing.md,
  },
  impactText: {
    fontSize: fontSize.sm,
    color: colors.warningText,
  },
  confirm: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    borderRadius: borderRadius.lg,
    paddingVertical: 14,
    marginTop: spacing.sm,
    gap: spacing.sm,
    ...shadows.sm,
  },
  confirmDisabled: {
    opacity: 0.5,
  },
  confirmText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
}));
