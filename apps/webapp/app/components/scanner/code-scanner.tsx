import type { KeyboardEvent, ReactNode } from "react";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { BarcodeType } from "@prisma/client";
import { TriangleLeftIcon } from "@radix-ui/react-icons";
import { useAtom } from "jotai";
import { ArrowRight, Camera, CameraIcon, ScanQrCode } from "lucide-react";
import { Link } from "react-router";
import Webcam from "react-webcam";
import { ClientOnly } from "remix-utils/client-only";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "~/components/shared/tabs";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useViewportHeight } from "~/hooks/use-viewport-height";
import { parseSequentialId } from "~/utils/sequential-id";
import { tw } from "~/utils/tw";
import { CameraSelector } from "./camera-selector";
import SuccessAnimation from "./success-animation";
import {
  getBestBackCamera,
  handleDetection,
  processFrame,
  updateCanvasSize,
} from "./utils";
import { ErrorIcon } from "../errors";
import Input from "../forms/input";
import { Button } from "../shared/button";
import { Spinner } from "../shared/spinner";
import { scannerActionAtom } from "./drawer/action-atom";
import type { ActionType } from "./drawer/action-switcher";

export type OnCodeDetectionSuccessProps = {
  value: string; // The actual scanned value (QR ID or barcode value) - normalized for database operations
  type?: "qr" | "barcode" | "samId"; // Code type - optional for backward compatibility
  error?: string;
  barcodeType?: BarcodeType; // Specific barcode type when type is "barcode"
};

export type OnCodeDetectionSuccess = ({
  value,
  type,
  error,
  barcodeType,
}: OnCodeDetectionSuccessProps) => void | Promise<void>;

type HandleScannerInputValueArgs = {
  rawValue: string;
  paused: boolean;
  onCodeDetectionSuccess?: OnCodeDetectionSuccess;
  allowNonShelfCodes: boolean;
};

/**
 * Handles the input value from the scanner mode.
 * If the value is a sequential ID, it triggers the onCodeDetectionSuccess callback directly.
 * If it's a QR code or barcode, it uses handleDetection to process it.
 * @param rawValue - The raw input value from the scanner
 * @param paused - Whether the scanner is currently paused
 * @param onCodeDetectionSuccess - Callback to trigger on successful code detection
 * @param allowNonShelfCodes - Whether to allow non-shelf codes (barcodes not in the Shelf system)
 * @returns true if a value was processed, false otherwise
 */
export async function handleScannerInputValue({
  rawValue,
  paused,
  onCodeDetectionSuccess,
  allowNonShelfCodes,
}: HandleScannerInputValueArgs) {
  if (!rawValue) {
    return false;
  }

  if (paused) {
    return false;
  }

  const sequentialId = parseSequentialId(rawValue);

  if (sequentialId) {
    await onCodeDetectionSuccess?.({
      value: sequentialId,
      type: "samId",
    });
    return true;
  }

  await handleDetection({
    result: rawValue,
    onCodeDetectionSuccess,
    allowNonShelfCodes,
    paused,
  });

  return true;
}

// Legacy type aliases for backward compatibility
export type OnQrDetectionSuccessProps = OnCodeDetectionSuccessProps;
export type OnQRDetectionSuccess = OnCodeDetectionSuccess;

type CodeScannerProps = {
  onCodeDetectionSuccess: OnCodeDetectionSuccess;
  isLoading?: boolean;
  backButtonText?: string;
  backButtonUrl?: string; // URL to navigate back, defaults to ".." if not provided
  allowNonShelfCodes?: boolean;
  hideBackButtonText?: boolean;
  className?: string;
  overlayClassName?: string;
  paused: boolean;
  setPaused: (paused: boolean) => void;
  /** Custom message to show when scanner is paused after detecting a code */
  scanMessage?: string | ReactNode;

  /** Error message to show when scanner encounters an unsupported barcode */
  errorMessage?: string;

  /** Custom title for the error overlay */
  errorTitle?: string;

  /** Custom class for the scanner mode.
   * Can be a string or a function that receives the mode and returns a string
   */
  scannerModeClassName?: string | ((mode: Mode) => string);

  /** Custom callback for the scanner mode */
  scannerModeCallback?: (input: HTMLInputElement, paused: boolean) => void;

  actionSwitcher?: ReactNode;

  /** Force a specific mode and hide mode switching tabs */
  forceMode?: Mode;

  /** Control the overlay positioning for different contexts */
  overlayPosition?: "fullscreen" | "centered";

  /** Saved camera device ID from user preferences (cookie) */
  savedCameraId?: string;
};

