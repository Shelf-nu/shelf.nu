/**
 * Source checks for scanner mode on the Scan tab. The screen cannot be
 * mounted under Node's test runner, so this reads its source: the camera is
 * not mounted in the scanner view, the camera reports whether it started,
 * "Use camera" is hidden when there is no camera, and hardware scans in the
 * camera view count as the hint to offer the mode.
 *
 * @see {@link file://./scanner-mode.ts}
 * @see {@link file://../components/scanner/scanner-screen.tsx}
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const source = readFileSync(
  path.resolve(__dirname, "../components/scanner/scanner-screen.tsx"),
  "utf8"
);

describe("scanner mode on the Scan tab", () => {
  it("mounts the camera only outside the scanner view", () => {
    assert.match(
      source,
      /isFocused && !isPaused && !scannerView && \(\s*<CameraView/
    );
  });

  it("tells scanner mode whether the camera started", () => {
    assert.match(
      source,
      /onCameraReady=\{\(\) => noteCameraEvent\("ready"\)\}/
    );
    assert.match(source, /onMountError=\{handleCameraMountError\}/);
    assert.match(source, /noteCameraEvent\("mountError"\)/);
  });

  it("offers Use camera only when the device has a camera", () => {
    assert.match(
      source,
      /\{scannerView && !cameraMissing && \(\s*<TouchableOpacity\s+testID="scanner-use-camera"/
    );
  });

  it("closes the one-scan camera after the scan it was opened for", () => {
    assert.match(source, /if \(oneShotCamera\) setOneShotCamera\(false\);/);
  });

  it("asks for no camera permission in the scanner view", () => {
    assert.match(source, /!scannerView && permission && !permission\.granted/);
  });

  it("takes a hardware scan in the camera view as the hint to offer the mode", () => {
    assert.match(
      source,
      /if \(!scannerViewRef\.current\) noteHardwareScan\(\);/
    );
  });

  it("keeps the offer beside a View card, making way only when a drawer lifts the card", () => {
    assert.match(
      source,
      /scannerModeOffer && isFocused && !\(scanStatus && drawerHeight > 0\)/
    );
  });

  it("lightens the status bar on the dark scanner view", () => {
    assert.match(
      source,
      /scannerView && isFocused && <StatusBar style="light" \/>/
    );
  });

  it("never auto-pauses in the scanner view", () => {
    assert.match(source, /isFocused: isFocused && !scannerView,/);
  });
});
