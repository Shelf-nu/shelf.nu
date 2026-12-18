/**
 * The "Scan code" tab of the add-code screen: a camera limited to the five
 * symbologies Shelf stores, and a card with what it read.
 *
 * The camera is mounted only while this tab is shown and its screen is
 * focused: the screen stays mounted under another tab or a pushed screen, and
 * a camera left running there would read codes nobody pointed it at. Frames
 * that arrive while unfocused are dropped as well. Frames go through
 * `useCameraScanHandler`, so the camera keeps one stable `onBarcodeScanned`
 * (checked by `lib/camera-frame-gate.test.ts`).
 *
 * @see {@link file://./../../app/(tabs)/assets/add-barcode.tsx} the screen
 * @see {@link file://./../../lib/add-barcode.ts} `resolveAddBarcodeScan`
 */
import { useCallback, useRef } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  Platform,
  StyleSheet,
} from "react-native";
import {
  CameraView,
  useCameraPermissions,
  type BarcodeScanningResult,
} from "expo-camera";
import * as Haptics from "expo-haptics";
import { useIsFocused } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { resolveAddBarcodeScan } from "@/lib/add-barcode";
import { getActiveServer } from "@/lib/server";
import { announce } from "@/lib/a11y";
import {
  CAMERA_SETTINGS_FALLBACK,
  openAppSettings,
} from "@/lib/open-app-settings";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { useCameraScanHandler } from "@/hooks/use-camera-scan-handler";
import { AddButton, TYPE_LABELS, type AddBarcodeTabProps } from "./shared";

/** Symbologies the camera looks for: the five Shelf can store. */
const CAMERA_BARCODE_TYPES: (
  | "qr"
  | "code128"
  | "code39"
  | "datamatrix"
  | "ean13"
)[] = ["qr", "code128", "code39", "datamatrix", "ean13"];

const CAMERA_SETTINGS = { barcodeTypes: CAMERA_BARCODE_TYPES };

/** Props of {@link ScanCodeTab}. */
type ScanCodeTabProps = AddBarcodeTabProps;

/**
 * The "Scan code" tab.
 *
 * @param props - See {@link ScanCodeTabProps}
 * @returns The permission prompt, or the camera and the result card
 */
export function ScanCodeTab({
  state,
  dispatch,
  onSubmit,
  submitError,
}: ScanCodeTabProps) {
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
  const isFocused = useIsFocused();
  const handleCameraScan = useCameraScanHandler(
    judgeScan,
    !isFocused || state.scan !== null || state.submitting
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
          <Text style={styles.permissionButtonText}>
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
        {isFocused ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={CAMERA_SETTINGS}
            // Always a function: the gate drops frames while a result shows.
            onBarcodeScanned={handleCameraScan}
            accessibilityLabel="Camera. Point it at the code to add."
          />
        ) : null}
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

        {submitError}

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
  cameraBox: {
    flex: 1,
    marginHorizontal: spacing.lg,
    borderRadius: borderRadius.lg,
    overflow: "hidden",
    // A literal, not a theme color: the camera letterbox is black in both themes.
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
  permissionButtonText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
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
  buttonDisabled: {
    opacity: 0.5,
  },
}));
