/**
 * Add-code screen: adds a barcode or an external QR code to one asset or kit.
 *
 * Opened from the "Add code" button in the code section of the asset and kit
 * detail screens, with the route params `{ assetId?, kitId?, name }` (exactly
 * one id). Mirrors the webapp's add-barcode dialog: an "Input code" tab where
 * the person picks a type and types the value, and a "Scan code" tab where the
 * camera reads it.
 *
 * Every rule lives in `lib/add-barcode.ts` (shared value rules, scan judging,
 * error text, the screen reducer); this file only draws the state and sends
 * the request. The server still checks the add-on, the permission and the
 * value, and its message is shown when it refuses.
 *
 * Nothing outside the app links here, so it has no deep link; the push router
 * lists it among the screens that are not a detail (`lib/push/routing.ts`).
 *
 * @see {@link file://./../../../lib/add-barcode.ts} logic and reducer
 * @see {@link file://./../../../lib/api/assets.ts} `addBarcode`, the request
 * @see {@link file://./../../../components/shared/code-section.tsx} entry point
 */
import { BARCODE_TYPES } from "@shelf/barcodes";
import { useCallback, useMemo, useReducer, useRef } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
} from "react-native";
import {
  CameraView,
  useCameraPermissions,
  type BarcodeScanningResult,
} from "expo-camera";
import * as Haptics from "expo-haptics";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { api, type AddBarcodeTarget, type BarcodeSymbology } from "@/lib/api";
import {
  addBarcodeErrorText,
  addBarcodeReducer,
  checkTypedCode,
  initialAddBarcodeState,
  resolveAddBarcodeScan,
  type AddBarcodeAction,
  type AddBarcodeState,
} from "@/lib/add-barcode";
import { markAssetChanged } from "@/lib/asset-refresh";
import { markKitChanged } from "@/lib/kit-refresh";
import { useOrg } from "@/lib/org-context";
import { getActiveServer } from "@/lib/server";
import { announce } from "@/lib/a11y";
import {
  CAMERA_SETTINGS_FALLBACK,
  openAppSettings,
} from "@/lib/open-app-settings";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { ErrorBoundary } from "@/components/error-boundary";
import { useCameraScanHandler } from "@/hooks/use-camera-scan-handler";

/** Symbologies the camera looks for: the five Shelf can store. */
const CAMERA_BARCODE_TYPES: (
  | "qr"
  | "code128"
  | "code39"
  | "datamatrix"
  | "ean13"
)[] = ["qr", "code128", "code39", "datamatrix", "ean13"];

const CAMERA_SETTINGS = { barcodeTypes: CAMERA_BARCODE_TYPES };

/** Readable name of each stored type, for the picker and the result card. */
const TYPE_LABELS: Record<BarcodeSymbology, string> = {
  Code128: "Code128",
  Code39: "Code39",
  DataMatrix: "DataMatrix",
  ExternalQR: "External QR",
  EAN13: "EAN-13",
};

/**
 * Screen wrapper: hosts the form inside the shared error boundary, matching
 * the other asset-stack screens.
 *
 * @returns The add-code screen
 */
export default function AddBarcodeScreen() {
  return (
    <ErrorBoundary screenName="Add Code">
      <AddBarcodeContent />
    </ErrorBoundary>
  );
}

/**
 * The screen itself: the two tabs, the shared submit and the error line.
 * Split from the default export so the error boundary wraps all hook usage.
 */
