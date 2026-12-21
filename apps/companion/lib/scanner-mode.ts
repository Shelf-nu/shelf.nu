/**
 * Scanner mode: the setting that swaps the Scan tab's camera for a "Ready to
 * scan" view, for people who scan with a hardware scanner (a rugged handheld's
 * trigger or a Bluetooth scanner).
 *
 * Scans from a hardware scanner land whether the mode is on or off: the mode
 * only picks what the Scan tab shows. It is off by default. The Scan tab
 * offers it once, with a banner, when it has a reason to:
 *
 * - the device is a handheld with a built-in scanner (see
 *   {@link file://./scanner-device.ts}), or
 * - a hardware scan arrived this session while the camera was showing (a
 *   Bluetooth scanner's first trigger press).
 *
 * "Switch" and "Not now" both answer the offer for good; the setting stays in
 * Settings either way.
 *
 * Some rugged devices have no camera. There is no reliable way to ask in JS,
 * so the camera says so itself: a camera that fails to start on an Android
 * device where no camera ever started is taken as no camera, and the Scan tab
 * then shows the scanner view with no "Use camera". Settings can clear that
 * finding, in case the camera was only busy.
 *
 * State lives in this module so the Scan tab and Settings read the same
 * values; {@link file://../hooks/use-scanner-mode.ts} subscribes React to it.
 *
 * @see {@link file://./scanner-mode.test.ts}
 * @see {@link file://../components/scanner/scanner-screen.tsx}
 * @see {@link file://../app/(tabs)/settings/index.tsx}
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { isHandheldScanner } from "@/lib/scanner-device";

/** "on" when scanner mode is on; anything else is off. */
export const SCANNER_MODE_KEY = "shelf_scanner_mode";
/** "1" once the Scan tab's offer was answered (Switch or Not now). */
export const SCANNER_MODE_OFFER_KEY = "shelf_scanner_mode_offer_v1";
/** What the camera told us: "works" or "missing"; absent = not known yet. */
export const CAMERA_STATE_KEY = "shelf_camera_state_v1";

/** What the app knows about the device's camera. */
export type CameraState = "unknown" | "works" | "missing";

/** A camera event that tells us something about the device. */
export type CameraEvent = "ready" | "mountError";

/** Everything the Scan tab and Settings read. */
export type ScannerModeState = {
  /** False until storage has been read; render nothing mode-dependent before. */
  loaded: boolean;
  /** The setting. */
  modeOn: boolean;
  /** The offer banner was answered (or the setting was changed). */
  offerAnswered: boolean;
  /** See {@link CameraState}. */
  camera: CameraState;
  /** A hardware scan arrived this session while the camera was showing. */
  hardwareScanSeen: boolean;
  /** This device is a handheld with a built-in scanner. */
  handheld: boolean;
};

/**
 * Whether the Scan tab shows the scanner view instead of the camera: the
 * setting is on, or the device has no camera.
 *
 * @param state - The current state.
 * @returns True for the scanner view.
 */
export function scannerViewOn(
  state: Pick<ScannerModeState, "modeOn" | "camera">
): boolean {
  return state.modeOn || state.camera === "missing";
}

/**
 * Whether the Scan tab offers scanner mode now. Shown until it is answered,
 * and never again after.
 *
 * @param state - The current state.
 * @returns True when the banner shows.
 */
export function shouldOfferScannerMode(state: ScannerModeState): boolean {
  return (
    state.loaded &&
    !state.offerAnswered &&
    // Already in the scanner view, nothing to offer.
    !scannerViewOn(state) &&
    (state.handheld || state.hardwareScanSeen)
  );
}

/**
 * What the app knows about the camera after a camera event.
 *
 * A camera that started once is a camera: a later failure means it is busy,
 * not missing. A failure before any start counts as no camera on Android
 * only; every iPhone and iPad has one, and iOS also reports a reset capture
 * session as a mount error.
 *
 * @param prev - What was known before.
 * @param event - What the camera just reported.
 * @param os - `Platform.OS`.
 * @returns What is known now.
 */
