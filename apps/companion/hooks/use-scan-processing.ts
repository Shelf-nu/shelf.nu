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
  const [scanResult, setScanResultState] = useState<ScanResult>(null);
  /** The pending expiry of the card on screen, if it has one. */
  const resultExpiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Shows a result card, or none. A new card cancels the expiry of the one it
   * replaces, so a short-lived card's timer never clears the card after it
   * (a View card with Open stays until it is dismissed or replaced).
   */
  const setScanResult = useCallback((result: ScanResult) => {
    if (resultExpiryTimer.current) clearTimeout(resultExpiryTimer.current);
    resultExpiryTimer.current = null;
    setScanResultState(result);
  }, []);

  /**
   * Clears the card on screen after `ms`, unless another card replaces it
   * first.
   *
   * @param ms - How long the card stays.
   */
  const expireResult = useCallback((ms: number) => {
    if (resultExpiryTimer.current) clearTimeout(resultExpiryTimer.current);
    resultExpiryTimer.current = setTimeout(() => {
      resultExpiryTimer.current = null;
      setScanResultState(null);
    }, ms);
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
      if (resultExpiryTimer.current) clearTimeout(resultExpiryTimer.current);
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
    expireResult,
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
