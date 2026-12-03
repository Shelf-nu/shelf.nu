/**
 * StatusPill: the rounded status chip drawn for assets and kits. A coloured
 * pill holding a leading mark (a dot, a check, or nothing) and a short label.
 *
 * It knows nothing about assets, kits or bookings: the caller hands it the
 * colours and the words. For an asset's or a kit's own status use
 * `AssetStatusBadge` or `KitStatusBadge`, which resolve both. Draw this
 * directly only when the colours come from somewhere else, such as a
 * booking-scoped state on a booking row.
 *
 * Booking and audit status pills keep their own look and do not use this.
 *
 * @see {@link file://../lib/status-pill-variants.ts} the size of each look
 * @see {@link file://./asset-status-badge.tsx} the asset and kit badges
 */
import { Ionicons } from "@expo/vector-icons";
import { StyleSheet, Text, View } from "react-native";

import {
  statusPillStyles,
  type StatusPillVariant,
} from "@/lib/status-pill-variants";

/** What sits before the label: a dot, a check mark, or nothing. */
export type StatusPillLeading = "dot" | "none" | "check";

/** Size of the check mark in points. It takes the dot's place. */
const CHECK_ICON_SIZE = 10;

/** One stylesheet per look. The looks do not change with the theme. */
const VARIANT_STYLES: Record<
  StatusPillVariant,
  ReturnType<typeof statusPillStyles>
> = {
  row: StyleSheet.create(statusPillStyles("row")),
  header: StyleSheet.create(statusPillStyles("header")),
  kitList: StyleSheet.create(statusPillStyles("kitList")),
  home: StyleSheet.create(statusPillStyles("home")),
};

type StatusPillProps = {
  /** Which look to draw. See `StatusPillVariant`. */
  variant: StatusPillVariant;
  /** The mark before the label. */
  leading: StatusPillLeading;
  /** The pill's fill (`bg`) and ink (`text`). The dot and check use the ink. */
  colors: { bg: string; text: string };
  /** The words inside the pill. */
  label: string;
};

/**
 * A status chip in one of the shared looks.
 *
 * @param props.variant - Which look to draw
 * @param props.leading - The mark before the label
 * @param props.colors - Fill and ink of the pill
 * @param props.label - The words inside the pill
 * @returns The pill element
 */
export function StatusPill({
  variant,
  leading,
  colors,
  label,
}: StatusPillProps) {
  const styles = VARIANT_STYLES[variant];
  return (
    <View style={[styles.pill, { backgroundColor: colors.bg }]}>
      {leading === "dot" ? (
        <View style={[styles.dot, { backgroundColor: colors.text }]} />
      ) : leading === "check" ? (
        <Ionicons name="checkmark" size={CHECK_ICON_SIZE} color={colors.text} />
      ) : null}
      <Text style={[styles.text, { color: colors.text }]}>{label}</Text>
    </View>
  );
}
