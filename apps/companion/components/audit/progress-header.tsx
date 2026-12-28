/**
 * The scanner's progress line: lines fully found of those expected, pools
 * counted short or not counted and unexpected assets beside it, and a bar of
 * lines scanned.
 *
 * Worded like the web scan drawer's title, which leaves pools without a count
 * to its units line; the phone has no units line, so it names them here. The
 * bar and its percentage count every expected line scanned at any count; the
 * found figure leaves out pools counted short or not counted (see
 * `scannedResult` in lib/audit-result.ts).
 *
 * @see {@link file://./../../app/(tabs)/audits/scan.tsx}
 */
import React from "react";
import { View, Text, Animated } from "react-native";
import { progressExtras } from "@/lib/audit-result";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { fontSize, spacing } from "@/lib/constants";

/**
 * The largest text scale the header follows: iOS's largest standard text size
 * (body 23 pt against the default 17 pt). Above it, at the accessibility
 * sizes, four wrapped figures would push the scanned list under the Complete
 * Audit button in the fixed-height panel; the figures stay readable at this
 * size and the list stays reachable.
 */
export const PROGRESS_HEADER_MAX_FONT_SCALE = 23 / 17;

/** Props for {@link ProgressHeader}. */
type ProgressHeaderProps = {
  /** Expected lines fully found (pools counted short left out). */
  foundCount: number;
  /** Located pools counted below what was expected. */
  countedShort?: number;
  /** Located pools without a count. */
  notCounted?: number;
  expectedCount: number;
  unexpectedCount: number;
  progressAnim: Animated.Value;
  progressPercent: number;
};

/**
 * Renders the scanner's progress line and bar.
 *
 * @param props - See {@link ProgressHeaderProps}.
 */
export function ProgressHeader({
  foundCount,
  countedShort = 0,
  notCounted = 0,
  expectedCount,
  unexpectedCount,
  progressAnim,
  progressPercent,
}: ProgressHeaderProps) {
  const { colors } = useTheme();
  const styles = useStyles();

  return (
    <View style={styles.progressSection}>
      <View style={styles.progressHeader}>
        <Text
          style={styles.progressLabel}
          maxFontSizeMultiplier={PROGRESS_HEADER_MAX_FONT_SCALE}
        >
          {foundCount}/{expectedCount} found
        </Text>
        {progressExtras(countedShort, notCounted).map((extra) => (
          <Text
            key={extra}
            style={styles.progressUnexpected}
            maxFontSizeMultiplier={PROGRESS_HEADER_MAX_FONT_SCALE}
          >
            {extra}
          </Text>
        ))}
        {unexpectedCount > 0 && (
          <Text
            style={styles.progressUnexpected}
            maxFontSizeMultiplier={PROGRESS_HEADER_MAX_FONT_SCALE}
          >
            +{unexpectedCount} unexpected
          </Text>
        )}
        <Text
          style={styles.progressPercent}
          accessibilityLabel={`${progressPercent}% scanned`}
          maxFontSizeMultiplier={PROGRESS_HEADER_MAX_FONT_SCALE}
        >
          {progressPercent}% scanned
        </Text>
      </View>
      <View style={styles.progressTrack}>
        <Animated.View
          style={[
            styles.progressFill,
            {
              width: progressAnim.interpolate({
                inputRange: [0, 1],
                outputRange: ["0%", "100%"],
              }),
              backgroundColor:
                progressPercent === 100 ? colors.success : colors.progressBar,
            },
          ]}
        />
      </View>
    </View>
  );
}

const useStyles = createStyles((colors) => ({
  progressSection: {
    gap: spacing.xs,
  },
  progressHeader: {
    flexDirection: "row",
    // Up to four figures and the percentage: on a narrow phone, or with large
    // text, they wrap to a second line instead of running off the edge.
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: spacing.sm,
    rowGap: spacing.xs,
  },
  progressLabel: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.foreground,
  },
  progressUnexpected: {
    fontSize: fontSize.xs,
    // `warningText` is the foreground twin of the `warning` fill token: 7.09:1
    // as text on this panel, against 2.29:1 for the fill. It aliases `warning`
    // in dark mode, so only light mode changes.
    color: colors.warningText,
    fontWeight: "500",
  },
  progressPercent: {
    fontSize: fontSize.sm,
    fontWeight: "700",
    color: colors.progressBar,
    marginLeft: "auto",
  },
  progressTrack: {
    height: 6,
    backgroundColor: colors.borderLight,
    borderRadius: 3,
    overflow: "hidden",
  },
  progressFill: {
    height: 6,
    borderRadius: 3,
  },
}));
