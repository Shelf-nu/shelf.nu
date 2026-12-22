/**
 * ListErrorBanner: the line at the top of a list that says its last load
 * failed while rows are still on screen, with a Retry. The rows stay under
 * it; a list with no rows gets its full error view instead (see
 * `listErrorView` in `lib/asset-list-refresh.ts`).
 *
 * @see {@link file://../../app/(tabs)/assets/index.tsx}
 * @see {@link file://../../app/(tabs)/assets/kits/index.tsx}
 */
import { memo } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { borderRadius, fontSize, hitSlop, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { useTheme } from "@/lib/theme-context";

/**
 * The list error banner.
 *
 * @param props - Component props.
 * @param props.message - The load error to show.
 * @param props.onRetry - Loads the list again.
 * @param props.retryAccessibilityLabel - Screen-reader label for Retry, such
 *   as "Retry loading kits".
 * @returns The banner element.
 */
export const ListErrorBanner = memo(function ListErrorBanner({
  message,
  onRetry,
  retryAccessibilityLabel,
}: {
  message: string;
  onRetry: () => void;
  retryAccessibilityLabel: string;
}) {
  const { colors } = useTheme();
  const styles = useStyles();
  return (
    <View
      style={styles.banner}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
    >
      <Ionicons name="alert-circle-outline" size={18} color={colors.error} />
      <Text style={styles.text}>{message}</Text>
      <TouchableOpacity
        onPress={onRetry}
        hitSlop={hitSlop.md}
        accessibilityLabel={retryAccessibilityLabel}
        accessibilityRole="button"
      >
        <Text style={styles.retry}>Retry</Text>
      </TouchableOpacity>
    </View>
  );
});

const useStyles = createStyles((colors) => ({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.error,
    backgroundColor: colors.white,
  },
  text: {
    flex: 1,
    fontSize: fontSize.sm,
    color: colors.foreground,
  },
  retry: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.primaryText,
  },
}));
