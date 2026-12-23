/**
 * useHardwareScannerEnabled: the "Hardware scanner" setting, live.
 *
 * Every screen that reads it re-renders when Settings flips it, so a scan tab
 * kept mounted in the background picks up the change on return.
 *
 * @see {@link file://./../lib/hardware-scanner.ts}
 */
import { useEffect, useSyncExternalStore } from "react";
import {
  isHardwareScannerEnabled,
  loadHardwareScannerPreference,
  subscribeHardwareScanner,
} from "@/lib/hardware-scanner";

/**
 * Returns whether hardware scanner mode is on. False until the stored
 * preference has loaded.
 */
export function useHardwareScannerEnabled(): boolean {
  useEffect(() => {
    void loadHardwareScannerPreference();
  }, []);
  return useSyncExternalStore(
    subscribeHardwareScanner,
    isHardwareScannerEnabled
  );
}
