/**
 * "Return to" at check-in: the row that shows where a quantity-tracked row's
 * returned units go, and the picker it opens.
 *
 * The picker is the org location tree ({@link LocationPicker}) with the
 * origin pinned first as "Where they came from (<label>)". Picking the origin,
 * or the origin's own location in the tree, means "no choice": nothing is
 * sent and the units go back where they came from. Any other location becomes
 * the units' new home.
 *
 * Used by the booking screen's check-in disposition sheet and by the scanner's
 * check-in list. Shown only when the booking payload says the caller may
 * choose (`canChooseReturnLocation`) and the row has an origin; the server
 * refuses choices from anyone else.
 *
 * @see ./location-picker.tsx
 * @see ../lib/checkin-return-location.ts the wording and the request field
 */
import { View, Text, TouchableOpacity } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { Location, ReturnOrigin } from "@/lib/api";
import { describeReturnOriginOption } from "@/lib/checkin-return-location";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { createStyles } from "@/lib/create-styles";
import { useTheme } from "@/lib/theme-context";
import { LocationPicker } from "./location-picker";

/** A picked destination, kept with its name for display. */
export type ReturnLocationChoice = { id: string; name: string };

/** Props for {@link ReturnLocationPicker}. */
type ReturnLocationPickerProps = {
  visible: boolean;
  orgId: string;
  /** Where the units go when nothing is picked. */
  origin: ReturnOrigin;
  /** The picked location, or null for "where they came from". */
  value: ReturnLocationChoice | null;
  /** Called with the picked location, or null for "where they came from". */
  onChange: (value: ReturnLocationChoice | null) => void;
  onClose: () => void;
};

/**
 * The "Return to" location picker.
 *
 * @param props - {@link ReturnLocationPickerProps}
 * @returns The picker modal
 */
export function ReturnLocationPicker({
  visible,
  orgId,
  origin,
  value,
  onChange,
  onClose,
}: ReturnLocationPickerProps) {
  const handleSelect = (location: Location) => {
    // The origin's own location is the same answer as the origin option.
    onChange(
      location.id === origin.locationId
        ? null
        : { id: location.id, name: location.name }
    );
  };

  return (
    <LocationPicker
      visible={visible}
      orgId={orgId}
      title="Return to"
      currentLabel="Selected"
      currentLocationId={value?.id}
      leadingOption={{
        label: describeReturnOriginOption(origin),
        selected: value == null,
        onPress: () => onChange(null),
      }}
      onSelect={handleSelect}
      onClose={onClose}
    />
  );
}

/** Props for {@link ReturnToRow}. */
type ReturnToRowProps = {
  origin: ReturnOrigin;
  value: ReturnLocationChoice | null;
  /** Units this row also holds through a kit, which never move. */
  hasKitUnits?: boolean;
  disabled?: boolean;
  onPress: () => void;
};

/**
 * One labelled "Return to" row: the current answer, tappable to change it.
 * While a new location is picked, a hint says the returned units move there.
 *
 * @param props - {@link ReturnToRowProps}
 * @returns The row
 */
export function ReturnToRow({
  origin,
  value,
  hasKitUnits = false,
  disabled = false,
  onPress,
}: ReturnToRowProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  const answer = value ? value.name : describeReturnOriginOption(origin);

  return (
    <View style={styles.section}>
      <TouchableOpacity
        style={[styles.row, disabled && styles.disabled]}
        onPress={onPress}
        disabled={disabled}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={`Return to: ${answer}`}
        accessibilityHint="Choose where the returned units go"
        accessibilityState={{ disabled }}
      >
        <Text style={styles.label}>Return to</Text>
        <Text
          style={[styles.answer, value && styles.answerMoved]}
          numberOfLines={1}
        >
          {answer}
        </Text>
        <Ionicons name="chevron-forward" size={18} color={colors.muted} />
      </TouchableOpacity>
      {value ? (
        <Text style={styles.hint}>
          The returned units move to this location.
        </Text>
      ) : null}
      {hasKitUnits ? (
        <Text style={styles.hint}>Units in a kit go back with their kit.</Text>
      ) : null}
    </View>
  );
}

const useStyles = createStyles((colors) => ({
  section: {
    gap: spacing.xs,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingVertical: 12,
    paddingHorizontal: 12,
    backgroundColor: colors.white,
  },
  disabled: {
    opacity: 0.5,
  },
  label: {
    fontSize: fontSize.base,
    fontWeight: "500",
    color: colors.foreground,
  },
  answer: {
    flex: 1,
    textAlign: "right",
    fontSize: fontSize.base,
    color: colors.foregroundSecondary,
  },
  answerMoved: {
    color: colors.foreground,
    fontWeight: "600",
  },
  hint: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
}));
