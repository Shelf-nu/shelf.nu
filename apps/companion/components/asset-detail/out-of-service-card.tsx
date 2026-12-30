/**
 * OutOfServiceCard: the red card under an out-of-service asset's title that
 * says why it is out of service, since when, by whom, and when it is expected
 * back, with an "Overdue" mark once that date has passed, then whether it
 * comes back available for bookings. The "By" line is left out when the server
 * names nobody (the member is gone, or an older server), as on the web card.
 *
 * Every member who can see the asset sees the card, whatever their role. The
 * "Put back in service" action shows only for members holding
 * `asset: out-of-service` (the screen decides, through
 * `outOfServiceActionFor`).
 *
 * The expected-back date is a calendar date: it is formatted from its bare
 * `YYYY-MM-DD` with `@shelf/datetime` (through `useDateFormatter`), which
 * never shifts it by a time zone.
 *
 * @see {@link file://../../lib/out-of-service.ts} outOfServiceCard, the content
 * @see {@link file://../../app/(tabs)/assets/[id].tsx} the consumer
 */
import { memo } from "react";
import { ActivityIndicator, Text, TouchableOpacity, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  ASSET_DISPLAY_STATE_LABELS,
  OUT_OF_SERVICE_ACTION_LABELS,
} from "@shelf/labels";

import { borderRadius, fontSize, spacing } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import type { OutOfServiceCard as OutOfServiceCardContent } from "@/lib/out-of-service";
import { useTheme } from "@/lib/theme-context";
import { useDateFormatter } from "@/lib/use-date-formatter";

type OutOfServiceCardProps = {
  /** From `outOfServiceCard`. */
  card: OutOfServiceCardContent;
  /** Called when "Put back in service" is tapped. No button without it. */
  onPutBack?: () => void;
  /** Shows a spinner in place of the action while it runs. */
  busy?: boolean;
};

/**
 * The out-of-service card.
 *
 * @param props.card - Reason, since, by whom, expected back, the overdue flag
 *   and whether it comes back bookable
 * @param props.onPutBack - The put-back action, for members who may
 * @param props.busy - Whether the put-back is in flight
 * @returns The card element
 */
export const OutOfServiceCard = memo(function OutOfServiceCard({
  card,
  onPutBack,
  busy = false,
}: OutOfServiceCardProps) {
  const { colors } = useTheme();
  const styles = useStyles();
  const { formatDate, formatDateTime } = useDateFormatter();

  const since = formatDateTime(card.since);
  const expectedBack = card.expectedBack ? formatDate(card.expectedBack) : null;

  return (
    // Not one accessible element: that would hide the put-back button inside
    // it from a screen reader. Each line is read in order instead.
    <View style={styles.card} testID="out-of-service-card">
      <View style={styles.headingRow}>
        <Ionicons name="construct-outline" size={18} color={colors.errorText} />
        <Text style={styles.heading}>
          {ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE}
        </Text>
      </View>
      {card.reason ? <Text style={styles.reason}>{card.reason}</Text> : null}
      <Text style={styles.meta}>Since {since}</Text>
      {card.by ? <Text style={styles.meta}>By {card.by}</Text> : null}
      {expectedBack ? (
        <View style={styles.expectedRow}>
          <Text style={styles.meta}>Expected back {expectedBack}</Text>
          {card.overdue ? (
            <View
              style={styles.overdue}
              testID="out-of-service-overdue"
              accessible
              accessibilityLabel="Overdue"
            >
              <Text style={styles.overdueText}>Overdue</Text>
            </View>
          ) : null}
        </View>
      ) : null}
      {card.comesBack ? (
        <Text style={styles.meta}>{card.comesBack}</Text>
      ) : null}
      {onPutBack ? (
        busy ? (
          <ActivityIndicator
            size="small"
            color={colors.errorText}
            style={styles.busy}
          />
        ) : (
          <TouchableOpacity
            style={styles.action}
            onPress={onPutBack}
            // The visible pill is compact; the slop brings the touch target
            // to the 44pt minimum.
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            activeOpacity={0.7}
            accessibilityRole="button"
            // Names the asset, as "Reinstate asset" does, so it reads apart
            // from the confirm's own "Put back in service" button.
            accessibilityLabel="Put asset back in service"
            testID="out-of-service-put-back"
          >
            <Text style={styles.actionText}>
              {OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK}
            </Text>
          </TouchableOpacity>
        )
      ) : null}
    </View>
  );
});

const useStyles = createStyles((colors) => ({
  card: {
    gap: spacing.xs,
    backgroundColor: colors.errorBg,
    borderWidth: 1,
    borderColor: colors.errorBorder,
    borderRadius: borderRadius.md,
    padding: spacing.md,
  },
  headingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  heading: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.errorText,
  },
  reason: {
    fontSize: fontSize.base,
    color: colors.foreground,
  },
  meta: {
    fontSize: fontSize.sm,
    color: colors.gray700,
  },
  expectedRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  overdue: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: borderRadius.pill,
    backgroundColor: colors.errorText,
  },
  overdueText: {
    fontSize: fontSize.xs,
    fontWeight: "600",
    color: colors.errorBg,
  },
  busy: {
    alignSelf: "flex-start",
    marginTop: spacing.xs,
  },
  action: {
    alignSelf: "flex-start",
    minHeight: 32,
    justifyContent: "center",
    marginTop: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.gray300,
    backgroundColor: colors.white,
  },
  actionText: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.gray700,
  },
}));
