/**
 * Relink Scan Outcome
 *
 * Decides what the "Change QR Code" dialog does with a code the scanner
 * detected. Only a Shelf QR code can become an item's QR code. A code from
 * another system (an external QR code or a barcode) is stored as an additional
 * code instead, through a different control, so a refusal for one names that
 * control: an operator who scans one here is in the wrong dialog, not holding
 * the wrong label.
 *
 * @see {@link file://./relink-qr-code-dialog.tsx}
 * @see {@link file://./../code-preview/add-barcode-dialog.tsx} where other codes are added
 */
import { BarcodeType } from "@prisma/client";
import type { OnCodeDetectionSuccessProps } from "~/components/scanner/code-scanner";

/** What the relink dialog does with one detection. */
export type RelinkScanOutcome = {
  /**
   * The Shelf QR id to show as the new code. Absent when the detection is not
   * a Shelf QR code, so the scanner keeps running.
   */
  newQrId?: string;
  /** Why the code cannot be linked. Empty when it can. */
  errorMessage: string;
};

/** Arguments for {@link resolveRelinkScanOutcome}. */
type ResolveRelinkScanOutcomeArgs = {
  /** The detection the scanner reported. */
  detection: OnCodeDetectionSuccessProps;
  /** The QR id the item is linked to now, if any. */
  currentQrId?: string;
  /** What is being relinked ("asset", "kit"). Named in the messages. */
  itemLabel: string;
};

/**
 * Classifies a detection for the relink dialog.
 *
 * @param args - The detection, the item's current QR id and the item's label
 * @returns The QR id to offer for linking and the message to show with it
 */
export function resolveRelinkScanOutcome({
  detection,
  currentQrId,
  itemLabel,
}: ResolveRelinkScanOutcomeArgs): RelinkScanOutcome {
  const { value, type, error, barcodeType } = detection;

  // A barcode reported with an error is in a format Shelf cannot store at
  // all, so it must not be sent to the "+" button, which refuses it too.
  if (type === "barcode" && error) {
    return {
      errorMessage: `${error} Only a Shelf QR code can become the ${itemLabel}'s QR code.`,
    };
  }

  if (type === "barcode") {
    const scanned =
      barcodeType === BarcodeType.ExternalQR
        ? "This QR code was not created by Shelf"
        : `This is a ${
            barcodeType ? `${barcodeType} ` : ""
          }barcode, not a Shelf QR code`;

    return {
      errorMessage: `${scanned}, so it cannot replace the ${itemLabel}'s QR code. To add it to the ${itemLabel} as an extra code, close this dialog and use the "+" button next to the code on the ${itemLabel} page.`,
    };
  }

  if (currentQrId === value) {
    return {
      newQrId: value,
      errorMessage: `The new code you scanned is the same as the current code of the ${itemLabel}. Please scan a different code.`,
    };
  }

  return { newQrId: value, errorMessage: error ?? "" };
}
