import { useState, useCallback, useRef, useEffect } from "react";
import * as Haptics from "expo-haptics";
import type { ScanResult as ScanResultType } from "@/components/scanner/scan-result-card";

type ScanResult = ScanResultType | null;

type FrameHighlight = "success" | "error" | "duplicate" | "advisory" | null;

type UseScanProcessingParams = {
  resetTimer: () => void;
};

/**
 * Manages scan result state, processing lock, frame highlight flash,
 * pause/resume, and torch toggle for the scanner screen.
 */
export function useScanProcessing({ resetTimer }: UseScanProcessingParams) {
  // Processing lock
  const [isProcessing, setIsProcessing] = useState(false);
  const isProcessingRef = useRef(false);

  // Scan result display
  const [scanResult, setResult] = useState<ScanResult>(null);
  const resultTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  );

  /** Shows a result, or clears it with null; ends a pending `clearResultAfter`. */
  const setScanResult = useCallback((result: ScanResult) => {
    clearTimeout(resultTimer.current);
    setResult(result);
  }, []);

  /** Clears the result on screen after `ms`, unless another replaces it first. */
  const clearResultAfter = useCallback((ms: number) => {
    clearTimeout(resultTimer.current);
    resultTimer.current = setTimeout(() => setResult(null), ms);
  }, []);

  // Frame highlight flash
  const [frameHighlight, setFrameHighlight] = useState<FrameHighlight>(null);
  const frameHighlightTimer = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  // Pause / resume
  const [isPaused, setIsPaused] = useState(false);

  // Torch
  const [torchEnabled, setTorchEnabled] = useState(false);

  // Cleanup timer on unmount
  useEffect(() => {
    return () => {
      if (frameHighlightTimer.current)
        clearTimeout(frameHighlightTimer.current);
      clearTimeout(resultTimer.current);
    };
  }, []);

  /** Flash frame corners on scan result (Scandit/Scanbot pattern) */
  const flashFrame = useCallback((type: NonNullable<FrameHighlight>) => {
    if (frameHighlightTimer.current) clearTimeout(frameHighlightTimer.current);
    setFrameHighlight(type);
    frameHighlightTimer.current = setTimeout(() => {
      setFrameHighlight(null);
    }, 500);
  }, []);

  /** Toggle pause/resume with haptic feedback */
  const togglePause = useCallback(() => {
    setIsPaused((prev) => {
      if (prev) {
        // Resuming -- restart inactivity timer
        resetTimer();
      }
      return !prev;
    });
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [resetTimer]);

  /** Toggle torch on/off */
  const toggleTorch = useCallback(() => {
    setTorchEnabled((prev) => !prev);
  }, []);

  /** Dismiss the scan result card */
  const dismissResult = useCallback(() => {
    setScanResult(null);
  }, [setScanResult]);

  return {
    isProcessing,
    setIsProcessing,
    isProcessingRef,
    scanResult,
    setScanResult,
    clearResultAfter,
    frameHighlight,
    flashFrame,
    isPaused,
    setIsPaused,
    togglePause,
    torchEnabled,
    toggleTorch,
    dismissResult,
  };
}
