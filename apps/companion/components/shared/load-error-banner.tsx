/**
 * LoadErrorBanner: the line that says a screen's last load failed while what
 * it loaded before is still on screen, with a Retry. One row implementation
 * for two places:
 *
 * - `detail`: a full-width strip over a detail screen (booking, kit). A record
 *   that never loaded gets the screen's full error view instead (see
 *   `detailScreenView` and `loadErrorPlacement` in `lib/refresh-on-refusal.ts`).
 * - `list`: a bordered card at the top of a list (assets, kits). A list with
 *   no rows gets its full error view instead (see `listErrorView` in
 *   `lib/asset-list-refresh.ts`).
 *
 * Both are an alert with a polite live region, so a screen reader reads the
 * failure once when it appears.
 *
 * @see {@link file://../../app/(tabs)/bookings/[id].tsx}
 * @see {@link file://../../app/(tabs)/assets/kits/[id].tsx}
 * @see {@link file://../../app/(tabs)/assets/index.tsx}
 * @see {@link file://../../app/(tabs)/assets/kits/index.tsx}
 */
import { memo } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { borderRadius, fontSize, hitSlop, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { useTheme } from "@/lib/theme-context";

/** Where the banner sits: over a detail screen, or at the top of a list. */
export type LoadErrorBannerVariant = "detail" | "list";

/**
 * The load error banner.
 *
 * @param props - Component props.
 * @param props.variant - `detail` or `list`; sets only the look.
 * @param props.message - The load error to show.
 * @param props.onRetry - Loads again.
 * @param props.retryAccessibilityLabel - Screen-reader label for Retry, such
 *   as "Retry loading booking".
 * @param props.testID - Test id of the banner.
 * @returns The banner element.
 */
export const LoadErrorBanner = memo(function LoadErrorBanner({
  variant,
  message,
  onRetry,
  retryAccessibilityLabel,
  testID,
}: {
  variant: LoadErrorBannerVariant;
  message: string;
  onRetry: () => void;
  retryAccessibilityLabel: string;
  testID?: string;
}) {
  const { colors } = useTheme();
  const styles = useStyles();
  const isList = variant === "list";
  return (
    <View
      style={[styles.banner, isList ? styles.listBanner : styles.detailBanner]}
      testID={testID}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
    >
      {isList && (
        <Ionicons name="alert-circle-outline" size={18} color={colors.error} />
      )}
      <Text style={[styles.text, isList ? styles.listText : styles.detailText]}>
        {message}
      </Text>
      <TouchableOpacity
        onPress={onRetry}
        hitSlop={hitSlop.md}
        accessibilityLabel={retryAccessibilityLabel}
        accessibilityRole="button"
      >
        <Text
          style={[styles.retry, isList ? styles.listRetry : styles.detailText]}
        >
          Retry
        </Text>
      </TouchableOpacity>
    </View>
  );
});

const useStyles = createStyles((colors) => ({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.sm,
  },
  detailBanner: {
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.warningBg,
  },
  listBanner: {
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.error,
    backgroundColor: colors.white,
  },
  text: {
    flex: 1,
    fontSize: fontSize.sm,
  },
  detailText: {
    color: colors.warningText,
  },
  listText: {
    color: colors.foreground,
  },
  retry: {
    fontSize: fontSize.sm,
    fontWeight: "600",
  },
  listRetry: {
    color: colors.primaryText,
  },
}));
