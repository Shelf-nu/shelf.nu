/**
 * ReportProblemButton: the asset screen's "Report an issue" entry, a quiet
 * outlined row below the quick actions.
 *
 * It stands apart from `QuickActions`, which renders nothing for members who
 * may not change the asset, because those members are the ones most likely to
 * report a problem with it. Whether it shows, and whether it is on, is
 * `reportProblemEntry`.
 *
 * @see {@link file://../../lib/problem-report.ts} reportProblemEntry
 * @see {@link file://./report-problem-sheet.tsx} the sheet it opens
 */
import { Text, TouchableOpacity } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { PROBLEM_REPORT_LABELS } from "@shelf/labels";
import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import type { ReportProblemEntry } from "@/lib/problem-report";
import { useTheme } from "@/lib/theme-context";

/**
 * The "Report an issue" button. Renders nothing for a hidden entry; a
 * disabled entry (an archived asset) renders off, with its reason as the
 * screen-reader hint, as the quick actions do.
 *
 * @param props.entry - How the screen offers the action
 * @param props.onPress - Opens the report sheet
 * @returns The button, or null
 */
export function ReportProblemButton({
  entry,
  onPress,
}: {
  entry: ReportProblemEntry;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const styles = useStyles();
  if (entry.kind === "hidden") return null;
  const disabled = entry.kind === "disabled";

  return (
    <TouchableOpacity
      testID="report-problem-button"
      style={[styles.button, disabled && styles.disabled]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.7}
      accessibilityLabel={PROBLEM_REPORT_LABELS.ACTION}
      accessibilityHint={disabled ? entry.reason : undefined}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
    >
      <Ionicons name="flag-outline" size={18} color={colors.foreground} />
      <Text style={styles.text}>{PROBLEM_REPORT_LABELS.ACTION}</Text>
    </TouchableOpacity>
  );
}

const useStyles = createStyles((colors) => ({
  button: {
    minHeight: 44,
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
    paddingVertical: 10,
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.gray300,
  },
  disabled: {
    opacity: 0.5,
  },
  text: {
    color: colors.gray700,
    fontSize: fontSize.sm,
    fontWeight: "600",
  },
}));
