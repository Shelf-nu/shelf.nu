/**
 * Scan Barcode Outcome
 *
 * Decides what the "Scan code" tab of the add-barcode dialog does with a code
 * the scanner detected. The dialog stores barcodes only, so every other
 * detection is refused, and every refusal carries a message: the scanner draws
 * its green outline for any code it can read, so a detection that is dropped
 * without one looks like a scanner that sees the code and will not scan it.
 *
 * @see {@link file://./scan-barcode-tab.tsx}
 * @see {@link file://./../scanner/utils.tsx} for how a detection is classified
 */
import type { BarcodeType } from "@prisma/client";
import type { OnCodeDetectionSuccessProps } from "~/components/scanner/code-scanner";
import { isQrId } from "~/utils/id";

/** What the scan tab does with one detection. */
export type ScanBarcodeOutcome =
  | {
      /** A barcode the dialog can store: show the form to save it. */
      kind: "barcode";
      value: string;
      barcodeType: BarcodeType;
    }
  | {
      /** A code the dialog cannot store: pause and say why. */
      kind: "refused";
      /** Heading of the message. The scanner's default is used when absent. */
      title?: string;
      message: string;
    };

/**
 * Classifies a detection for the add-barcode dialog.
 *
 * An error reported by the scanner wins over everything else, so a malformed
 * Shelf QR reads as malformed rather than as a code to relink.
 *
 * @param detection - The detection the scanner reported
 * @param itemType - What the barcode is being added to, named in the message
 * @returns The barcode to save, or the reason the code is refused
 */
export function resolveScanBarcodeOutcome(
  detection: OnCodeDetectionSuccessProps,
  itemType: "asset" | "kit"
): ScanBarcodeOutcome {
  const { value, type, error, barcodeType } = detection;

  if (error) {
    return {
      kind: "refused",
      // A barcode error is an unsupported format, which is what the scanner's
      // default heading says. Any other error needs its own heading.
      title: type === "barcode" ? undefined : "Code not recognized",
      message: error,
    };
  }

  if (type === "barcode" && barcodeType) {
    return { kind: "barcode", value, barcodeType };
  }

  // A Shelf QR is never stored as a barcode. On a kit the operator may mean
  // either of two things by scanning one, so the message names both: adding
  // an asset by its code, or making the code the kit's own. It does not claim
  // the code is on an asset: it may be unclaimed, or belong to a kit.
  if (type === "qr" && isQrId(value)) {
    return {
      kind: "refused",
      title: "Shelf QR code detected",
      message:
        itemType === "kit"
          ? 'Shelf QR codes cannot be added as barcodes. To add an asset by its code, use "Scan" on the Assets tab. To make this the kit\'s QR code, use "Relink QR Code" in the Actions menu.'
          : 'Shelf QR codes cannot be added as barcodes. To link this code to the asset, use "Relink QR Code" in the Actions menu.',
    };
  }

  return {
    kind: "refused",
    title: "Code not recognized",
    message: "This code cannot be added as a barcode. Scan a different code.",
  };
}
