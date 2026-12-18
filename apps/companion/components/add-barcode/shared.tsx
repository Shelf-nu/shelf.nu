/**
 * Pieces both tabs of the add-code screen use: the type labels, the props
 * every tab takes, and the primary "Add" button.
 *
 * @see {@link file://./input-code-tab.tsx} the "Input code" tab
 * @see {@link file://./scan-code-tab.tsx} the "Scan code" tab
 * @see {@link file://./../../app/(tabs)/assets/add-barcode.tsx} the screen
 */
import type { ReactNode } from "react";
import { Text, TouchableOpacity, ActivityIndicator } from "react-native";
import type { BarcodeSymbology } from "@/lib/api";
import type { AddBarcodeAction, AddBarcodeState } from "@/lib/add-barcode";
import { fontSize, borderRadius } from "@/lib/constants";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";

/**
 * Readable name of each stored type, for the picker and the result card.
 *
 * MIRROR of the `label` of each entry in `BARCODE_TYPE_OPTIONS`
 * (`apps/webapp/app/modules/barcode/constants.ts`), the web's type picker:
 * change both together. Extraction target: `@shelf/barcodes`.
 */
export const TYPE_LABELS: Record<BarcodeSymbology, string> = {
  Code128: "Code 128",
  Code39: "Code 39",
  DataMatrix: "DataMatrix",
  ExternalQR: "External QR",
  EAN13: "EAN-13",
};

/** Props shared by both tabs. */
export type AddBarcodeTabProps = {
  /** The screen state. */
  state: AddBarcodeState;
  /** The screen reducer's dispatch. */
  dispatch: (action: AddBarcodeAction) => void;
  /** Sends the add with the given type and normalized value. */
  onSubmit: (barcodeType: BarcodeSymbology, value: string) => void;
  /** The screen's failed-request element, shown below the tab's content. */
  submitError: ReactNode;
};

/** Props of {@link AddButton}. */
type AddButtonProps = {
  /** True when the add cannot be sent. */
  disabled: boolean;
  /** True while the request runs: shows a spinner. */
  submitting: boolean;
  /** Sends the add. */
  onPress: () => void;
};

/**
 * The primary "Add" button both tabs end with.
 *
 * @param props - See {@link AddButtonProps}
 * @returns The button, with a spinner while the request runs
 */
export function AddButton({ disabled, submitting, onPress }: AddButtonProps) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <TouchableOpacity
      style={[styles.submitButton, disabled && styles.buttonDisabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={submitting ? "Adding code" : "Add"}
      accessibilityState={{ disabled, busy: submitting }}
    >
      {submitting ? (
        <ActivityIndicator color={colors.primaryForeground} size="small" />
      ) : (
        <Text style={styles.submitButtonText}>Add</Text>
      )}
    </TouchableOpacity>
  );
}

const useStyles = createStyles((colors) => ({
  submitButton: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
    backgroundColor: colors.primary,
    borderRadius: borderRadius.md,
  },
  submitButtonText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
  buttonDisabled: {
    opacity: 0.5,
  },
}));
