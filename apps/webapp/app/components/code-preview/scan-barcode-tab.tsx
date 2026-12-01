/**
 * Scan Barcode Tab
 *
 * Camera tab of the add-barcode dialog on the asset and kit pages.
 *
 * @see {@link file://./add-barcode-dialog.tsx}
 * @see {@link file://./scan-barcode-outcome.ts} for what each detection does
 */
import { useState, useMemo } from "react";
import type { BarcodeType } from "@prisma/client";
import { BarcodeDisplay } from "~/components/barcode/barcode-display";
import { CodeScanner } from "~/components/scanner/code-scanner";
import type { OnCodeDetectionSuccessProps } from "~/components/scanner/code-scanner";
import { useScannerCameraId } from "~/hooks/use-scanner-camera-id";
import { BARCODE_TYPE_OPTIONS } from "~/modules/barcode/constants";
import { AddBarcodeForm } from "./add-barcode-form";
import { resolveScanBarcodeOutcome } from "./scan-barcode-outcome";

/** Props for {@link ScanBarcodeTab}. */
interface ScanBarcodeTabProps {
  onCancel: () => void;
  onSuccess: () => void;
  /** Route the detected barcode is posted to. */
  action: string;
  /** What the barcode is being added to. Named in the refusal messages. */
  itemType: "asset" | "kit";
  onRefetchData?: () => void;
}

/** A refused detection, shown over the paused scanner. */
type ScanRefusal = { title?: string; message: string };

/**
 * The "Scan code" tab of the add-barcode dialog: reads a barcode with the
 * camera and shows the form to save it.
 *
 * Every detection pauses the scanner, either on that form or on the reason the
 * code is refused, so the operator always gets an answer to a scan.
 */
export function ScanBarcodeTab({
  onCancel,
  onSuccess,
  action,
  itemType,
  onRefetchData,
}: ScanBarcodeTabProps) {
  const [paused, setPaused] = useState(false);
  const [scannedValue, setScannedValue] = useState<string | null>(null);
  const [detectedType, setDetectedType] = useState<BarcodeType | null>(null);
  const [refusal, setRefusal] = useState<ScanRefusal | null>(null);

  const savedCameraId = useScannerCameraId();

  const handleScanSuccess = (detection: OnCodeDetectionSuccessProps) => {
    const outcome = resolveScanBarcodeOutcome(detection, itemType);

    if (outcome.kind === "barcode") {
      setRefusal(null);
      setScannedValue(outcome.value);
      setDetectedType(outcome.barcodeType);
    } else {
      setRefusal({ title: outcome.title, message: outcome.message });
    }
    setPaused(true);
  };

  /**
   * Resuming starts a clean scan: the refusal must not outlive the code it
   * was about, or it would cover the form of the next barcode.
   */
  const handleSetPaused = (nextPaused: boolean) => {
    if (!nextPaused) {
      setRefusal(null);
    }
    setPaused(nextPaused);
  };

  const helpText = useMemo(() => {
    if (detectedType) {
      const option = BARCODE_TYPE_OPTIONS.find(
        (opt) => opt.value === detectedType
      );
      return option ? option.description : undefined;
    }
    return undefined;
  }, [detectedType]);

  // Form component to show when barcode is detected
  const barcodeForm =
    scannedValue && detectedType ? (
      <div className="w-full max-w-none space-y-3 text-left">
        {/* Detected Barcode Preview */}
        <div className="rounded-lg border bg-gray-50 p-3">
          <h4 className="mb-2 text-sm font-medium text-gray-900">
            Detected Barcode
          </h4>
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center rounded bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-800">
                {detectedType}
              </span>
              <span className="truncate font-mono text-sm text-gray-700">
                {scannedValue}
              </span>
            </div>
            {helpText && <p className="text-xs text-gray-600">{helpText}</p>}
          </div>
          <div className="mt-2 flex justify-center">
            <BarcodeDisplay
              type={detectedType}
              value={scannedValue}
              maxWidth="150px"
            />
          </div>
        </div>

        {/* Form for submission */}
        <AddBarcodeForm
          action={action}
          onCancel={onCancel}
          onSuccess={onSuccess}
          onRefetchData={onRefetchData}
          hideFields={true}
          initialBarcodeType={detectedType}
          initialBarcodeValue={scannedValue}
        />
      </div>
    ) : null;

  return (
    <div className="flex h-full flex-col">
      {/* Scanner Interface */}
      <div className="flex-1">
        <CodeScanner
          onCodeDetectionSuccess={handleScanSuccess}
          paused={paused}
          setPaused={handleSetPaused}
          allowNonShelfCodes={true}
          hideBackButtonText={true}
          scanMessage={barcodeForm}
          // The camera is bounded to 400px but never more than half the
          // viewport, so on a short window the dialog still fits instead of
          // running off the bottom. The height is explicit because `h-full`
          // does not constrain it: the percentage has no definite parent to
          // resolve against, so the video's intrinsic height would size the
          // dialog. The 200px floor keeps it usable, and `size-full
          // object-cover` on the video crops it to whatever height it gets.
          className="!h-[min(400px,50vh)] min-h-[200px]"
          forceMode="camera"
          overlayPosition="centered"
          errorMessage={refusal?.message}
          errorTitle={refusal?.title}
          savedCameraId={savedCameraId}
        />
      </div>
    </div>
  );
}
