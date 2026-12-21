/**
 * The "Ready to scan" icon: a barcode inside scan corners on a soft orange
 * tile, with an orange laser line that sweeps up and down while the corners
 * gently pulse (one cycle every 2.6 s).
 *
 * The motion is the listening signal of scanner mode: it runs while scans
 * land and stops when they don't (`paused`). It also stops when the phone's
 * Reduce Motion setting is on; the line then rests across the middle.
 *
 * Drawn with react-native-svg in three layers (tile and bars, corners, laser)
 * so the moving parts are plain views animated on the native driver. The
 * laser sits in a rounded, clipped window the size of the scan area.
 *
 * @see {@link file://./scanner-ready-view.tsx}
 */
import { useEffect, useRef } from "react";
import { Animated, Easing, Platform, StyleSheet, View } from "react-native";
import Svg, {
  Defs,
  G,
  LinearGradient,
  Path,
  Rect,
  Stop,
} from "react-native-svg";
import { useReducedMotion } from "@/lib/a11y";

/** The drawing's own coordinate size. */
const VIEWBOX = 92;
/** The clipped scan area the laser moves in, in drawing units. */
const CLIP = { x: 18, y: 18, size: 56, radius: 6 };
/** How far the laser moves each way from the middle, in drawing units. */
const SWEEP = 13;
/** One full sweep down and back, and one full pulse. */
const CYCLE_MS = 2600;
/** Brand orange and the tile colours. */
const ORANGE = "#EF6820";
const TILE_FILL = "#FFF6ED";
const TILE_STROKE = "#FDDCC4";
const BAR_FILL = "#1D2939";

/** x and width of each bar of the barcode, in drawing units. */
const BARS: [number, number][] = [
  [30, 3],
  [35, 1.5],
  [38.5, 3],
  [43.5, 1.5],
  [47, 4],
  [53, 1.5],
  [56.5, 3],
  [61, 1.5],
];

const CORNERS_PATH =
  "M20 33v-7a6 6 0 0 1 6-6h7M59 20h7a6 6 0 0 1 6 6v7M72 59v7a6 6 0 0 1-6 6h-7M33 72h-7a6 6 0 0 1-6-6v-7";

/** Props for {@link ScannerReadyIcon}. */
type ScannerReadyIconProps = {
  /** Width and height in points. */
  size?: number;
  /** True while scans won't land: the motion stops. */
  paused?: boolean;
};

/**
 * Runs `value` from 0 to 1 and back, forever, with the given easing per half.
 *
 * @returns Stops the loop.
 */
function startLoop(value: Animated.Value, easing: (t: number) => number) {
  const half = (toValue: number) =>
    Animated.timing(value, {
      toValue,
      duration: CYCLE_MS / 2,
      easing,
      useNativeDriver: Platform.OS !== "web",
    });
  const loop = Animated.loop(Animated.sequence([half(1), half(0)]));
  loop.start();
  return () => loop.stop();
}

/**
 * Renders the animated icon.
 *
 * @param props - See {@link ScannerReadyIconProps}.
 */
export function ScannerReadyIcon({
  size = 92,
  paused = false,
}: ScannerReadyIconProps) {
  const reduceMotion = useReducedMotion();
  // 0 = laser at the top of its sweep, 1 = at the bottom, 0.5 = the middle.
  const sweep = useRef(new Animated.Value(0.5)).current;
  // 0 = corners at full size, 1 = at their smallest.
  const pulse = useRef(new Animated.Value(0)).current;
  const moving = !paused && !reduceMotion;

  useEffect(() => {
    if (!moving) {
      sweep.setValue(0.5);
      pulse.setValue(0);
      return;
    }
    sweep.setValue(0);
    pulse.setValue(0);
    const stopSweep = startLoop(sweep, Easing.bezier(0.45, 0, 0.55, 1));
    const stopPulse = startLoop(pulse, Easing.bezier(0.42, 0, 0.58, 1));
    return () => {
      stopSweep();
      stopPulse();
    };
  }, [moving, sweep, pulse]);

  const scale = size / VIEWBOX;
  const clipSize = CLIP.size * scale;

  return (
    <View
      style={{ width: size, height: size }}
      // Decorative: the text beside it says what it means.
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="scanner-ready-icon"
    >
      <Svg width={size} height={size} viewBox={`0 0 ${VIEWBOX} ${VIEWBOX}`}>
        <Rect
          x={2}
          y={2}
          width={88}
          height={88}
          rx={24}
          fill={TILE_FILL}
          stroke={TILE_STROKE}
          strokeWidth={1.5}
        />
        <G fill={BAR_FILL}>
          {BARS.map(([x, width]) => (
            <Rect key={x} x={x} y={32} width={width} height={28} rx={0.75} />
          ))}
        </G>
      </Svg>

      <Animated.View
        style={[
          StyleSheet.absoluteFill,
          {
            transform: [
              {
                scale: pulse.interpolate({
                  inputRange: [0, 1],
                  outputRange: [1, 0.94],
                }),
              },
            ],
          },
        ]}
      >
        <Svg width={size} height={size} viewBox={`0 0 ${VIEWBOX} ${VIEWBOX}`}>
          <Path
            d={CORNERS_PATH}
            fill="none"
            stroke={ORANGE}
            strokeWidth={3.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      </Animated.View>

      <View
        style={{
          position: "absolute",
          left: CLIP.x * scale,
          top: CLIP.y * scale,
          width: clipSize,
          height: clipSize,
          borderRadius: CLIP.radius * scale,
          overflow: "hidden",
        }}
      >
        <Animated.View
          style={{
            width: clipSize,
            height: clipSize,
            transform: [
              {
                translateY: sweep.interpolate({
                  inputRange: [0, 1],
                  outputRange: [-SWEEP * scale, SWEEP * scale],
                }),
              },
            ],
          }}
        >
          <Svg
            width={clipSize}
            height={clipSize}
            viewBox={`${CLIP.x} ${CLIP.y} ${CLIP.size} ${CLIP.size}`}
          >
            <Defs>
              <LinearGradient id="scnBeam" x1="0" y1="0" x2="1" y2="0">
                <Stop offset="0" stopColor={ORANGE} stopOpacity={0} />
                <Stop offset="0.18" stopColor={ORANGE} />
                <Stop offset="0.82" stopColor={ORANGE} />
                <Stop offset="1" stopColor={ORANGE} stopOpacity={0} />
              </LinearGradient>
              <LinearGradient id="scnGlow" x1="0" y1="0" x2="0" y2="1">
                <Stop offset="0" stopColor={ORANGE} stopOpacity={0} />
                <Stop offset="0.5" stopColor={ORANGE} stopOpacity={0.32} />
                <Stop offset="1" stopColor={ORANGE} stopOpacity={0} />
              </LinearGradient>
            </Defs>
            <Rect x={12} y={40} width={68} height={12} fill="url(#scnGlow)" />
            <Rect
              x={12}
              y={44.75}
              width={68}
              height={2.5}
              rx={1.25}
              fill="url(#scnBeam)"
            />
          </Svg>
        </Animated.View>
      </View>
    </View>
  );
}
