/**
 * ReloadErrorBanner: the line over a detail screen that says its last reload
 * failed, with a Retry. The record that was already loaded stays on screen
 * under it; a record that never loaded gets the screen's full error view
 * instead (see `detailScreenView` and `loadErrorPlacement` in
 * `lib/refresh-on-refusal.ts`).
 *
 * @see {@link file://../../app/(tabs)/bookings/[id].tsx}
 * @see {@link file://../../app/(tabs)/assets/kits/[id].tsx}
 */
import { memo } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";

/**
 * The reload error banner.
 *
 * @param props - Component props.
 * @param props.message - The load error to show.
 * @param props.onRetry - Loads the record again.
 * @param props.retryAccessibilityLabel - Screen-reader label for Retry, such
 *   as "Retry loading booking".
 * @param props.testID - Test id of the banner.
 * @returns The banner element.
 */
export const ReloadErrorBanner = memo(function ReloadErrorBanner({
  message,
  onRetry,
  retryAccessibilityLabel,
  testID,
}: {
  message: string;
  onRetry: () => void;
  retryAccessibilityLabel: string;
  testID?: string;
}) {
  const styles = useStyles();
  return (
    <View
      style={styles.banner}
      testID={testID}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
    >
      <Text style={styles.text}>{message}</Text>
      <TouchableOpacity
        onPress={onRetry}
        accessibilityLabel={retryAccessibilityLabel}
        accessibilityRole="button"
        hitSlop={8}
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
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    backgroundColor: colors.warningBg,
  },
  text: {
    flex: 1,
    fontSize: fontSize.sm,
    color: colors.warningText,
  },
  retry: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.warningText,
  },
}));
