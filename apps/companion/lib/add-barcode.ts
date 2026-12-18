/**
 * Pure logic behind the "add a code" screen: who may add one, how a camera
 * symbology maps to a stored type, how a typed or scanned value is checked,
 * what a failed request says, and the screen's reducer.
 *
 * Value rules come from `@shelf/barcodes`, shared with the webapp, so the app
 * and the server agree on what a valid value is. The server still decides.
 *
 * Pure (no React Native, Expo or `@/` imports), so its test runs under Node.
 *
 * @see ./add-barcode.test.ts
 * @see ./api/assets.ts: `assetsApi.addBarcode`, the request this feeds
 */
import {
  getExternalQrValueWarning,
  normalizeBarcodeValue,
  shouldWarnLongBarcode,
  validateBarcodeValue,
} from "@shelf/barcodes";

import type { BarcodeSymbology } from "./api/types";
import { isSameOrigin } from "./server/contract";

/** How the add-code entry point shows for the current user and workspace. */
export type AddCodeAccess = "hidden" | "disabled" | "enabled";

/**
 * Decides how the add-code entry point shows.
 *
 * @param args.canUpdate - Whether the role may update the record
 * @param args.barcodesEnabled - Whether the workspace has the barcodes add-on
 * @returns `hidden` without update permission, `disabled` without the add-on
 */
export function addCodeAccess(args: {
  canUpdate: boolean;
  barcodesEnabled: boolean;
}): AddCodeAccess {
  if (!args.canUpdate) return "hidden";
  return args.barcodesEnabled ? "enabled" : "disabled";
}

/**
 * Note shown beside a disabled add-code entry point.
 *
 * @param ownsWorkspace - Whether the member owns the workspace. Only the
 *   owner can turn the add-on on, so everyone else is pointed at the owner.
 * @returns The note for that member
 */
export function noAddonNote(ownsWorkspace: boolean): string {
  return ownsWorkspace
    ? "Needs the Alternative Barcodes add-on. Turn it on in Shelf on the web."
    : "Needs the Alternative Barcodes add-on. Ask your workspace owner.";
}

/**
 * Message for a value that cannot be added because it is a Shelf QR link.
 *
 * MIRROR of the refusal text in `assertNotShelfQr`
 * (`apps/webapp/app/modules/barcode/add-barcode.server.ts`): change both
 * together. The server enforces the real rule; this copy only lets the scan
 * card say it before a request is sent. Extraction target: a pure
 * `packages/*` scanner module (none yet).
 */
const SHELF_QR_MESSAGE =
  "This is a Shelf QR code. It cannot be added as an extra code.";

/** Warning for a Code128 value long enough to be hard to scan. */
const LONG_CODE128_WARNING =
  "This value is long. Long Code128 barcodes can be hard to scan.";

/** Text for a failed add that carries no server message. */
const GENERIC_ADD_ERROR = "Could not add the code. Try again.";

/** Text for a 404: the server predates the add route. */
const UNSUPPORTED_SERVER_ERROR =
  "This server does not support adding codes yet.";

/**
 * Camera symbology names, lowercased, mapped to the stored type. expo-camera
 * reports the short lowercase names on iOS and Android; the raw AVFoundation
 * identifiers are mapped too so a provider that reports them still resolves.
 */
const CAMERA_TYPES: Record<string, BarcodeSymbology> = {
  qr: "ExternalQR",
  "org.iso.qrcode": "ExternalQR",
  code128: "Code128",
  "org.iso.code128": "Code128",
  code39: "Code39",
  "org.iso.code39": "Code39",
  datamatrix: "DataMatrix",
  "org.iso.datamatrix": "DataMatrix",
  ean13: "EAN13",
  "org.gs1.ean-13": "EAN13",
};

/**
 * Maps the camera's symbology name to a stored type.
 *
 * @param cameraType - `BarcodeScanningResult.type`, in any letter case
 * @returns The stored type, or null when Shelf cannot store that symbology
 */
