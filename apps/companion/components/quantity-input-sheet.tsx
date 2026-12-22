/**
 * QuantityInputSheet — a page-sheet modal that asks "how many units?" for
 * quantity-custody actions on QUANTITY_TRACKED assets (assign N units to a
 * member / release N units from a holder).
 *
 * Follows the house selection-flow contract (TeamMemberPicker/LocationPicker):
 * `<Modal animationType="slide" presentationStyle="pageSheet">` + SafeAreaView
 * + header-with-close. The numeric input mirrors the asset-edit fields
 * (components/asset-edit/valuation-field.tsx): TextInput with a digits-only
 * clean, white background, gray300 1px border. React Native has no usable
 * prompt (Alert.prompt is iOS-only and unused in the app), hence this sheet.
 *
 * The sheet's explicit confirm button IS the confirmation step: callers must
 * not stack a second Alert on top of `onSubmit`.
 *
 * With `entry="pad"` the number is set with -/+ and on-screen number buttons
 * instead of a text field. The scan screens use it for counts: no keyboard
 * opens, and a hardware scanner's typed label can never land in the count.
 *
 * Confirming does not close the sheet. The caller sends the request with the
 * sheet still open and passes `isSubmitting` while it runs; the inputs lock,
 * the confirm button shows a spinner, and the sheet cannot be dismissed until
 * the request settles. It closes only once the server accepts the change, so
 * a refusal keeps the entered numbers.
 *
 * @see {@link file://../app/(tabs)/assets/[id].tsx} assign/release consumers
 * @see {@link file://../app/(tabs)/bookings/[id].tsx} the check-out queue consumer
 * @see {@link file://../app/(tabs)/bookings/add-assets.tsx} the reserve-model consumer
 * @see {@link file://./team-member-picker.tsx} the modal contract this mirrors
 */
