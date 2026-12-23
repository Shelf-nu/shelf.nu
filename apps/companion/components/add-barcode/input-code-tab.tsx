/**
 * The "Input code" tab of the add-code screen: a type picker, the value
 * field, the check's message, and Cancel / Add.
 *
 * The value is checked as the person types with the shared rules from
 * `lib/add-barcode.ts`; the screen sends the request.
 *
 * @see {@link file://./../../app/(tabs)/assets/add-barcode.tsx} the screen
 * @see {@link file://./../../lib/add-barcode.ts} `checkTypedCode`
 */
import { BARCODE_TYPES } from "@shelf/barcodes";
import { useMemo } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
} from "react-native";
import { checkTypedCode } from "@/lib/add-barcode";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { useKeyboardVisible } from "@/hooks/use-keyboard-visible";
import { AddButton, TYPE_LABELS, type AddBarcodeTabProps } from "./shared";

/** Props of {@link InputCodeTab}. */
type InputCodeTabProps = AddBarcodeTabProps & {
  /** Leaves the screen without adding anything. */
  onCancel: () => void;
};

/**
 * The "Input code" tab.
 *
 * @param props - See {@link InputCodeTabProps}
 * @returns The type picker, the value field and the bottom bar
 */
export function InputCodeTab({
  state,
  dispatch,
  onSubmit,
  submitError,
  onCancel,
}: InputCodeTabProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  // The bar's deep bottom padding clears the home indicator. With the
  // keyboard up the bar sits on the keyboard, and that padding would only
  // push the buttons up over the value field.
  const keyboardVisible = useKeyboardVisible();

  // Checked as the person types, with the same rules the server applies.
  const check = useMemo(
    () => checkTypedCode(state.barcodeType, state.value),
    [state.barcodeType, state.value]
  );
  const isEmpty = state.value.trim().length === 0;
  // An empty field says nothing yet: the error appears once there is a value.
  const errorText = !isEmpty && !check.ok ? check.message : null;
  const warningText = check.ok ? check.warning : null;
  const canAdd = check.ok && !isEmpty && !state.submitting;

  const handleAdd = () => {
    if (!check.ok || isEmpty) return;
    onSubmit(check.barcodeType, check.value);
  };

  return (
    <>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.field}>
          <Text style={styles.label} nativeID="add-barcode-type-label">
            Type
          </Text>
          <View
            style={styles.typeRow}
            accessibilityRole="radiogroup"
            accessibilityLabelledBy="add-barcode-type-label"
          >
            {BARCODE_TYPES.map((type) => {
              const active = type === state.barcodeType;
              return (
                <TouchableOpacity
                  key={type}
                  style={[styles.typeChip, active && styles.typeChipActive]}
                  onPress={() =>
                    dispatch({ type: "set_type", barcodeType: type })
                  }
                  disabled={state.submitting}
                  accessibilityRole="radio"
                  accessibilityLabel={TYPE_LABELS[type]}
                  accessibilityState={{
                    checked: active,
                    disabled: state.submitting,
                  }}
                >
                  <Text
                    style={[
                      styles.typeChipText,
                      active && styles.typeChipTextActive,
                    ]}
                  >
                    {TYPE_LABELS[type]}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        <View style={styles.field}>
          <Text style={styles.label} nativeID="add-barcode-value-label">
            Value
          </Text>
          <TextInput
            style={[styles.input, errorText ? styles.inputError : null]}
            value={state.value}
            onChangeText={(value) => dispatch({ type: "set_value", value })}
            placeholder="Type the code's value"
            placeholderTextColor={colors.placeholderText}
            autoCapitalize={
              state.barcodeType === "ExternalQR" ? "none" : "characters"
            }
            autoCorrect={false}
            editable={!state.submitting}
            returnKeyType="done"
            onSubmitEditing={canAdd ? handleAdd : undefined}
            accessibilityLabel="Value"
            accessibilityLabelledBy="add-barcode-value-label"
            // The check's text is read with the field, so a screen-reader
            // user hears why Add is disabled.
            accessibilityHint={errorText ?? warningText ?? undefined}
          />
          {errorText ? (
            <Text
              style={styles.errorHint}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              {errorText}
            </Text>
          ) : warningText ? (
            <Text style={styles.warningHint} accessibilityLiveRegion="polite">
              {warningText}
            </Text>
          ) : null}
        </View>

        {submitError}
      </ScrollView>

      <View
        style={[
          styles.bottomBar,
          keyboardVisible && styles.bottomBarOnKeyboard,
        ]}
      >
        <TouchableOpacity
          style={[
            styles.cancelButton,
            state.submitting && styles.buttonDisabled,
          ]}
          onPress={onCancel}
          disabled={state.submitting}
          accessibilityRole="button"
          accessibilityLabel="Cancel"
          accessibilityState={{ disabled: state.submitting }}
        >
          <Text style={styles.cancelButtonText}>Cancel</Text>
        </TouchableOpacity>
        <AddButton
          disabled={!canAdd}
          submitting={state.submitting}
          onPress={handleAdd}
        />
      </View>
    </>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  flex: {
    flex: 1,
  },
  scrollContent: {
    padding: spacing.lg,
    paddingTop: spacing.sm,
  },
  field: {
    marginBottom: spacing.lg,
  },
  label: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
    marginBottom: spacing.xs,
  },
  typeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  typeChip: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: spacing.md,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.white,
  },
  typeChipActive: {
    borderColor: colors.primary,
    backgroundColor: colors.primaryBg,
  },
  typeChipText: {
    fontSize: fontSize.sm,
    fontWeight: "500",
    color: colors.muted,
  },
  typeChipTextActive: {
    color: colors.primary,
    fontWeight: "600",
  },
  input: {
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.sm,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: fontSize.lg,
    color: colors.foreground,
    ...shadows.sm,
  },
  inputError: {
    borderColor: colors.errorText,
  },
  errorHint: {
    fontSize: fontSize.sm,
    color: colors.errorText,
    marginTop: spacing.xs,
  },
  warningHint: {
    fontSize: fontSize.sm,
    color: colors.warningText,
    marginTop: spacing.xs,
  },
  bottomBar: {
    flexDirection: "row",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    paddingBottom: spacing.xxxl,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    gap: spacing.md,
  },
  bottomBarOnKeyboard: {
    paddingBottom: spacing.md,
    ...shadows.lg,
  },
  cancelButton: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
    borderRadius: borderRadius.md,
    borderWidth: 1,
    borderColor: colors.gray300,
    backgroundColor: colors.white,
  },
  cancelButtonText: {
    color: colors.foreground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
  buttonDisabled: {
    opacity: 0.5,
  },
}));