export function barcodeTypeFromCamera(
  cameraType: string
): BarcodeSymbology | null {
  return CAMERA_TYPES[cameraType.trim().toLowerCase()] ?? null;
}

/** Result of checking a typed code. */
export type CheckedCode =
  | {
      ok: true;
      barcodeType: BarcodeSymbology;
      value: string;
      warning: string | null;
    }
  | { ok: false; message: string };

/**
 * Normalizes then validates a typed value.
 *
 * @param barcodeType - The chosen symbology
 * @param raw - The value as typed
 * @returns The normalized value with an optional warning (long Code128 value
 *   or bare web address), or the rule's own message
 */
export function checkTypedCode(
  barcodeType: BarcodeSymbology,
  raw: string
): CheckedCode {
  const value = normalizeBarcodeValue(barcodeType, raw);
  const message = validateBarcodeValue(barcodeType, value);
  if (message) return { ok: false, message };

  let warning: string | null = null;
  if (barcodeType === "Code128" && shouldWarnLongBarcode(barcodeType, value)) {
    warning = LONG_CODE128_WARNING;
  } else if (barcodeType === "ExternalQR") {
    warning = getExternalQrValueWarning(value);
  }
  return { ok: true, barcodeType, value, warning };
}

/** What a scan means for the add-code screen. */
export type AddBarcodeScanOutcome =
  | { kind: "barcode"; barcodeType: BarcodeSymbology; value: string }
  | { kind: "refused"; title: string; message: string };

/**
 * Canonical Shelf QR link shape; the host is checked separately.
 *
 * MIRROR of the app-origin link match in `getShelfQrId`
 * (`apps/webapp/app/utils/qr-code.ts`), which also accepts a bare QR id and a
 * short link. Cosmetic only: the server decides with `getShelfQrId` and
 * refuses an existing Shelf QR whatever this says. Extraction target: a pure
 * `packages/*` scanner module (none yet).
 */
const SHELF_QR_LINK = /^https?:\/\/[^/]+\/qr\/[a-zA-Z0-9]+$/;

/**
 * Judges a camera scan for adding as an extra code.
 *
 * A canonical Shelf QR link on the active server is refused. Any other QR
 * value (another host, a bare id) is kept as an external QR: the server
 * decides whether it is acceptable.
 *
 * @param scan - The camera result: the decoded text and the symbology name
 * @param activeServerUrl - The server the app is signed in to
 * @returns The code to add, or a refusal with the text to show
 */
export function resolveAddBarcodeScan(
  scan: { data: string; type: string },
  activeServerUrl: string
): AddBarcodeScanOutcome {
  const barcodeType = barcodeTypeFromCamera(scan.type);
  if (!barcodeType) {
    return {
      kind: "refused",
      title: "Code not recognized",
      message: "This code cannot be added. Scan a different code.",
    };
  }

  const value = normalizeBarcodeValue(barcodeType, scan.data);

  if (
    barcodeType === "ExternalQR" &&
    SHELF_QR_LINK.test(value) &&
    isSameOrigin(value, activeServerUrl)
  ) {
    return {
      kind: "refused",
      title: "Shelf QR code detected",
      message: SHELF_QR_MESSAGE,
    };
  }

  const message = validateBarcodeValue(barcodeType, value);
  if (message) return { kind: "refused", title: "Code not valid", message };

  return { kind: "barcode", barcodeType, value };
}

/**
 * The text to show for a failed add.
 *
 * @param status - HTTP status from `apiFetch`; absent when there was no answer
 * @param error - The error text from `apiFetch`
 * @returns A 404 means the server has no such route; otherwise the server's
 *   text, or a generic one
 */
export function addBarcodeErrorText(
  status: number | undefined,
  error: string | null
): string {
  if (status === 404) return UNSUPPORTED_SERVER_ERROR;
  return error || GENERIC_ADD_ERROR;
}