import { useRef, useState } from "react";
import {
  View,
  Text,
  Modal,
  ScrollView,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  type TextInputInstance,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { formatQuantity } from "@/lib/quantity-format";
import { applyCountPadKey, type CountPadKey } from "@/lib/scan-count";
import type { SourcePickerOption } from "@/lib/custody-source-options";
import { useSheetColumnStyle } from "@/lib/use-content-gutter";
import { HardwareScanCatcher } from "@/components/scanner/hardware-scan-catcher";

type Props = {
  /** Whether the sheet is shown. */
  visible: boolean;
  /** Header title, e.g. "Assign Quantity". */
  title: string;
  /** Optional context line under the header, e.g. the custodian's name. */
  subtitle?: string;
  /** Upper bound for the quantity (inclusive). Submit is disabled above it. */
  max: number;
  /**
   * Lower bound for the quantity (inclusive). Defaults to 1, which is the
   * floor for a plain count. Raise it when part of the quantity is already
   * committed and cannot be taken back — editing a booking's model
   * reservation cannot drop below the units already assigned to the booking.
   */
  min?: number;
  /**
   * A reference amount for a count that may go past it, such as an audit's
   * expected units. When set, the echo reads "16 pcs of 14 pcs (+2)" and the
   * placeholder and accessible label name the target, while `max` stays only
   * the validation ceiling. Callers that move units leave it unset.
   */
  target?: number;
  /**
   * Placeholder for an empty field when `target` does not name one, e.g.
   * "Units found" for a count whose ceiling is only a validation bound. With
   * it and no `target`, the echo and accessible label leave the ceiling out.
   */
  placeholder?: string;
  /**
   * Initial value when the sheet opens (clamped to [min, max]). Defaults to
   * `min`; `null` opens the field blank, so the operator must type a number.
   */
  defaultValue?: number | null;
  /** Display unit echoed under the input (e.g. "pcs"); null/undefined hides it. */
  unitOfMeasure?: string | null;
  /**
   * Optional second numeric field rendered under the primary one. The ONE_WAY
   * custody release uses it to ask how many of the released units were used
   * up. Its value is clamped to the primary quantity, so it can never
   * over-claim.
   */
  secondary?: {
    /** Field label, e.g. "Of those, how many were used up?". */
    label: string;
    /** Initial value when the sheet opens (clamped to [0, primary]). */
    defaultValue?: number;
  };
  /**
   * Optional "From location" picker rendered above the quantity: one row per
   * source the units can come from. Only a pool placed at two or more
   * locations gets one. The caller owns the selection so it can tie `max`
   * to the picked row.
   */
  source?: {
    /** Section label, e.g. "From location". */
    label: string;
    options: SourcePickerOption[];
    value: string;
    onChange: (value: string) => void;
  };
  /**
   * Optional explanation shown under the source picker, e.g. why the cap is
   * 0 ("Nothing left at Studio. Pick another location."). Purely
   * informational: the picker stays usable so the operator can switch rows.
   */
  notice?: string;
  /**
   * Optional neutral context lines under the subtitle, e.g. where a booked
   * pool's units come from ("From Demo Warehouse 8 · Unplaced 7"). Purely
   * informational.
   */
  info?: string[];
  /**
   * Optional second action under the confirm button, sent with the same
   * validated quantity. Locks and spins like confirm while `isSubmitting`;
   * the caller tells the two apart by which handler ran.
   */
  secondaryAction?: {
    /** Button label, e.g. "Let Shelf choose the sources". */
    label: string;
    /** Line under the button saying what it does. */
    hint?: string;
    onPress: (quantity: number) => void;
  };
  /** Confirm button label, e.g. "Assign" / "Release". */
  confirmLabel: string;
  /**
   * When true the confirm button uses the release-green styling — the
   * companion's established color for custody-release actions (see
   * quick-actions.tsx `primaryActionGreen`). Default is the primary black.
   */
  destructive?: boolean;
  /**
   * True while the confirmed action's request runs. Locks the inputs, shows a
   * spinner on the confirm button, and blocks dismissal until the request
   * settles.
   */
  isSubmitting?: boolean;
  /**
   * Focuses the units field once the sheet is shown (default true). Pass
   * false when a hardware scan opened the sheet: the scanner's next trigger
   * press would type the label into the units field and its Enter would
   * confirm it. The operator taps the field or uses the steppers.
   */
  focusOnOpen?: boolean;
  /**
   * How the number is entered. "field" (default) is a number text field;
   * "pad" is a display with on-screen number buttons, Clear and delete, and
   * never opens a keyboard. The pad does not combine with `secondary`.
   */
  entry?: "field" | "pad";
  /**
   * The scan screen's hardware scan queue. When set, the sheet catches
   * hardware scans while its fields are not being typed in and passes them
   * on, so a trigger press never types into the units field.
   */
  onHardwareScan?: (code: string) => void;
  /**
   * The scan screen's scope (workspace, and action on the Scan tab). When it
   * changes, a code still being typed into the sheet is dropped, so a code
   * typed before a switch never runs after it, even if the sheet then closes.
   */
  hardwareScanScope?: string;
  /**
   * Called with the validated quantity when the user confirms, plus the
   * secondary value when a `secondary` field is configured. The caller
   * performs the request with the sheet still open and closes it only once
   * the server accepts the change.
   */
  onSubmit: (quantity: number, secondaryValue?: number) => void;
  /**
   * Called when the user dismisses the sheet without confirming. Never called
   * while `isSubmitting`.
   */
  onClose: () => void;
};

/**
 * Quantity prompt sheet for quantity-custody actions.
 *
 * Renders a number-pad TextInput flanked by -/+ stepper buttons, an echo of
 * the parsed value with its unit of measure, and a confirm button that stays
 * disabled while the value is empty, below 1, or above `max`.
 *
 * @param props - See {@link Props}.
 * @returns The modal sheet element.
 */
export function QuantityInputSheet({
  visible,
  title,
  subtitle,
  max,
  min = 1,
  target,
  placeholder,
  defaultValue,
  unitOfMeasure,
  secondary,
  source,
  notice,
  info,
  secondaryAction,
  confirmLabel,
  destructive,
  isSubmitting = false,
  focusOnOpen = true,
  entry = "field",
  onHardwareScan,
  hardwareScanScope,
  onSubmit,
  onClose,
}: Props) {
  const { colors } = useTheme();
  const styles = useStyles();
  const sheetColumn = useSheetColumnStyle();

  const [value, setValue] = useState("1");
  const [secondaryValue, setSecondaryValue] = useState("0");
  const inputRef = useRef<TextInputInstance>(null);
  /** Bumped when the sheet has presented, so its catcher takes focus. */
  const [shownCount, setShownCount] = useState(0);
  /** Pad only: true until the first key press, which replaces the seed. */
  const [padReplaces, setPadReplaces] = useState(true);
  const isPad = entry === "pad";

  const hasSecondaryField = secondary != null;

  // The inputs are seeded on the closed-to-open transition only. Each open
  // targets a fresh action (a different member or holder), so stale values
  // must not leak across opens. While the sheet is open, `max` follows the
  // picked source and background refetches, and neither may wipe what the
  // operator typed. Both transitions are detected during render (React's
  // "adjust state when a prop changes" pattern), so no effect writes state.
  const [seededOpen, setSeededOpen] = useState(false);
  const [seenMax, setSeenMax] = useState(max);
  if (visible !== seededOpen) {
    setSeededOpen(visible);
    setSeenMax(max);
    if (visible) {
      setPadReplaces(true);
      const seed = Math.min(
        Math.max(defaultValue ?? min, min),
        Math.max(max, min)
      );
      setValue(defaultValue === null ? "" : String(seed));
      if (hasSecondaryField) {
        // The secondary seed is clamped to the primary seed: the two fields
        // move together and the secondary never exceeds the units released.
        setSecondaryValue(
          String(Math.min(Math.max(secondary?.defaultValue ?? 0, 0), seed))
        );
      }
    }
  } else if (visible && max !== seenMax) {
    // `max` moved while open: keep the typed value, pulled down to the new
    // cap when it is now above it. A raised cap leaves the value alone.
    setSeenMax(max);
    const cap = Math.max(max, min);
    const typed = value ? parseInt(value, 10) : NaN;
    if (Number.isFinite(typed) && typed > cap) {
      setValue(String(cap));
      clampSecondaryTo(cap);
    }
  }

  const parsed = value ? parseInt(value, 10) : NaN;
  const hasValue = Number.isFinite(parsed);
  const overMax = hasValue && parsed > max;
  const underMin = hasValue && parsed < min;
  const isValid = hasValue && parsed >= min && parsed <= max;

  const parsedSecondary = secondaryValue ? parseInt(secondaryValue, 10) : NaN;
  const hasSecondary = Number.isFinite(parsedSecondary);
  // With no secondary field the sheet behaves exactly as it always has.
  const isSecondaryValid =
    !secondary ||
    (hasSecondary &&
      parsedSecondary >= 0 &&
      hasValue &&
      parsedSecondary <= parsed);
  const canConfirm = isValid && isSecondaryValid && !isSubmitting;
  const canDecrease = !isSubmitting && hasValue && parsed > min;
  const canIncrease = !isSubmitting && !(hasValue && parsed >= max);

  /**
   * Pull the secondary value down when the primary quantity drops below it.
   *
   * Both fields seed to the same number for a consumable release, so without
   * this a single tap of the minus button leaves the secondary above the
   * primary and disables Confirm until the operator edits the second field by
   * hand. Clamps DOWNWARD only, so someone who deliberately typed a smaller
   * used-up count keeps it when they raise the primary again. The webapp's
   * counterpart already does this in its reducer.
   */
  function clampSecondaryTo(nextPrimary: number) {
    if (!hasSecondaryField) return;
    setSecondaryValue((prev) => {
      const prevParsed = prev ? parseInt(prev, 10) : NaN;
      if (!Number.isFinite(prevParsed) || prevParsed <= nextPrimary)
        return prev;
      return String(nextPrimary);
    });
  }

  /** Step the current value by `delta`, clamped to [min, max]. */
  const step = (delta: number) => {
    const current = hasValue ? parsed : 0;
    const next = Math.min(Math.max(current + delta, min), Math.max(max, min));
    setValue(String(next));
    setPadReplaces(false);
    clampSecondaryTo(next);
  };

  /** Pad only: one number button, Clear or delete. */
  const pressPadKey = (key: CountPadKey) => {
    setValue((prev) => applyCountPadKey(prev, key, padReplaces));
    setPadReplaces(false);
  };

  const maxLabel = formatQuantity(max, unitOfMeasure) ?? String(max);
  const minLabel = formatQuantity(min, unitOfMeasure) ?? String(min);
  const echo = hasValue ? formatQuantity(parsed, unitOfMeasure) : null;
  const targetLabel =
    target === undefined
      ? null
      : formatQuantity(target, unitOfMeasure) ?? String(target);
  const surplus =
    target !== undefined && hasValue && parsed > target ? parsed - target : 0;

  /**
   * Every dismissal path goes through here. A request in flight decides
   * whether the sheet closes, and a refusal must find the entered numbers
   * still on screen, so dismissal waits for it to settle.
   */
  const requestClose = () => {
    if (isSubmitting) return;
    onClose();
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={requestClose}
      // why: imperative focus once the sheet has actually presented: an
      // autoFocus prop fires before the modal animation and misses the
      // keyboard (and jsx-a11y/no-autofocus flags it). With focusOnOpen off,
      // the hardware scan catcher takes focus instead.
      onShow={() => {
        if (focusOnOpen && !isPad) inputRef.current?.focus();
        else setShownCount((count) => count + 1);
      }}
    >
      {onHardwareScan ? (
        <HardwareScanCatcher
          testID="quantity-sheet-scan-catcher"
          active={visible && !isSubmitting}
          onCode={onHardwareScan}
          reclaimKey={shownCount}
          resetKey={hardwareScanScope}
        />
      ) : null}
      <SafeAreaView
        style={[styles.container, sheetColumn]}
        accessibilityViewIsModal={true}
      >
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.headerTitle}>{title}</Text>
          <TouchableOpacity
            onPress={requestClose}
            disabled={isSubmitting}
            style={[styles.closeButton, isSubmitting && styles.dismissDisabled]}
            accessibilityLabel={`Close ${title.toLowerCase()}`}
            accessibilityRole="button"
            accessibilityState={{ disabled: isSubmitting }}
          >
            <Ionicons name="close" size={24} color={colors.foreground} />
          </TouchableOpacity>
        </View>

        <ScrollView
          contentContainerStyle={styles.body}
          keyboardShouldPersistTaps="handled"
        >
          {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}

          {info?.map((line) => (
            <Text key={line} style={styles.info}>
              {line}
            </Text>
          ))}

          {/* "From location": one tappable row per source. The picked row
              drives `max`, so the quantity echo and the cap follow it. */}
          {source ? (
            <View style={styles.sourceSection}>
              <Text style={styles.sourceLabel}>{source.label}</Text>
              {source.options.map((option) => {
                const selected = option.value === source.value;
                return (
                  <TouchableOpacity
                    key={option.value}
                    style={[
                      styles.sourceRow,
                      selected && styles.sourceRowSelected,
                    ]}
                    onPress={() => source.onChange(option.value)}
                    disabled={isSubmitting}
                    activeOpacity={0.7}
                    accessibilityRole="radio"
                    accessibilityState={{ selected, disabled: isSubmitting }}
                    accessibilityLabel={
                      option.hint
                        ? `${option.label}, ${option.hint}`
                        : option.label
                    }
                  >
                    <Ionicons
                      name={selected ? "radio-button-on" : "radio-button-off"}
                      size={20}
                      color={selected ? colors.primary : colors.muted}
                    />
                    <View style={styles.sourceText}>
                      <Text style={styles.sourceRowLabel}>{option.label}</Text>
                      {option.hint ? (
                        <Text style={styles.sourceRowHint}>{option.hint}</Text>
                      ) : null}
                    </View>
                  </TouchableOpacity>
                );
              })}
            </View>
          ) : null}

          {notice ? (
            <Text style={styles.notice} accessibilityLiveRegion="polite">
              {notice}
            </Text>
          ) : null}

          {/* Quantity row: [-] [input] [+] */}
          <View style={styles.quantityRow}>
            <TouchableOpacity
              style={[
                styles.stepButton,
                !canDecrease && styles.stepButtonDisabled,
              ]}
              onPress={() => step(-1)}
              disabled={!canDecrease}
              activeOpacity={0.7}
              accessibilityLabel="Decrease quantity"
              accessibilityRole="button"
              accessibilityState={{ disabled: !canDecrease }}
            >
              <Ionicons name="remove" size={22} color={colors.foreground} />
            </TouchableOpacity>
            {isPad ? (
              <View
                style={styles.padValue}
                accessible={true}
                accessibilityRole="text"
                accessibilityLiveRegion="polite"
                accessibilityLabel={
                  hasValue
                    ? `Quantity ${echo ?? parsed}${
                        targetLabel ? `, ${targetLabel} expected` : ""
                      }`
                    : "Quantity empty"
                }
              >
                <Text style={styles.padValueText}>{value || " "}</Text>
              </View>
            ) : (
              <TextInput
                ref={inputRef}
                style={styles.input}
                value={value}
                onChangeText={(text) => {
                  // Digits only — quantities are positive integers
                  // (valuation-field.tsx pattern, minus the decimal point).
                  const cleaned = text.replace(/[^0-9]/g, "");
                  setValue(cleaned);
                  // Guard on finite: clearing the field must not write "NaN"
                  // into the secondary input. An empty primary already blocks
                  // Confirm via `isValid`.
                  const next = cleaned ? parseInt(cleaned, 10) : NaN;
                  if (Number.isFinite(next)) clampSecondaryTo(next);
                }}
                placeholder={
                  target !== undefined
                    ? `Expected: ${target}`
                    : placeholder !== undefined
                    ? placeholder
                    : min > 1
                    ? `${min} to ${max}`
                    : `Max: ${max}`
                }
                placeholderTextColor={colors.placeholderText}
                editable={!isSubmitting}
                keyboardType="number-pad"
                returnKeyType="done"
                accessibilityLabel={
                  targetLabel
                    ? `Quantity counted, ${targetLabel} expected`
                    : placeholder !== undefined
                    ? "Quantity counted"
                    : min > 1
                    ? `Quantity, between ${minLabel} and ${maxLabel}`
                    : `Quantity, maximum ${maxLabel}`
                }
              />
            )}
            <TouchableOpacity
              style={[
                styles.stepButton,
                !canIncrease && styles.stepButtonDisabled,
              ]}
              onPress={() => step(1)}
              disabled={!canIncrease}
              activeOpacity={0.7}
              accessibilityLabel="Increase quantity"
              accessibilityRole="button"
              accessibilityState={{ disabled: !canIncrease }}
            >
              <Ionicons name="add" size={22} color={colors.foreground} />
            </TouchableOpacity>
          </View>

          {/* Echo / bounds hint under the input. A notice already explains
              an empty source, so the over-cap line would repeat it. */}
          {overMax && notice ? null : overMax ? (
            <Text style={styles.errorHint}>Only {maxLabel} available.</Text>
          ) : underMin ? (
            <Text style={styles.errorHint}>At least {minLabel}.</Text>
          ) : (
            <Text style={styles.echoHint}>
              {targetLabel
                ? echo
                  ? `${echo} of ${targetLabel}${
                      surplus > 0 ? ` (+${surplus})` : ""
                    }`
                  : `${targetLabel} expected`
                : placeholder !== undefined
                ? echo ?? ""
                : echo
                ? `${echo} of ${maxLabel}`
                : `Up to ${maxLabel}`}
            </Text>
          )}

          {isPad ? (
            <View style={styles.padGrid}>
              {PAD_ROWS.map((row) => (
                <View key={row.join("")} style={styles.padRow}>
                  {row.map((key) => (
                    <TouchableOpacity
                      key={key}
                      testID={`count-pad-${key}`}
                      style={[
                        styles.padKey,
                        isSubmitting && styles.stepButtonDisabled,
                      ]}
                      onPress={() => pressPadKey(key)}
                      disabled={isSubmitting}
                      activeOpacity={0.6}
                      accessibilityRole="button"
                      accessibilityLabel={PAD_KEY_LABELS[key] ?? key}
                    >
                      {key === "back" ? (
                        <Ionicons
                          name="backspace-outline"
                          size={22}
                          color={colors.foreground}
                        />
                      ) : (
                        <Text
                          style={
                            key === "clear"
                              ? styles.padKeyWord
                              : styles.padKeyDigit
                          }
                        >
                          {key === "clear" ? "Clear" : key}
                        </Text>
                      )}
                    </TouchableOpacity>
                  ))}
                </View>
              ))}
            </View>
          ) : null}

          {/* Optional second field, e.g. how many released units were used up */}
          {secondary ? (
            <View style={styles.secondaryBlock}>
              <Text style={styles.secondaryLabel}>{secondary.label}</Text>
              <TextInput
                style={styles.input}
                value={secondaryValue}
                onChangeText={(text) => {
                  setSecondaryValue(text.replace(/[^0-9]/g, ""));
                }}
                placeholder="0"
                placeholderTextColor={colors.placeholderText}
                editable={!isSubmitting}
                keyboardType="number-pad"
                returnKeyType="done"
                accessibilityLabel={secondary.label}
              />
              {!isSecondaryValid ? (
                <Text style={styles.errorHint}>
                  Cannot exceed the {hasValue ? parsed : 0} being released.
                </Text>
              ) : null}
            </View>
          ) : null}

          {/* Confirm */}
          <TouchableOpacity
            style={[
              destructive ? styles.confirmRelease : styles.confirmPrimary,
              !canConfirm && styles.confirmDisabled,
            ]}
            onPress={() => {
              if (canConfirm) {
                onSubmit(parsed, secondary ? parsedSecondary : undefined);
              }
            }}
            disabled={!canConfirm}
            activeOpacity={0.7}
            accessibilityLabel={`${confirmLabel} ${echo ?? "quantity"}`}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canConfirm, busy: isSubmitting }}
          >
            {isSubmitting ? (
              <ActivityIndicator
                size="small"
                color={colors.primaryForeground}
              />
            ) : (
              <Text style={styles.confirmText}>{confirmLabel}</Text>
            )}
          </TouchableOpacity>

          {secondaryAction ? (
            <View style={styles.secondaryActionBlock}>
              <TouchableOpacity
                style={[
                  styles.secondaryAction,
                  !canConfirm && styles.confirmDisabled,
                ]}
                onPress={() => {
                  if (canConfirm) secondaryAction.onPress(parsed);
                }}
                disabled={!canConfirm}
                activeOpacity={0.7}
                accessibilityLabel={secondaryAction.label}
                accessibilityHint={secondaryAction.hint}
                accessibilityRole="button"
                accessibilityState={{
                  disabled: !canConfirm,
                  busy: isSubmitting,
                }}
              >
                <Text style={styles.secondaryActionText}>
                  {secondaryAction.label}
                </Text>
              </TouchableOpacity>
              {secondaryAction.hint ? (
                <Text style={styles.echoHint}>{secondaryAction.hint}</Text>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

/** The count pad's keys, row by row. */
const PAD_ROWS: CountPadKey[][] = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
  ["clear", "0", "back"],
];

/** Spoken names for the pad keys that are not digits. */
const PAD_KEY_LABELS: Partial<Record<CountPadKey, string>> = {
  clear: "Clear",
  back: "Delete last digit",
};

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerTitle: {
    fontSize: fontSize.xl,
    fontWeight: "600",
    color: colors.foreground,
  },
  closeButton: {
    padding: spacing.xs,
  },
  dismissDisabled: {
    opacity: 0.5,
  },
  body: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    gap: spacing.md,
  },
  subtitle: {
    fontSize: fontSize.lg,
    color: colors.foregroundSecondary,
    lineHeight: 22,
  },
  info: {
    fontSize: fontSize.sm,
    color: colors.foregroundSecondary,
  },
  sourceSection: {
    gap: spacing.xs,
  },
  sourceLabel: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.foregroundSecondary,
    marginBottom: spacing.xs,
  },
  sourceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: borderRadius.md,
    backgroundColor: colors.white,
  },
  sourceRowSelected: {
    borderColor: colors.primary,
  },
  sourceText: {
    flex: 1,
    gap: 2,
  },
  sourceRowLabel: {
    fontSize: fontSize.md,
    fontWeight: "500",
    color: colors.foreground,
  },
  sourceRowHint: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  notice: {
    fontSize: fontSize.sm,
    color: colors.warningText,
    backgroundColor: colors.warningBg,
    borderRadius: borderRadius.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    overflow: "hidden",
  },
  quantityRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  stepButton: {
    width: 44,
    height: 44,
    borderRadius: borderRadius.sm,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    justifyContent: "center",
    alignItems: "center",
    ...shadows.sm,
  },
  stepButtonDisabled: {
    opacity: 0.4,
  },
  input: {
    flex: 1,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: fontSize.lg,
    color: colors.foreground,
    textAlign: "center",
    ...shadows.sm,
  },
  padValue: {
    flex: 1,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingVertical: 8,
    alignItems: "center",
    ...shadows.sm,
  },
  padValueText: {
    fontSize: fontSize.xxl,
    fontWeight: "700",
    color: colors.foreground,
  },
  padGrid: {
    gap: spacing.sm,
  },
  padRow: {
    flexDirection: "row",
    gap: spacing.sm,
  },
  padKey: {
    flex: 1,
    height: 52,
    borderRadius: borderRadius.md,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    justifyContent: "center",
    alignItems: "center",
    ...shadows.sm,
  },
  padKeyDigit: {
    fontSize: fontSize.xl,
    fontWeight: "600",
    color: colors.foreground,
  },
  padKeyWord: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: colors.foreground,
  },
  echoHint: {
    fontSize: fontSize.sm,
    color: colors.muted,
    textAlign: "center",
  },
  secondaryBlock: {
    marginTop: spacing.md,
    gap: spacing.xs,
  },
  secondaryLabel: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  errorHint: {
    fontSize: fontSize.sm,
    color: colors.error,
    textAlign: "center",
  },
  confirmPrimary: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    borderRadius: borderRadius.lg,
    paddingVertical: 14,
    marginTop: spacing.sm,
    gap: spacing.sm,
    ...shadows.sm,
  },
  confirmRelease: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.available,
    borderRadius: borderRadius.lg,
    paddingVertical: 14,
    marginTop: spacing.sm,
    gap: spacing.sm,
    ...shadows.sm,
  },
  confirmDisabled: {
    opacity: 0.5,
  },
  secondaryActionBlock: {
    gap: spacing.xs,
  },
  secondaryAction: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: borderRadius.lg,
    backgroundColor: colors.white,
    paddingVertical: 12,
  },
  secondaryActionText: {
    color: colors.foreground,
    fontSize: fontSize.md,
    fontWeight: "600",
  },
  confirmText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
}));
