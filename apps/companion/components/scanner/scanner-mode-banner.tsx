/**
 * The Scan tab's one-time offer of scanner mode. A banner, not a pop-up: the
 * camera keeps working under it, and scans still land while it shows.
 *
 * "Switch" turns scanner mode on and the screen changes in place; "Not now"
 * hides it for good. Either way Settings keeps the switch. When it shows is
 * decided in {@link file://../../lib/scanner-mode.ts} (`shouldOfferScannerMode`).
 *
 * @see {@link file://./scanner-screen.tsx}
 */
import { Text, TouchableOpacity, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { useTheme } from "@/lib/theme-context";

/** Props for {@link ScannerModeBanner}. */
type ScannerModeBannerProps = {
  /**
   * Why it is offered: the device is a handheld with a built-in scanner, or a
   * scan just came from a scanner (a Bluetooth one, on a phone).
   */
  reason: "handheld" | "hardware";
  /** Turns scanner mode on. */
  onSwitch: () => void;
  /** Hides the offer for good. */
  onDismiss: () => void;
};

/**
 * Renders the banner.
 *
 * @param props - See {@link ScannerModeBannerProps}.
 */
export function ScannerModeBanner({
  reason,
  onSwitch,
  onDismiss,
}: ScannerModeBannerProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  const message =
    reason === "handheld"
      ? "This device has a built-in scanner. Use scanner mode?"
      : "That scan came from a scanner. Use scanner mode?";

  return (
    <View
      style={styles.banner}
      testID="scanner-mode-banner"
      accessibilityLiveRegion="polite"
    >
      <View style={styles.textRow}>
        <Ionicons name="barcode-outline" size={20} color={colors.foreground} />
        <Text style={styles.message}>{message}</Text>
      </View>
      <Text style={styles.hint}>
        The camera makes way for a Ready to scan screen. You can change this in
        Settings.
      </Text>
      <View style={styles.buttons}>
        <TouchableOpacity
          testID="scanner-mode-banner-dismiss"
          style={[styles.button, styles.secondary]}
          onPress={onDismiss}
          accessibilityRole="button"
        >
          <Text style={styles.secondaryText}>Not now</Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="scanner-mode-banner-switch"
          style={[styles.button, styles.primary]}
          onPress={onSwitch}
          accessibilityRole="button"
        >
          <Text style={styles.primaryText}>Switch</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const useStyles = createStyles((colors) => ({
  banner: {
    backgroundColor: colors.background,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  textRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  message: {
    flex: 1,
    color: colors.foreground,
    fontSize: fontSize.base,
    fontWeight: "600",
  },
  hint: {
    color: colors.muted,
    fontSize: fontSize.xs,
  },
  buttons: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.sm,
  },
  button: {
    minHeight: 40,
    paddingHorizontal: spacing.lg,
    borderRadius: borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  secondary: {
    borderWidth: 1,
    borderColor: colors.border,
  },
  secondaryText: {
    color: colors.foreground,
    fontSize: fontSize.base,
    fontWeight: "600",
  },
  primary: {
    backgroundColor: colors.primary,
  },
  primaryText: {
    color: colors.primaryForeground,
    fontSize: fontSize.base,
    fontWeight: "600",
  },
}));