type Mode = "camera" | "scanner";

/** Where the last mode the user picked is kept, per browser. */
const SCANNER_MODE_STORAGE_KEY = "shelf.scannerMode";

/**
 * The mode the user last picked on this browser, if any. A handheld with a
 * built-in scanner picks Scanner once and keeps it on every scan page.
 */
function readSavedMode(): Mode | null {
  if (typeof window === "undefined") return null;
  try {
    const saved = window.localStorage.getItem(SCANNER_MODE_STORAGE_KEY);
    return saved === "camera" || saved === "scanner" ? saved : null;
  } catch {
    // Storage can be blocked (private mode, site settings): fall back to the default.
    return null;
  }
}

/** Remembers the mode the user picked. Best effort: storage can be blocked. */
function saveMode(mode: Mode) {
  try {
    window.localStorage.setItem(SCANNER_MODE_STORAGE_KEY, mode);
  } catch {
    // Nothing to do: the choice just is not remembered.
  }
}

export const CodeScanner = ({
  onCodeDetectionSuccess,
  backButtonText = "Back",
  backButtonUrl = "..",
  allowNonShelfCodes = false,
  hideBackButtonText = false,
  className,
  overlayClassName,
  paused,
  setPaused,
  scanMessage,
  errorMessage,
  errorTitle,

  scannerModeClassName,
  scannerModeCallback,

  actionSwitcher,
  forceMode,
  overlayPosition = "fullscreen",
  savedCameraId,
}: CodeScannerProps) => {
  const [isLoading, setIsLoading] = useState(false);
  const { isMd } = useViewportHeight();
  const containerRef = useRef<HTMLDivElement>(null);
  const [action] = useAtom(scannerActionAtom);

  // Camera selector state - initialize with saved camera ID if available
  const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([]);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(
    savedCameraId ?? null
  );

  // A forced mode wins, then the user's last pick, then the width default:
  // Scanner on wide screens, Camera on phones.
  const [mode, setMode] = useState<Mode>(
    () => forceMode || readSavedMode() || (isMd ? "scanner" : "camera")
  );

  const handleModeChange = (mode: Mode) => {
    // Don't allow mode changes if forceMode is set
    if (forceMode) return;
    saveMode(mode);

    if (mode === "camera") {
      setIsLoading(true);
      setMode(mode);
    } else {
      setMode(mode);
    }
  };

  // Determine if we should allow non-shelf codes based on the current action
  const shouldAllowNonShelfCodes =
    allowNonShelfCodes || action !== "View asset";

  // Handler for camera device enumeration from CameraMode
  const handleDevicesEnumerated = useCallback(
    (devices: MediaDeviceInfo[], activeDeviceId: string | null) => {
      setCameraDevices(devices);
      // Only update if we don't have a saved camera ID or the saved one isn't available
      if (
        !savedCameraId ||
        !devices.some((d) => d.deviceId === savedCameraId)
      ) {
        setCurrentDeviceId(activeDeviceId);
      }
    },
    [savedCameraId]
  );

  // Handler for camera change - updates state and saves preference to cookie
  const handleCameraChange = useCallback((deviceId: string) => {
    setCurrentDeviceId(deviceId);

    // Save the preference to the user's cookie via API (fire-and-forget)
    const formData = new FormData();
    formData.append("scannerCameraId", deviceId);
    void fetch("/api/user/prefs/scanner-camera", {
      method: "POST",
      body: formData,
    });
  }, []);

  return (
    <div
      ref={containerRef}
      className={tw(
        "relative size-full min-h-[400px] overflow-hidden",
        className
      )}
      data-mode={mode}
    >
      <div className="relative size-full overflow-hidden">
        {!forceMode && (
          <div className="absolute inset-x-0 top-0 z-30 flex w-full items-center justify-between gap-2 bg-white px-4 py-2 text-gray-900">
            <div
              className={tw(
                "flex min-w-0 items-center gap-2",
                // Fills the row on mobile when actionSwitcher is present,
                // leaving room for the mode switch on the right
                actionSwitcher && !isMd && "flex-1 justify-between"
              )}
            >
              {!hideBackButtonText && (
                <Link
                  to={backButtonUrl}
                  className={tw(
                    "inline-flex items-center justify-start text-[11px] leading-[11px]",
                    actionSwitcher && isMd
                      ? "absolute bottom-[-20px] left-[2px] text-white"
                      : ""
                  )}
                >
                  <TriangleLeftIcon className="size-[14px]" />
                  <span>{backButtonText}</span>
                </Link>
              )}
              <div className="flex items-center gap-1">
                {/* Camera selector - placed next to action switcher to avoid layout shift */}
                {mode === "camera" && cameraDevices.length > 1 && (
                  <CameraSelector
                    devices={cameraDevices}
                    currentDeviceId={currentDeviceId}
                    onCameraChange={handleCameraChange}
                    disabled={isLoading || paused}
                    showLabel={isMd}
                  />
                )}

                {actionSwitcher && <div>{actionSwitcher}</div>}
              </div>
            </div>

            {/* The mode switch shows at every width: a phone or a rugged
                handheld with a scanner (keyboard input) needs Scanner mode
                too. Below md the tabs show only their icons to fit the row;
                the label stays for screen readers. */}
            {!forceMode && (
              <div className="shrink-0">
                <Tabs
                  value={mode}
                  onValueChange={(mode) => handleModeChange(mode as Mode)}
                >
                  <TabsList>
                    <TabsTrigger
                      value="scanner"
                      disabled={isLoading || paused}
                      title="Scanner"
                      className="min-w-0 px-2 md:min-w-[100px] md:px-2.5"
                    >
                      <ScanQrCode className="size-5 md:mr-2" />
                      <span className="sr-only md:not-sr-only">Scanner</span>
                    </TabsTrigger>
                    <TabsTrigger
                      value="camera"
                      disabled={isLoading || paused}
                      title="Camera"
                      className="min-w-0 px-2 md:min-w-[100px] md:px-2.5"
                    >
                      <CameraIcon className="size-5 md:mr-2" />
                      <span className="sr-only md:not-sr-only">Camera</span>
                    </TabsTrigger>
                  </TabsList>
                  {/* Empty TabsContent elements required for ARIA compliance.
                      The aria-controls attribute on tab triggers must reference valid DOM IDs.
                      Actual scanner/camera UI is rendered separately below based on mode state. */}
                  <TabsContent value="scanner" className="hidden" />
                  <TabsContent value="camera" className="hidden" />
                </Tabs>
              </div>
            )}
          </div>
        )}

        {isLoading && (
          <InfoOverlay>
            <Initializing />
          </InfoOverlay>
        )}

        {mode === "scanner" ? (
          <ScannerMode
            onCodeDetectionSuccess={onCodeDetectionSuccess}
            allowNonShelfCodes={shouldAllowNonShelfCodes}
            paused={paused}
            className={
              typeof scannerModeClassName === "function"
                ? scannerModeClassName(mode)
                : scannerModeClassName
            }
            callback={scannerModeCallback}
            action={action}
          />
        ) : (
          <CameraMode
            isLoading={isLoading}
            setIsLoading={setIsLoading}
            paused={paused}
            setPaused={setPaused}
            onCodeDetectionSuccess={onCodeDetectionSuccess}
            allowNonShelfCodes={shouldAllowNonShelfCodes}
            action={action}
            onDevicesEnumerated={handleDevicesEnumerated}
            currentDeviceId={currentDeviceId}
            savedCameraId={savedCameraId}
          />
        )}
        {paused && (
          <div
            className={tw(
              "absolute left-1/2 -translate-x-1/2 rounded",
              overlayPosition === "fullscreen"
                ? "top-[75px] h-[400px] w-11/12 max-w-[600px]"
                : "top-1/2 max-h-[90%] w-11/12 max-w-[500px] -translate-y-1/2 overflow-y-auto md:max-h-[95%]",
              overlayClassName
            )}
          >
            <div
              className={tw(
                "flex flex-col items-center rounded bg-white p-4 shadow-md",
                overlayPosition === "fullscreen"
                  ? "h-full justify-center text-center"
                  : "min-h-[200px]",
                // Use different alignment based on content type
                typeof scanMessage === "string" || !scanMessage
                  ? "justify-center text-center"
                  : "justify-start text-left"
              )}
            >
              {errorMessage ? (
                <>
                  <span className="mb-5 size-14 text-primary">
                    <ErrorIcon />
                  </span>
                  {/* An alert, so a screen reader announces why scanning
                      stopped. Only the title and message are inside it: the
                      button is not part of the announcement. */}
                  <div role="alert" className="flex flex-col items-center">
                    <h5 className="mb-2">
                      {errorTitle || "Unsupported Barcode detected"}
                    </h5>
                    <p className="mb-4 max-w-[300px] text-red-600">
                      {errorMessage}
                    </p>
                  </div>
                  <Button
                    type="button"
                    onClick={() => setPaused(false)}
                    variant="secondary"
                    className="mt-2"
                  >
                    Scan again
                  </Button>
                </>
              ) : (
                <>
                  <h5>Code detected</h5>

                  {typeof scanMessage === "string" ? (
                    <>
                      <ClientOnly fallback={null}>
                        {() => <SuccessAnimation />}
                      </ClientOnly>
                      <p>{scanMessage || "Scanner paused"}</p>
                    </>
                  ) : (
                    scanMessage || <p>Scanner paused</p>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

function ScannerMode({
  onCodeDetectionSuccess,
  allowNonShelfCodes = false,
  paused,
  className,
  callback,
}: {
  onCodeDetectionSuccess: OnCodeDetectionSuccess;
  allowNonShelfCodes: boolean;
  paused: boolean;
  className?: string;
  /**
   * Optional callback to pass.
   * Will run after handleDetection
   * Receives the input element as argument
   * By default if not passed, input element will always be cleared after handleDetection
   * */
  callback?: (input: HTMLInputElement, paused: boolean) => void;
  action?: ActionType;
}) {
  const [inputIsFocused, setInputIsFocused] = useState(false);
  const [inputValue, setInputValue] = useState("");
  // Focus the scanner input on mount so users can start scanning immediately.
  // Implemented via ref + effect (instead of autoFocus) to satisfy
  // jsx-a11y/no-autofocus while preserving the same UX.
  const inputRef = useAutoFocus<HTMLInputElement>();

  const handleInputSubmit = useCallback(
    async (input: HTMLInputElement) => {
      const rawValue = input.value.trim();
      if (!rawValue) return;

      await handleScannerInputValue({
        rawValue,
        paused,
        onCodeDetectionSuccess,
        allowNonShelfCodes,
      });

      // Run the callback if passed
      if (callback) {
        callback(input, paused);
      } else {
        /** Clean up the input */
        input.value = "";
        setInputValue("");
      }
    },
    [onCodeDetectionSuccess, allowNonShelfCodes, paused, callback]
  );

  const handleEnterPress = async (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const input = e.target as HTMLInputElement;
      await handleInputSubmit(input);
    }
  };

  const handleButtonClick = async () => {
    if (inputRef.current) {
      await handleInputSubmit(inputRef.current);
    }
  };

  return (
    // Pinned to the top and kept to one input and one hint line. `pt-[68px]`
    // clears the back-link / mode-switch bar overlaid on the scanner (52px)
    // with a 16px gap. The scanner drawer starts just below the element marked
    // `data-scanner-input-panel` (measured in `drawer/base-drawer.tsx`), so the
    // input and hint stay visible on every page whatever chrome sits above.
    <div
      className={tw(
        "flex h-full flex-col items-center justify-start bg-slate-800 pt-[68px] text-center",
        className
      )}
    >
      <RadialBg />
      <div
        data-scanner-input-panel
        className="relative flex w-full flex-col items-center px-4"
      >
        <div className="relative flex w-full max-w-[360px] items-center gap-3">
          <Input
            ref={inputRef}
            className="w-full items-center [&_.inner-label]:font-normal [&_.inner-label]:text-white [&_.input-wrapper]:w-full"
            inputClassName="scanner-mode-input w-full pr-[56px]"
            disabled={paused}
            name="code"
            label={
              paused
                ? "Scanner paused"
                : inputIsFocused
                ? "Waiting for scan..."
                : "Please click on the text field before scanning"
            }
            icon={inputIsFocused ? "qr-code" : "mouse-pointer-click"}
            iconClassName={tw(
              "text-gray-600",
              !inputIsFocused && "animate-bounce"
            )}
            onChange={(e) => setInputValue(e.target.value)}
            onKeyDown={handleEnterPress}
            onFocus={() => setInputIsFocused(true)}
            onBlur={() => setInputIsFocused(false)}
          />
          <Button
            type="button"
            onClick={handleButtonClick}
            disabled={paused || !inputValue.trim()}
            variant="secondary"
            className="absolute bottom-1 right-1"
            aria-label={`Submit scanned code: ${inputValue}`}
          >
            <ArrowRight className="size-4" />
          </Button>
        </div>
        <p className="relative mt-2 text-xs text-white/70">
          Scan with your barcode scanner, or type a code and press Enter.
        </p>
      </div>
    </div>
  );
}

/** Internal state for the camera stream — constraints, active device, and
 * whether we've already tried a fallback after a failed getUserMedia call. */
type CameraStateValue = {
  videoConstraints: MediaTrackConstraints;
  internalDeviceId: string | null;
  hasRetriedConstraints: boolean;
};

type CameraStateAction =
  | {
      type: "switchDevice";
      deviceId: string;
    }
  | {
      type: "setConstraints";
      constraints: MediaTrackConstraints;
    }
  | {
      type: "setInternalDeviceId";
      deviceId: string;
    }
  | {
      type: "markRetriedWithConstraints";
      constraints: MediaTrackConstraints;
    };

/**
 * Reducer for the camera state. Consolidates updates that previously used
 * multiple setState calls in a single effect/handler so they apply atomically
 * and don't trigger `no-cascading-set-state`.
 */
function cameraStateReducer(
  state: CameraStateValue,
  action: CameraStateAction
): CameraStateValue {
  switch (action.type) {
    case "switchDevice":
      return {
        ...state,
        videoConstraints: { deviceId: { exact: action.deviceId } },
        internalDeviceId: action.deviceId,
      };
    case "setConstraints":
      return { ...state, videoConstraints: action.constraints };
    case "setInternalDeviceId":
      return { ...state, internalDeviceId: action.deviceId };
    case "markRetriedWithConstraints":
      return {
        ...state,
        hasRetriedConstraints: true,
        videoConstraints: action.constraints,
      };
    default:
      return state;
  }
}

function CameraMode({
  isLoading,
  setIsLoading,
  paused,
  setPaused,
  onCodeDetectionSuccess,
  allowNonShelfCodes = false,
  onDevicesEnumerated,
  currentDeviceId,
  savedCameraId,
}: {
  isLoading: boolean;
  setIsLoading: (loading: boolean) => void;
  paused: boolean;
  setPaused: (paused: boolean) => void;
  onCodeDetectionSuccess: OnCodeDetectionSuccess;
  allowNonShelfCodes: boolean;
  action?: ActionType;
  onDevicesEnumerated?: (
    devices: MediaDeviceInfo[],
    activeDeviceId: string | null
  ) => void;
  currentDeviceId?: string | null;
  /** Saved camera ID from user preferences - used for initial constraint */
  savedCameraId?: string;
}) {
  const videoRef = useRef<Webcam>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animationFrame = useRef<number>(0);
  const [error, setError] = useState<string | null>(null);

  // Consolidated camera state managed via reducer. These three pieces of state
  // (video constraints, active device id, retry flag) are always updated
  // together when the camera switches or we fall back, so grouping them into
  // a single reducer keeps transitions atomic and avoids
  // react-doctor/no-cascading-set-state warnings.
  const [cameraState, dispatchCamera] = useReducer(cameraStateReducer, {
    videoConstraints: savedCameraId
      ? { deviceId: { exact: savedCameraId } }
      : { facingMode: "environment" },
    internalDeviceId: savedCameraId ?? null,
    hasRetriedConstraints: false,
  });
  const { videoConstraints, internalDeviceId, hasRetriedConstraints } =
    cameraState;

  // Enumerate video devices and get current device ID from stream
  const enumerateAndReportDevices = useCallback(async () => {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      !onDevicesEnumerated
    ) {
      return;
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices.filter(
        (device) => device.kind === "videoinput"
      );

      // Get current device ID from the active stream
      let activeDeviceId: string | null = null;
      const video = videoRef.current?.video;
      if (video?.srcObject) {
        const stream = video.srcObject as MediaStream;
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack) {
          const settings = videoTrack.getSettings();
          activeDeviceId = settings.deviceId ?? null;
        }
      }

      // Only update internalDeviceId when a non-empty deviceId is available
      // Safari/iOS may return undefined or empty string from track settings
      if (activeDeviceId) {
        dispatchCamera({
          type: "setInternalDeviceId",
          deviceId: activeDeviceId,
        });
      }
      onDevicesEnumerated(videoDevices, activeDeviceId);
    } catch {
      // Silently ignore enumeration errors
    }
  }, [onDevicesEnumerated]);

  // Effect to switch camera when currentDeviceId changes from parent
  useEffect(() => {
    // Only switch if the device ID has changed and differs from internal state
    if (
      currentDeviceId &&
      currentDeviceId !== internalDeviceId &&
      !paused &&
      !isLoading
    ) {
      // Stop current stream tracks
      const video = videoRef.current?.video;
      if (video?.srcObject) {
        const stream = video.srcObject as MediaStream;
        stream.getTracks().forEach((track) => track.stop());
        // Clear srcObject to fully release the previous stream reference
        video.srcObject = null;
      }

      // Update constraints + active device id atomically via the reducer so
      // we no longer trip no-cascading-set-state.
      dispatchCamera({ type: "switchDevice", deviceId: currentDeviceId });
      setIsLoading(true);
    }
  }, [currentDeviceId, internalDeviceId, paused, isLoading, setIsLoading]);

  const handleUserMediaError = useCallback(
    async (cameraError: unknown) => {
      const errorName =
        typeof cameraError === "object" && cameraError !== null
          ? (cameraError as { name?: string }).name
          : undefined;
      const shouldAttemptFallback =
        !hasRetriedConstraints &&
        (errorName === "OverconstrainedError" ||
          errorName === "NotAllowedError" ||
          errorName === "NotFoundError");

      if (shouldAttemptFallback) {
        setError(null);

        const enumerateDevices =
          typeof navigator !== "undefined" && navigator.mediaDevices
            ? navigator.mediaDevices.enumerateDevices.bind(
                navigator.mediaDevices
              )
            : undefined;

        if (enumerateDevices) {
          try {
            const devices = await enumerateDevices();
            const bestBackCamera = getBestBackCamera(devices);
            const fallbackDevice =
              bestBackCamera ??
              devices.find((device) => device.kind === "videoinput") ??
              null;

            if (fallbackDevice) {
              setIsLoading(true);
              // Atomically flag the retry and swap constraints.
              dispatchCamera({
                type: "markRetriedWithConstraints",
                constraints: { deviceId: fallbackDevice.deviceId },
              });
              return;
            }
          } catch {
            // Ignore enumeration errors and fall back to a generic constraint.
          }
        }

        setIsLoading(true);
        // Atomically flag the retry and clear constraints.
        dispatchCamera({
          type: "markRetriedWithConstraints",
          constraints: {},
        });
        return;
      }

      const errorMessage =
        cameraError instanceof Error
          ? cameraError.message
          : typeof cameraError === "object" && cameraError !== null
          ? (cameraError as { message?: string }).message ?? String(cameraError)
          : String(cameraError);

      setError(`Camera error: ${errorMessage}`);
      setIsLoading(false);
    },
    [hasRetriedConstraints, setIsLoading]
  );

  // Synchronizes the animation loop with the `paused` state and the
  // <video> element lifecycle. When paused, we cancel any in-flight frame
  // processing; when unpaused, we kick off processFrame once the video's
  // metadata is available. Consolidated into a single effect to satisfy
  // react-doctor/no-effect-event-handler — previously split into two
  // effects that both reacted to the same dependency set.
  useEffect(() => {
    const videoElement = videoRef.current?.video;
    const canvasElement = canvasRef.current;

    if (paused) {
      // Cancel any frame work scheduled while unpaused.
      if (animationFrame.current) {
        cancelAnimationFrame(animationFrame.current);
        animationFrame.current = 0;
      }
      return;
    }

    if (!videoElement || !canvasElement) {
      return;
    }

    let cancelled = false;
    const startCapture = async () => {
      if (cancelled) return;
      // Video metadata is loaded, safe to start capturing
      if (videoElement.videoWidth > 0 && videoElement.videoHeight > 0) {
        await processFrame({
          video: videoElement,
          canvas: canvasElement,
          animationFrame,
          paused,
          setPaused,
          onCodeDetectionSuccess,
          allowNonShelfCodes,
          setError,
        });
      }
    };

    // If metadata is already available (e.g. resuming), start immediately.
    if (videoElement.readyState >= 1 /* HAVE_METADATA */) {
      void startCapture();
    }
    videoElement.addEventListener("loadedmetadata", startCapture);

    return () => {
      cancelled = true;
      videoElement.removeEventListener("loadedmetadata", startCapture);
      if (animationFrame.current) {
        cancelAnimationFrame(animationFrame.current);
        animationFrame.current = 0;
      }
    };
  }, [paused, allowNonShelfCodes, onCodeDetectionSuccess, setPaused]);

  return (
    <>
      {/* Error State Overlay */}
      {error && error !== "" && (
        <InfoOverlay>
          <div className="mx-auto mb-6 flex size-32 items-center justify-center rounded-lg border-2 border-dashed border-white/30">
            <Camera className="size-12 text-white/50" />
          </div>
          <p className="mb-4">{error}</p>
          <p className="mb-4">If the issue persists, please contact support.</p>
          <Button
            type="button"
            onClick={() => window.location.reload()}
            variant="secondary"
          >
            Reload Page
          </Button>
        </InfoOverlay>
      )}

      <Webcam
        ref={videoRef}
        audio={false}
        videoConstraints={videoConstraints}
        onUserMediaError={handleUserMediaError}
        onUserMedia={() => {
          setError(null);
          const video = videoRef.current?.video;
          const canvas = canvasRef.current;

          /** Error when there is no video element.  */
          if (!video || !canvas) {
            setError("Canvas or video element not found");
            setIsLoading(false);
            return;
          }

          /** Once the video can play, update canvas, stop loading, and enumerate devices */
          video.addEventListener(
            "canplay",
            () => {
              updateCanvasSize({ video, canvas });
              setIsLoading(false);
              // Enumerate devices after camera is ready
              void enumerateAndReportDevices();
            },
            { once: true }
          );

          video.addEventListener("error", (e) => {
            setError(
              `Error playing video: ${e instanceof Error ? e.message : e}`
            );
            setIsLoading(false);
          });
        }}
        className="pointer-events-none size-full object-cover"
      />

      <canvas
        ref={canvasRef}
        className="pointer-events-none absolute left-0 top-0 size-full object-cover"
      />
    </>
  );
}

function InfoOverlay({ children }: { children: ReactNode }) {
  return (
    <div className="info-overlay absolute inset-0 z-20 flex items-center justify-center bg-slate-800 px-5">
      <RadialBg />
      <div className="z-10 text-center text-white">{children}</div>
    </div>
  );
}

/**
 * Visible while camera is loading
 * Displays a spinner and a message
 * If the process takes more than 10 seconds we can safely assume something went wrong and we give the user the option to reload the page
 */
function Initializing() {
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    const timeout = setTimeout(() => setExpired(true), 10000);
    return () => clearTimeout(timeout);
  }, []);

  return (
    <>
      <div className="mx-auto mb-6 flex size-32 items-center justify-center rounded-lg border-2 border-dashed border-white/30">
        <Camera className="size-12 text-white/50" />
      </div>
      <Spinner className="mx-auto mb-2" />
      {expired
        ? "Camera initialization is taking longer than expected. Please reload the page"
        : "Initializing camera..."}
      {expired && (
        <div>
          <Button
            type="button"
            variant={"secondary"}
            onClick={() => window.location.reload()}
            className={"mt-4"}
          >
            Reload page
          </Button>
        </div>
      )}
    </>
  );
}

function RadialBg() {
  return (
    <div className="absolute inset-0">
      <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(59,130,246,0.3)_0,rgba(59,130,246,0)_50%)]"></div>
      <div className="absolute inset-0  bg-[radial-gradient(circle_at_center,rgba(59,130,246,0.2)_0,rgba(59,130,246,0)_70%)] "></div>
      <div className="absolute inset-0 bg-[url('data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjAiIGhlaWdodD0iMjAiIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+PGcgZmlsbD0ibm9uZSIgZmlsbC1ydWxlPSJldmVub2RkIj48Y2lyY2xlIHN0cm9rZT0icmdiYSgyNTUsMjU1LDI1NSwwLjA1KSIgY3g9IjEwIiBjeT0iMTAiIHI9IjEiLz48L2c+PC9zdmc+')] opacity-30"></div>
    </div>
  );
}

export function useGlobalModeViaObserver(): Mode {
  /** Observer to watch for changes in the data-mode attribute */
  const { isMd } = useViewportHeight();
  const [mode, setMode] = useState<Mode>(isMd ? "scanner" : "camera");
  const observerRef = useRef<MutationObserver | null>(null);

  useEffect(() => {
    // First, check the current state when the component mounts
    const targetNode = document.querySelector("div[data-mode]");
    if (targetNode) {
      const currentMode = targetNode.getAttribute("data-mode") as Mode | null;
      if (currentMode) {
        setMode(currentMode);
      }

      // Then set up the observer for future changes
      const config: MutationObserverInit = {
        attributes: true,
        attributeFilter: ["data-mode"],
      };

      const callback: MutationCallback = (mutations) => {
        mutations.forEach((mutation) => {
          if (
            mutation.type === "attributes" &&
            mutation.attributeName === "data-mode"
          ) {
            const dataMode = targetNode.getAttribute("data-mode");
            if (dataMode) {
              setMode(dataMode as Mode);
            }
          }
        });
      };

      observerRef.current = new MutationObserver(callback);
      observerRef.current.observe(targetNode, config);

      return () => {
        if (observerRef.current) {
          observerRef.current.disconnect();
        }
      };
    }
  }, []); // Empty dependency array to run only on mount

  return mode;
}