function AddBarcodeContent() {
  const router = useRouter();
  // Answers "is this screen still the one on top" after the request settles.
  // The native back gesture and header button stay live during a submit, so
  // the person may already be back on the detail when the answer arrives.
  const navigation = useNavigation();
  const { assetId, kitId, name } = useLocalSearchParams<{
    assetId?: string;
    kitId?: string;
    name?: string;
  }>();
  const { currentOrg } = useOrg();
  const { colors } = useTheme();
  const styles = useStyles();
  const [state, dispatch] = useReducer(
    addBarcodeReducer,
    initialAddBarcodeState
  );

  // Exactly one id names the record; anything else has nothing to add to.
  const target = useMemo<AddBarcodeTarget | null>(() => {
    if (assetId && !kitId) return { assetId };
    if (kitId && !assetId) return { kitId };
    return null;
  }, [assetId, kitId]);

  // The record belongs to the workspace that was active when the screen
  // opened. The request is pinned to it, so a workspace switch mid-flow
  // cannot send the add to a workspace the record is not in.
  const originOrgIdRef = useRef(currentOrg?.id);
  if (!originOrgIdRef.current && currentOrg?.id) {
    originOrgIdRef.current = currentOrg.id;
  }

  // Guards the request itself: two taps can land before the reducer's
  // `submitting` reaches this closure. Stays set after a success, because
  // the screen is leaving.
  const inFlightRef = useRef(false);

  /**
   * Sends the add. On success marks the record changed, so its detail screen
   * refetches when it regains focus, and goes back to it.
   *
   * The answer can arrive after the person has left (back gesture or header
   * button during the request). The record is marked changed either way, but
   * the screen goes back and shows a failure only while it is still focused:
   * a `router.back()` from a screen that is already gone pops the detail
   * below it too, and a gone screen has no state to show an error in.
   *
   * @param barcodeType - The stored type to add
   * @param value - The normalized value to add
   */
  const submit = useCallback(
    async (barcodeType: BarcodeSymbology, value: string) => {
      const orgId = originOrgIdRef.current;
      if (!target || !orgId || inFlightRef.current) return;
      inFlightRef.current = true;
      dispatch({ type: "submit" });

      const { data, error, status } = await api.addBarcode(
        orgId,
        target,
        barcodeType,
        value
      );
      const stillHere = navigation.isFocused();

      if (!data) {
        inFlightRef.current = false;
        if (!stillHere) return;
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        dispatch({
          type: "submit_failed",
          message: addBarcodeErrorText(status, error),
        });
        return;
      }

      if ("assetId" in target) markAssetChanged(target.assetId);
      else markKitChanged(target.kitId);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      announce(`Code added to ${name ?? "the record"}`);
      if (stillHere) router.back();
    },
    [target, name, router, navigation]
  );

  if (!target) {
    return (
      <View style={styles.centered}>
        <Ionicons name="barcode-outline" size={48} color={colors.mutedLight} />
        <Text style={styles.emptyTitle}>Nothing to add a code to</Text>
        <Text style={styles.emptyText}>
          Open an asset or a kit and tap Add code.
        </Text>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={100}
    >
      <View style={styles.header}>
        <Text style={styles.heading} accessibilityRole="header">
          Add code to &quot;{name ?? ""}&quot;
        </Text>
        <AddBarcodeTabs
          tab={state.tab}
          disabled={state.submitting}
          dispatch={dispatch}
        />
      </View>

      {state.tab === "input" ? (
        <InputCodeTab
          state={state}
          dispatch={dispatch}
          onSubmit={submit}
          onCancel={() => router.back()}
        />
      ) : (
        <ScanCodeTab state={state} dispatch={dispatch} onSubmit={submit} />
      )}
    </KeyboardAvoidingView>
  );
}

/** Props of {@link AddBarcodeTabs}. */
type AddBarcodeTabsProps = {
  /** The selected tab. */
  tab: AddBarcodeState["tab"];
  /** True while a request runs: switching tabs is held off. */
  disabled: boolean;
  /** The screen reducer's dispatch. */
  dispatch: (action: AddBarcodeAction) => void;
};

/** The two tab names, in display order. */
const TABS: { key: AddBarcodeState["tab"]; label: string }[] = [
  { key: "input", label: "Input code" },
  { key: "scan", label: "Scan code" },
];

/**
 * The "Input code" / "Scan code" switch, styled like the app's other
 * segmented controls.
 */
function AddBarcodeTabs({ tab, disabled, dispatch }: AddBarcodeTabsProps) {
  const styles = useStyles();
  return (
    <View style={styles.segmentedControl} accessibilityRole="tablist">
      {TABS.map((option) => {
        const active = option.key === tab;
        return (
          <TouchableOpacity
            key={option.key}
            style={[styles.segmentedOption, active && styles.segmentedActive]}
            onPress={() => dispatch({ type: "tab", tab: option.key })}
            disabled={disabled}
            activeOpacity={0.7}
            accessibilityRole="tab"
            accessibilityLabel={option.label}
            accessibilityState={{ selected: active, disabled }}
          >
            <Text
              style={[
                styles.segmentedText,
                active && styles.segmentedTextActive,
              ]}
            >
              {option.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

/** Props of {@link SubmitError}. */
type SubmitErrorProps = {
  /** The last failed request's text, or null. */
  message: string | null;
};

/**
 * The failed request's text, announced to screen readers when it appears.
 */
function SubmitError({ message }: SubmitErrorProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  if (!message) return null;
  return (
    <View
      style={styles.submitError}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
    >
      <Ionicons name="alert-circle" size={18} color={colors.errorText} />
      <Text style={styles.submitErrorText}>{message}</Text>
    </View>
  );
}

/** Props shared by both tabs. */
type TabProps = {
  /** The screen state. */
  state: AddBarcodeState;
  /** The screen reducer's dispatch. */
  dispatch: (action: AddBarcodeAction) => void;
  /** Sends the add with the given type and normalized value. */
  onSubmit: (barcodeType: BarcodeSymbology, value: string) => void;
};

/** Props of {@link InputCodeTab}. */
type InputCodeTabProps = TabProps & {
  /** Leaves the screen without adding anything. */
  onCancel: () => void;
};

/**
 * The "Input code" tab: a type picker, the value field, the check's message,
 * and Cancel / Add.
 */
function InputCodeTab({
  state,
  dispatch,
  onSubmit,
  onCancel,
}: InputCodeTabProps) {
  const styles = useStyles();
  const { colors } = useTheme();

  // Checked as the person types, with the same rules the server applies.
  const check = useMemo(
    () => checkTypedCode(state.barcodeType, state.value),
    [state.barcodeType, state.value]
  );
  const isEmpty = state.value.trim().length === 0;
  // An empty field says nothing yet: the error appears once there is a value.
  const errorText = !isEmpty && !check.ok ? check.message : null;
  const warningText = check.ok ? check.warning : null;
  const canAdd = check.ok && !isEmpty && !state.submitting;

  const handleAdd = () => {
    if (!check.ok || isEmpty) return;
    onSubmit(check.barcodeType, check.value);
  };

  return (
    <>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.field}>
          <Text style={styles.label} nativeID="add-barcode-type-label">
            Type
          </Text>
          <View
            style={styles.typeRow}
            accessibilityRole="radiogroup"
            accessibilityLabelledBy="add-barcode-type-label"
          >
            {BARCODE_TYPES.map((type) => {
              const active = type === state.barcodeType;
              return (
                <TouchableOpacity
                  key={type}
                  style={[styles.typeChip, active && styles.typeChipActive]}
                  onPress={() =>
                    dispatch({ type: "set_type", barcodeType: type })
                  }
                  disabled={state.submitting}
                  accessibilityRole="radio"
                  accessibilityLabel={TYPE_LABELS[type]}
                  accessibilityState={{
                    checked: active,
                    disabled: state.submitting,
                  }}
                >
                  <Text
                    style={[
                      styles.typeChipText,
                      active && styles.typeChipTextActive,
                    ]}
                  >
                    {TYPE_LABELS[type]}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        <View style={styles.field}>
          <Text style={styles.label} nativeID="add-barcode-value-label">
            Value
          </Text>
          <TextInput
            style={[styles.input, errorText ? styles.inputError : null]}
            value={state.value}
            onChangeText={(value) => dispatch({ type: "set_value", value })}
            placeholder="Type the code's value"
            placeholderTextColor={colors.placeholderText}
            autoCapitalize={
              state.barcodeType === "ExternalQR" ? "none" : "characters"
            }
            autoCorrect={false}
            editable={!state.submitting}
            returnKeyType="done"
            onSubmitEditing={canAdd ? handleAdd : undefined}
            accessibilityLabel="Value"
            accessibilityLabelledBy="add-barcode-value-label"
            // The check's text is read with the field, so a screen-reader
            // user hears why Add is disabled.
            accessibilityHint={errorText ?? warningText ?? undefined}
          />
          {errorText ? (
            <Text
              style={styles.errorHint}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              {errorText}
            </Text>
          ) : warningText ? (
            <Text style={styles.warningHint} accessibilityLiveRegion="polite">
              {warningText}
            </Text>
          ) : null}
        </View>

        <SubmitError message={state.submitError} />
      </ScrollView>

      <View style={styles.bottomBar}>
        <TouchableOpacity
          style={[
            styles.cancelButton,
            state.submitting && styles.buttonDisabled,
          ]}
          onPress={onCancel}
          disabled={state.submitting}
          accessibilityRole="button"
          accessibilityLabel="Cancel"
          accessibilityState={{ disabled: state.submitting }}
        >
          <Text style={styles.cancelButtonText}>Cancel</Text>
        </TouchableOpacity>
        <AddButton
          disabled={!canAdd}
          submitting={state.submitting}
          onPress={handleAdd}
        />
      </View>
    </>
  );
}

/** Props of {@link AddButton}. */
type AddButtonProps = {
  /** True when the add cannot be sent. */
  disabled: boolean;
  /** True while the request runs: shows a spinner. */
  submitting: boolean;
  /** Sends the add. */
  onPress: () => void;
};

/** The primary "Add" button both tabs end with. */
function AddButton({ disabled, submitting, onPress }: AddButtonProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <TouchableOpacity
      style={[styles.submitButton, disabled && styles.buttonDisabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={submitting ? "Adding code" : "Add"}
      accessibilityState={{ disabled, busy: submitting }}
    >
      {submitting ? (
        <ActivityIndicator color={colors.primaryForeground} size="small" />
      ) : (
        <Text style={styles.submitButtonText}>Add</Text>
      )}
    </TouchableOpacity>
  );
}

/**
 * The "Scan code" tab: a camera limited to the five symbologies Shelf stores,
 * and a card with what it read. The camera is mounted only while this tab is
 * shown.
 */
function ScanCodeTab({ state, dispatch, onSubmit }: TabProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [permission, requestPermission] = useCameraPermissions();

  // Frames keep arriving until the result card's render reaches the frame
  // gate; this drops them, so one code is judged once.
  const lockRef = useRef(false);

  const judgeScan = useCallback(
    (result: BarcodeScanningResult) => {
      if (lockRef.current) return;
      lockRef.current = true;
      const outcome = resolveAddBarcodeScan(
        { data: result.data, type: result.type },
        getActiveServer().baseUrl
      );
      Haptics.notificationAsync(
        outcome.kind === "barcode"
          ? Haptics.NotificationFeedbackType.Success
          : Haptics.NotificationFeedbackType.Warning
      );
      announce(
        outcome.kind === "barcode"
          ? `Code detected: ${outcome.value}`
          : outcome.title
      );
      dispatch({ type: "scanned", outcome });
    },
    [dispatch]
  );
  const handleCameraScan = useCameraScanHandler(
    judgeScan,
    state.scan !== null || state.submitting
  );

  const scanAgain = () => {
    lockRef.current = false;
    dispatch({ type: "scan_again" });
  };

  if (!permission) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator size="large" color={colors.muted} />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={styles.centered}>
        <Ionicons name="camera-outline" size={64} color={colors.mutedLight} />
        <Text style={styles.emptyTitle}>Camera Access Needed</Text>
        <Text style={styles.emptyText}>
          Shelf needs camera access to scan a code. You can type it on the Input
          code tab instead.
        </Text>
        <TouchableOpacity
          style={styles.permissionButton}
          onPress={
            permission.canAskAgain
              ? requestPermission
              : () => void openAppSettings(CAMERA_SETTINGS_FALLBACK)
          }
          accessibilityRole="button"
          accessibilityLabel={
            permission.canAskAgain ? "Grant camera permission" : "Open Settings"
          }
        >
          <Text style={styles.submitButtonText}>
            {permission.canAskAgain ? "Grant Permission" : "Open Settings"}
          </Text>
        </TouchableOpacity>
      </View>
    );
  }

  const scan = state.scan;

  return (
    <View style={styles.flex}>
      <View style={styles.cameraBox}>
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={CAMERA_SETTINGS}
          // Always a function: the gate drops frames while a result shows.
          onBarcodeScanned={handleCameraScan}
          accessibilityLabel="Camera. Point it at the code to add."
        />
      </View>

      <View style={styles.resultCard}>
        {scan === null ? (
          <Text style={styles.scanHint}>
            Point the camera at the barcode or QR code to add.
          </Text>
        ) : scan.kind === "barcode" ? (
          <View accessibilityLiveRegion="polite">
            <Text style={styles.resultTitle} accessibilityRole="header">
              Code detected
            </Text>
            <View style={styles.resultRow}>
              <Text style={styles.resultType}>
                {TYPE_LABELS[scan.barcodeType]}
              </Text>
              <Text style={styles.resultValue} selectable numberOfLines={2}>
                {scan.value}
              </Text>
            </View>
          </View>
        ) : (
          <View accessibilityLiveRegion="polite">
            <Text style={styles.refusedTitle} accessibilityRole="header">
              {scan.title}
            </Text>
            <Text style={styles.refusedMessage}>{scan.message}</Text>
          </View>
        )}

        <SubmitError message={state.submitError} />

        {scan !== null ? (
          <View style={styles.resultActions}>
            <TouchableOpacity
              style={[
                styles.cancelButton,
                state.submitting && styles.buttonDisabled,
              ]}
              onPress={scanAgain}
              disabled={state.submitting}
              accessibilityRole="button"
              accessibilityLabel="Scan again"
              accessibilityState={{ disabled: state.submitting }}
            >
              <Text style={styles.cancelButtonText}>Scan again</Text>
            </TouchableOpacity>
            {scan.kind === "barcode" ? (
              <AddButton
                disabled={state.submitting}
                submitting={state.submitting}
                onPress={() => onSubmit(scan.barcodeType, scan.value)}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
  },
  flex: {
    flex: 1,
  },
  centered: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.xxl,
    backgroundColor: colors.backgroundSecondary,
  },
  emptyTitle: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
    textAlign: "center",
  },
  emptyText: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
  },

  // ── Header + tabs ─────────────────────────────
  header: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
    gap: spacing.md,
  },
  heading: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
  },
  segmentedControl: {
    flexDirection: "row",
    backgroundColor: colors.borderLight,
    borderRadius: borderRadius.md,
    padding: 2,
    gap: 2,
  },
  // 44pt minimum height: the smallest comfortable touch target.
  segmentedOption: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: borderRadius.sm,
  },
  segmentedActive: {
    backgroundColor: colors.filterPillActiveBg,
  },
  segmentedText: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.muted,
  },
  segmentedTextActive: {
    color: colors.filterPillActiveText,
  },

  // ── Input tab ─────────────────────────────────
  scrollContent: {
    padding: spacing.lg,
    paddingTop: spacing.sm,
  },
  field: {
    marginBottom: spacing.lg,
  },
  label: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
    marginBottom: spacing.xs,
  },
  typeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  typeChip: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: spacing.md,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.white,
  },
  typeChipActive: {
    borderColor: colors.primary,
    backgroundColor: colors.primaryBg,
  },
  typeChipText: {
    fontSize: fontSize.sm,
    fontWeight: "500",
    color: colors.muted,
  },
  typeChipTextActive: {
    color: colors.primary,
    fontWeight: "600",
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
    ...shadows.sm,
  },
  inputError: {
    borderColor: colors.errorText,
  },
  errorHint: {
    fontSize: fontSize.sm,
    color: colors.errorText,
    marginTop: spacing.xs,
  },
  warningHint: {
    fontSize: fontSize.sm,
    color: colors.warningText,
    marginTop: spacing.xs,
  },

  // ── Failed request ────────────────────────────
  submitError: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginTop: spacing.sm,
    padding: spacing.md,
    borderRadius: borderRadius.sm,
    borderWidth: 1,
    borderColor: colors.errorBorder,
    backgroundColor: colors.errorBg,
  },
  submitErrorText: {
    flex: 1,
    fontSize: fontSize.sm,
    color: colors.errorText,
  },

  // ── Scan tab ──────────────────────────────────
  cameraBox: {
    flex: 1,
    marginHorizontal: spacing.lg,
    borderRadius: borderRadius.lg,
    overflow: "hidden",
    backgroundColor: "#000",
  },
  resultCard: {
    margin: spacing.lg,
    marginBottom: spacing.xxxl,
    padding: spacing.lg,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.white,
    gap: spacing.sm,
    ...shadows.sm,
  },
  scanHint: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
  },
  resultTitle: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  resultRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    marginTop: spacing.xs,
  },
  resultType: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.muted,
  },
  resultValue: {
    flex: 1,
    fontSize: fontSize.base,
    color: colors.foreground,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
  refusedTitle: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.errorText,
  },
  refusedMessage: {
    fontSize: fontSize.sm,
    color: colors.foreground,
    marginTop: spacing.xs,
  },
  resultActions: {
    flexDirection: "row",
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  permissionButton: {
    minHeight: 44,
    justifyContent: "center",
    backgroundColor: colors.primary,
    paddingHorizontal: spacing.xxl,
    borderRadius: borderRadius.md,
  },

  // ── Buttons ───────────────────────────────────
  bottomBar: {
    flexDirection: "row",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    paddingBottom: spacing.xxxl,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    gap: spacing.md,
    ...shadows.lg,
  },
  cancelButton: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.gray300,
    backgroundColor: colors.white,
  },
  cancelButtonText: {
    color: colors.foreground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
  submitButton: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
    backgroundColor: colors.primary,
    borderRadius: borderRadius.md,
  },
  submitButtonText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
  buttonDisabled: {
    opacity: 0.5,
  },
}));
