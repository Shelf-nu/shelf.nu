/**
 * Scan Barcode Tab
 *
 * Camera tab of the add-barcode dialog on the asset and kit pages.
 *
 * @see {@link file://./add-barcode-dialog.tsx}
 * @see {@link file://./scan-barcode-outcome.ts} for what each detection does
 */
import { useMemo, useReducer } from "react";
import type { BarcodeType } from "@prisma/client";
import { BarcodeDisplay } from "~/components/barcode/barcode-display";
import { CodeScanner } from "~/components/scanner/code-scanner";
import type { OnCodeDetectionSuccessProps } from "~/components/scanner/code-scanner";
import { useScannerCameraId } from "~/hooks/use-scanner-camera-id";
import { BARCODE_TYPE_OPTIONS } from "~/modules/barcode/constants";
import { AddBarcodeForm } from "./add-barcode-form";
import { resolveScanBarcodeOutcome } from "./scan-barcode-outcome";
import type { ScanBarcodeOutcome } from "./scan-barcode-outcome";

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

/**
 * What the tab is showing. `paused`, `barcode` and `refusal` only ever change
 * together, so they are one state with one transition per event.
 */
type ScanTabState = {
  paused: boolean;
  /** The accepted barcode whose save form is on screen. */
  barcode: { value: string; barcodeType: BarcodeType } | null;
  /** The reason the last code was refused, shown over the paused scanner. */
  refusal: { title?: string; message: string } | null;
};

type ScanTabAction =
  | { type: "detected"; outcome: ScanBarcodeOutcome }
  | { type: "set_paused"; paused: boolean };

const INITIAL_STATE: ScanTabState = {
  paused: false,
  barcode: null,
  refusal: null,
};

/**
 * Transitions of the scan tab.
 *
 * A detection always pauses and replaces whatever was shown. Resuming returns
 * to a clean scan: a refusal must not outlive the code it was about, or it
 * would cover the form of the next barcode.
 */
function scanTabReducer(
  state: ScanTabState,
  action: ScanTabAction
): ScanTabState {
  switch (action.type) {
    case "detected":
      return action.outcome.kind === "barcode"
        ? {
            paused: true,
            barcode: {
              value: action.outcome.value,
              barcodeType: action.outcome.barcodeType,
            },
            refusal: null,
          }
        : {
            paused: true,
            barcode: null,
            refusal: {
              title: action.outcome.title,
              message: action.outcome.message,
            },
          };
    case "set_paused":
      return action.paused ? { ...state, paused: true } : INITIAL_STATE;
    default:
      return state;
  }
}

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
  const [state, dispatch] = useReducer(scanTabReducer, INITIAL_STATE);
  const { paused, refusal } = state;
  const scannedValue = state.barcode?.value ?? null;
  const detectedType = state.barcode?.barcodeType ?? null;

  const savedCameraId = useScannerCameraId();

  const handleScanSuccess = (detection: OnCodeDetectionSuccessProps) => {
    dispatch({
      type: "detected",
      outcome: resolveScanBarcodeOutcome(detection, itemType),
    });
  };

  const handleSetPaused = (nextPaused: boolean) => {
    dispatch({ type: "set_paused", paused: nextPaused });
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
          stickyActions={true}
          initialBarcodeType={detectedType}
          initialBarcodeValue={scannedValue}
        />
      </div>
    ) : null;

  return (
    // On a phone the dialog is the full screen, so the camera takes all the
    // height the dialog has left: this wrapper grows in the dialog's flex
    // column and the scanner is pinned to its edges. Pinning (`absolute
    // inset-0`) and not `h-full`, because a percentage height does not resolve
    // against a flex-sized parent in every engine, while an absolutely
    // positioned box always has a definite size for the video to fill.
    //
    // From `md` up the dialog is as tall as its content, so there is no height
    // to fill and the camera is given one: 400px, or half the viewport when
    // that is less, so the dialog still fits a short window. It never goes
    // under 200px, the least it stays usable at, so below a 400px-tall
    // viewport it is more than half. `size-full object-cover` on the video
    // crops it to whatever height it gets.
    <div className="relative min-h-[200px] flex-1 md:flex-none">
      <CodeScanner
        onCodeDetectionSuccess={handleScanSuccess}
        paused={paused}
        setPaused={handleSetPaused}
        allowNonShelfCodes={true}
        hideBackButtonText={true}
        scanMessage={barcodeForm}
        className="absolute inset-0 min-h-0 md:relative md:inset-auto md:!h-[min(400px,50vh)] md:min-h-[200px]"
        forceMode="camera"
        overlayPosition="centered"
        errorMessage={refusal?.message}
        errorTitle={refusal?.title}
        savedCameraId={savedCameraId}
      />
    </div>
  );
}
