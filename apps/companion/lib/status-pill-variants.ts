/**
 * Status pill looks: the exact padding, gap, dot size and type weight of each
 * kind of status pill the companion draws, kept as one table so every pill of
 * a kind is the same size.
 *
 * Four looks, one per kind of surface:
 * - `row`: a list row (assets, custody, link QR, booking rows, the booking kit
 *   header). The smallest pill.
 * - `header`: beside a detail screen's title (asset detail, kit detail), and
 *   on a kit's member rows.
 * - `kitList`: a row on the kits list. Wider gap, heavier type.
 * - `home`: an asset row on Home. Heavier type and an 8pt dot.
 *
 * Colours are not here: the caller resolves them from the theme's status
 * palettes and hands them to `StatusPill`.
 *
 * This module must stay free of React Native, Expo and `@/` imports: its test
 * runs under Node's test runner.
 *
 * @see {@link file://../components/status-pill.tsx} the component that draws these
 * @see ./status-pill-variants.test.ts
 */

import { borderRadius, fontSize, spacing } from "./constants";

/** Which status pill look to draw. See the module comment for where each one is used. */
export type StatusPillVariant = "row" | "header" | "kitList" | "home";

/** The numbers that tell one look from another. */
type VariantMetrics = {
  paddingHorizontal: number;
  paddingVertical: number;
  /** Space between the leading mark and the label. */
  gap: number;
  /** Width and height of the leading dot; it is drawn as a circle. */
  dotSize: number;
  fontWeight: "500" | "600";
};

/**
 * Every look's numbers. A change here is a visible change on every screen that
 * draws that look.
 */
const STATUS_PILL_VARIANTS: Record<StatusPillVariant, VariantMetrics> = {
  row: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    gap: 4,
    dotSize: 6,
    fontWeight: "500",
  },
  header: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    gap: 4,
    dotSize: 6,
    fontWeight: "500",
  },
  kitList: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    gap: 5,
    dotSize: 6,
    fontWeight: "600",
  },
  home: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    gap: 4,
    dotSize: 8,
    fontWeight: "600",
  },
};

/** The three styles a status pill is drawn with, without its colours. */
type StatusPillStyles = {
  pill: {
    flexDirection: "row";
    alignItems: "center";
    paddingHorizontal: number;
    paddingVertical: number;
    borderRadius: number;
    gap: number;
  };
  dot: { width: number; height: number; borderRadius: number };
  text: { fontSize: number; fontWeight: "500" | "600" };
};

/** How a status pill and the chip beside it are laid out together. */
type StatusChipStackStyle = {
  flexDirection: "row" | "column";
  alignItems: "center" | "flex-end";
  flexWrap: "wrap" | "nowrap";
  gap: number;
};

/**
 * How a status pill and a chip drawn with it ("Out of service", "Has
 * out-of-service asset") sit together. Beside a detail title there is room
 * for the two in a row; on a list row the chip goes under the pill, so the
 * title keeps its width at 375pt.
 *
 * @param variant - The pill's look
 * @returns The container style
 */
export function statusChipStackStyle(
  variant: StatusPillVariant
): StatusChipStackStyle {
  return variant === "header"
    ? { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }
    : {
        flexDirection: "column",
        alignItems: "flex-end",
        flexWrap: "nowrap",
        gap: 4,
      };
}

/**
 * The styles for one status pill look, ready for `StyleSheet.create`.
 *
 * Every look is a fully rounded row with the label in the extra-small type
 * size; the look picks the padding, the gap, the dot size and the weight.
 *
 * @param variant - Which look to build
 * @returns The pill container, leading dot and label styles
 */
export function statusPillStyles(variant: StatusPillVariant): StatusPillStyles {
  const metrics = STATUS_PILL_VARIANTS[variant];
  return {
    pill: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: metrics.paddingHorizontal,
      paddingVertical: metrics.paddingVertical,
      borderRadius: borderRadius.pill,
      gap: metrics.gap,
    },
    dot: {
      width: metrics.dotSize,
      height: metrics.dotSize,
      borderRadius: metrics.dotSize / 2,
    },
    text: { fontSize: fontSize.xs, fontWeight: metrics.fontWeight },
  };
}