/**
 * Title and body of the alert for an add that failed after the person left
 * the add-code screen. The screen's own error line is no longer visible
 * there, so the alert names the record the code was meant for.
 *
 * Only a refusal from the route (a 4xx answer) proves the code was not
 * added. A request with no answer (a timeout, a dropped connection, an
 * unreadable response), a 408, or a server or proxy error (5xx) may still
 * have been stored, so that alert says the result is unknown and sends the
 * person to the record instead of to a second attempt, which would be
 * refused as a duplicate.
 *
 * @param name - The asset's or kit's name; empty when it has none
 * @param message - The failure text, from {@link addBarcodeErrorText}
 * @param status - HTTP status from `apiFetch`; absent when there was no answer
 * @returns The alert's title and body
 */
export function addFailedAfterLeavingAlert(
  name: string | undefined,
  message: string,
  status: number | undefined
): { title: string; body: string } {
  // `||`, not `??`: the detail screens pass an empty name when the record
  // has no title.
  const record = name || "the record";
  const refused =
    status !== undefined && status >= 400 && status < 500 && status !== 408;
  if (!refused) {
    return {
      title: "Could not confirm the code",
      body: `Shelf could not confirm the code was added to ${record}. Check it before adding the code again. ${message}`,
    };
  }
  return {
    title: "Code not added",
    body: `The code was not added to ${record}. ${message}`,
  };
}

/** State of the add-code screen. */
export type AddBarcodeState = {
  tab: "input" | "scan";
  /** Symbology chosen on the input tab. */
  barcodeType: BarcodeSymbology;
  /** Value as typed on the input tab. */
  value: string;
  /** The judged scan; null while the camera is live. */
  scan: AddBarcodeScanOutcome | null;
  submitting: boolean;
  submitError: string | null;
  /**
   * True once the add succeeded while the screen was not focused. The screen
   * goes back to the record the next time it is focused.
   */
  added: boolean;
};

/** Events the add-code screen dispatches. */
export type AddBarcodeAction =
  | { type: "tab"; tab: "input" | "scan" }
  | { type: "set_type"; barcodeType: BarcodeSymbology }
  | { type: "set_value"; value: string }
  | { type: "scanned"; outcome: AddBarcodeScanOutcome }
  | { type: "scan_again" }
  | { type: "submit" }
  | { type: "submitted" }
  | { type: "submit_failed"; message: string };

/** Starting state: the input tab on Code128 with nothing typed. */
export const initialAddBarcodeState: AddBarcodeState = {
  tab: "input",
  barcodeType: "Code128",
  value: "",
  scan: null,
  submitting: false,
  submitError: null,
  added: false,
};

/**
 * Reducer for the add-code screen. A `submit` while one is in flight returns
 * the same state object, so a double tap cannot send two requests; editing
 * the form clears the last submit error. `submitted` ends a request that
 * succeeded while the screen was not focused, so the screen is not left
 * frozen on its spinner and leaves on its next focus.
 *
 * @param state - Current state
 * @param action - The event
 * @returns The next state
 */
export function addBarcodeReducer(
  state: AddBarcodeState,
  action: AddBarcodeAction
): AddBarcodeState {
  switch (action.type) {
    case "tab":
      return { ...state, tab: action.tab, submitError: null };
    case "set_type":
      return { ...state, barcodeType: action.barcodeType, submitError: null };
    case "set_value":
      return { ...state, value: action.value, submitError: null };
    case "scanned":
      return { ...state, scan: action.outcome };
    case "scan_again":
      return { ...state, scan: null, submitError: null };
    case "submit":
      if (state.submitting) return state;
      return { ...state, submitting: true, submitError: null };
    case "submitted":
      return { ...state, submitting: false, submitError: null, added: true };
    case "submit_failed":
      return { ...state, submitting: false, submitError: action.message };
  }
}
