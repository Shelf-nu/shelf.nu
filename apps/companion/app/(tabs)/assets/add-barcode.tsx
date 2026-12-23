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
 * error text, the screen reducer); this file holds the state, sends the
 * request and switches tabs, and the two tab bodies live in
 * `components/add-barcode/`. The server still checks the add-on, the
 * permission and the value, and its message is shown when it refuses.
 *
 * Nothing outside the app links here, so it has no deep link; the push router
 * lists it among the screens that are not a detail (`lib/push/routing.ts`).
 *
 * @see {@link file://./../../../lib/add-barcode.ts} logic and reducer
 * @see {@link file://./../../../lib/api/assets.ts} `addBarcode`, the request
 * @see {@link file://./../../../components/shared/code-section.tsx} entry point
 * @see {@link file://./../../../components/add-barcode/input-code-tab.tsx} input tab
 * @see {@link file://./../../../components/add-barcode/scan-code-tab.tsx} scan tab
 */
import {
  useCallback,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentRef,
} from "react";
import {
  Alert,
  View,
  Text,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import * as Haptics from "expo-haptics";
import {
  useFocusEffect,
  useLocalSearchParams,
  useNavigation,
  useRouter,
} from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { api, type AddBarcodeTarget, type BarcodeSymbology } from "@/lib/api";
import {
  addBarcodeErrorText,
  addBarcodeReducer,
  addFailedAfterLeavingAlert,
  initialAddBarcodeState,
  type AddBarcodeAction,
  type AddBarcodeState,
} from "@/lib/add-barcode";
import { markAssetChanged } from "@/lib/asset-refresh";
import { markKitChanged } from "@/lib/kit-refresh";
import { useOrg } from "@/lib/org-context";
import { announce } from "@/lib/a11y";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { ErrorBoundary } from "@/components/error-boundary";
import { InputCodeTab } from "@/components/add-barcode/input-code-tab";
import { ScanCodeTab } from "@/components/add-barcode/scan-code-tab";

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
  // cannot send the add to a workspace the record is not in. It is read on
  // the first render; if no workspace is known yet, the current one is used.
  const [openedInOrgId] = useState(() => currentOrg?.id);
  const originOrgId = openedInOrgId ?? currentOrg?.id;

  // How far the screen's top edge sits below the top of the window (status
  // bar plus navigation header), which is the offset KeyboardAvoidingView
  // needs to line the content up with the keyboard. Read from the heading
  // block, the first thing on the screen. Measured, because the
  // header's height differs between devices; the starting value fits a
  // phone with a notch until the first layout reports the real one.
  const containerRef = useRef<ComponentRef<typeof View>>(null);
  const [keyboardOffset, setKeyboardOffset] = useState(100);
  const measureKeyboardOffset = useCallback(() => {
    containerRef.current?.measureInWindow((_x: number, y: number) => {
      if (Number.isFinite(y) && y > 0) setKeyboardOffset(y);
    });
  }, []);

  // Guards the request itself: two taps can land before the reducer's
  // `submitting` reaches this closure. Stays set after a success, because
  // the screen is leaving.
  const inFlightRef = useRef(false);

  // An add that succeeded while the screen was not focused (another tab, or
  // a screen pushed on top) leaves as soon as the screen is focused again.
  useFocusEffect(
    useCallback(() => {
      if (state.added) router.back();
    }, [state.added, router])
  );

  /**
   * Sends the add. On success marks the record changed, so its detail screen
   * refetches when it regains focus, and goes back to it.
   *
   * The answer can arrive while the screen is not focused: popped with the
   * back gesture or header button, or still mounted under another tab or
   * screen. The result is always dispatched (a dispatch after unmount does
   * nothing), so a screen that is still mounted never stays on its spinner.
   * Only the haptic and `router.back()` wait for focus: a `router.back()`
   * from a screen that is not on top pops whatever is. A success while not
   * focused dispatches `submitted`, and the focus effect above goes back.
   * A failure while not focused has no visible error line to land in, so it
   * is also shown as an alert over whatever screen the person is on.
   *
   * @param barcodeType - The stored type to add
   * @param value - The normalized value to add
   */
  const submit = useCallback(
    async (barcodeType: BarcodeSymbology, value: string) => {
      if (!target || !originOrgId || inFlightRef.current) return;
      inFlightRef.current = true;
      dispatch({ type: "submit" });

      const { data, error, status } = await api.addBarcode(
        originOrgId,
        target,
        barcodeType,
        value
      );
      const stillHere = navigation.isFocused();

      if (!data) {
        inFlightRef.current = false;
        const message = addBarcodeErrorText(status, error);
        if (stillHere) {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        } else {
          const alert = addFailedAfterLeavingAlert(name, message, status);
          Alert.alert(alert.title, alert.body);
        }
        dispatch({ type: "submit_failed", message });
        return;
      }

      if ("assetId" in target) markAssetChanged(target.assetId);
      else markKitChanged(target.kitId);
      // `||`, not `??`: the detail screens pass an empty name when the
      // record has no title.
      announce(`Code added to ${name || "the record"}`);
      if (stillHere) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        router.back();
      } else {
        dispatch({ type: "submitted" });
      }
    },
    [target, originOrgId, name, router, navigation]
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

  // One element, placed by whichever tab is shown.
  const submitError = <SubmitError message={state.submitError} />;

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={keyboardOffset}
    >
      <View
        ref={containerRef}
        onLayout={measureKeyboardOffset}
        style={styles.header}
      >
        <Text style={styles.heading} accessibilityRole="header">
          Add code to &quot;{name || ""}&quot;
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
          submitError={submitError}
          onCancel={() => router.back()}
        />
      ) : (
        <ScanCodeTab
          state={state}
          dispatch={dispatch}
          onSubmit={submit}
          submitError={submitError}
        />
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
 *
 * @param props - See {@link SubmitErrorProps}
 * @returns The error line, or null when there is no error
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

const useStyles = createStyles((colors) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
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
}));
