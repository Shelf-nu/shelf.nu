/**
 * The middle of the Scan tab in scanner mode: what shows where the camera's
 * scan frame would be. The animated icon and "Ready to scan" while scans
 * land; "Scanner paused. Tap to resume" when they won't (the hidden scan
 * field lost focus). That message is scanner mode's only listening
 * indicator: there is no permanent dot.
 *
 * The action pills above and the instruction line below say what a trigger
 * press does, as they do over the camera.
 *
 * @see {@link file://./scanner-screen.tsx}
 * @see {@link file://./scanner-ready-icon.tsx}
 */
import { Pressable, Text, View } from "react-native";
import { fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { ScannerReadyIcon } from "@/components/scanner/scanner-ready-icon";

/** Props for {@link ScannerReadyView}. */
type ScannerReadyViewProps = {
  /** Width and height of the area, the same as the camera's scan frame. */
  size: number;
  /** True while scans won't land. */
  paused: boolean;
  /** Takes the scanner back (focuses the hidden scan field). */
  onResume: () => void;
};

/**
 * Renders the ready or paused state.
 *
 * @param props - See {@link ScannerReadyViewProps}.
 */
export function ScannerReadyView({
  size,
  paused,
  onResume,
}: ScannerReadyViewProps) {
  const styles = useStyles();
  const icon = (
    <ScannerReadyIcon size={Math.round(size * 0.46)} paused={paused} />
  );

  if (paused) {
    return (
      <Pressable
        testID="scanner-paused"
        style={[styles.area, { width: size, height: size }]}
        onPress={onResume}
        accessibilityRole="button"
        accessibilityLabel="Scanner paused. Tap to resume"
      >
        <View style={styles.dimmed}>{icon}</View>
        <Text style={styles.title}>Scanner paused</Text>
        <Text style={styles.subtitle}>Tap to resume</Text>
      </Pressable>
    );
  }

  return (
    <View
      testID="scanner-ready"
      style={[styles.area, { width: size, height: size }]}
      accessible
      accessibilityLabel="Ready to scan"
    >
      {icon}
      <Text style={styles.title}>Ready to scan</Text>
    </View>
  );
}

const useStyles = createStyles(() => ({
  area: {
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.md,
  },
  dimmed: {
    opacity: 0.6,
  },
  title: {
    color: "#fff",
    fontSize: fontSize.xxl,
    fontWeight: "700",
    textAlign: "center",
  },
  subtitle: {
    color: "rgba(255,255,255,0.75)",
    fontSize: fontSize.base,
    textAlign: "center",
  },
}));