export function cameraStateAfter(
  prev: CameraState,
  event: CameraEvent,
  os: string
): CameraState {
  if (event === "ready") return "works";
  if (prev === "unknown" && os === "android") return "missing";
  return prev;
}

const INITIAL: ScannerModeState = {
  loaded: false,
  modeOn: false,
  offerAnswered: false,
  camera: "unknown",
  hardwareScanSeen: false,
  handheld: false,
};

let state: ScannerModeState = INITIAL;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function update(patch: Partial<ScannerModeState>) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

/**
 * Reads what this device reports about its maker. Android only; empty on iOS.
 */
function deviceIsHandheld(): boolean {
  // why: `Platform.constants` carries `Manufacturer` and `Brand` on Android
  // only; the type is a union per platform.
  const constants = Platform.constants as {
    Manufacturer?: string;
    Brand?: string;
  };
  return isHandheldScanner({
    os: Platform.OS,
    manufacturer: constants?.Manufacturer,
    brand: constants?.Brand,
  });
}

/**
 * Reads the stored values once. Later calls return the same promise. A storage
 * failure leaves the defaults (mode off, offer answered so it never nags).
 */
export function loadScannerMode(): Promise<void> {
  loading ??= (async () => {
    const handheld = deviceIsHandheld();
    try {
      const [mode, offer, camera] = await Promise.all([
        AsyncStorage.getItem(SCANNER_MODE_KEY),
        AsyncStorage.getItem(SCANNER_MODE_OFFER_KEY),
        AsyncStorage.getItem(CAMERA_STATE_KEY),
      ]);
      update({
        loaded: true,
        handheld,
        modeOn: mode === "on",
        offerAnswered: offer === "1",
        camera: camera === "works" || camera === "missing" ? camera : "unknown",
      });
    } catch {
      update({ loaded: true, handheld, offerAnswered: true });
    }
  })();
  return loading;
}

/** The current state (for `useSyncExternalStore`). */
export function getScannerModeState(): ScannerModeState {
  return state;
}

/**
 * Calls `listener` on every change.
 *
 * @returns Unsubscribe.
 */
export function subscribeScannerMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Best-effort write: the in-memory state already changed. */
function persist(key: string, value: string | null) {
  const write =
    value === null
      ? AsyncStorage.removeItem(key)
      : AsyncStorage.setItem(key, value);
  write.catch(() => {
    // why: a failed write only costs the choice after a restart
  });
}

/**
 * Turns scanner mode on or off. Answers the offer too: someone who chose in
 * Settings is not asked again on the Scan tab.
 */
export function setScannerMode(on: boolean): void {
  update({ modeOn: on, offerAnswered: true });
  persist(SCANNER_MODE_KEY, on ? "on" : "off");
  persist(SCANNER_MODE_OFFER_KEY, "1");
}

/** "Not now" on the offer: never shown again; the setting is unchanged. */
export function declineScannerModeOffer(): void {
  update({ offerAnswered: true });
  persist(SCANNER_MODE_OFFER_KEY, "1");
}

/**
 * Records a hardware scan. Only the first one in camera view matters: it is
 * the hint that a Bluetooth scanner is in use.
 */
export function noteHardwareScan(): void {
  if (state.hardwareScanSeen) return;
  update({ hardwareScanSeen: true });
}

/** Records what the camera reported; see {@link cameraStateAfter}. */
export function noteCameraEvent(event: CameraEvent): void {
  const next = cameraStateAfter(state.camera, event, Platform.OS);
  if (next === state.camera) return;
  update({ camera: next });
  persist(CAMERA_STATE_KEY, next);
}

/** Forgets a "no camera" finding, so the next camera start decides again. */
export function forgetMissingCamera(): void {
  if (state.camera !== "missing") return;
  update({ camera: "unknown" });
  persist(CAMERA_STATE_KEY, null);
}

/** Test only: back to a fresh app start. */
export function resetScannerModeForTests(): void {
  state = INITIAL;
  loading = null;
  listeners.clear();
}
