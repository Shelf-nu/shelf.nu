/**
 * useScannerMode: the scanner-mode state for a component, kept current when
 * the Scan tab or Settings changes it. Reads storage on first use.
 *
 * @see {@link file://../lib/scanner-mode.ts}
 */
import { useEffect, useSyncExternalStore } from "react";
import {
  getScannerModeState,
  loadScannerMode,
  subscribeScannerMode,
  type ScannerModeState,
} from "@/lib/scanner-mode";

/**
 * @returns The current {@link ScannerModeState}; `loaded` is false until
 *   storage has been read.
 */
export function useScannerMode(): ScannerModeState {
  useEffect(() => {
    void loadScannerMode();
  }, []);
  return useSyncExternalStore(
    subscribeScannerMode,
    getScannerModeState,
    getScannerModeState
  );
}
