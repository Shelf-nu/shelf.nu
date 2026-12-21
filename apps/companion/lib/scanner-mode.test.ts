/**
 * Tests for scanner mode: the setting (off by default, kept across restarts),
 * the Scan tab's one-time offer, and how the camera's own reports decide
 * whether "Use camera" is offered.
 *
 * @see {@link file://./scanner-mode.ts}
 */
import assert from "node:assert/strict";
import { before, beforeEach, describe, it, mock } from "node:test";

/** The fake device storage, shared by every "app start". */
const storage = new Map<string, string>();
let storageFails = false;

// why: AsyncStorage is a native module; an in-memory map lets a test
// "restart the app" and read what the last run stored.
mock.module("@react-native-async-storage/async-storage", {
  defaultExport: {
    getItem: (key: string) =>
      storageFails
        ? Promise.reject(new Error("storage down"))
        : Promise.resolve(storage.get(key) ?? null),
    setItem: (key: string, value: string) => {
      storage.set(key, value);
      return Promise.resolve();
    },
    removeItem: (key: string) => {
      storage.delete(key);
      return Promise.resolve();
    },
  },
});

/** The device the module sees; tests swap its maker and platform. */
const platform: {
  OS: string;
  constants: { Manufacturer?: string; Brand?: string };
} = { OS: "android", constants: {} };

// why: Platform is React Native's native device info.
mock.module("react-native", { namedExports: { Platform: platform } });

let mode: typeof import("./scanner-mode");

before(async () => {
  mode = await import("./scanner-mode");
});

/** A fresh app start on the given device. */
async function startApp(
  device: {
    os?: string;
    manufacturer?: string;
  } = {}
) {
  platform.OS = device.os ?? "android";
  platform.constants = { Manufacturer: device.manufacturer ?? "Google" };
  mode.resetScannerModeForTests();
  await mode.loadScannerMode();
  return mode.getScannerModeState();
}

beforeEach(() => {
  storage.clear();
  storageFails = false;
});

describe("the scanner mode setting", () => {
  it("is off by default", async () => {
    const state = await startApp();
    assert.equal(state.loaded, true);
    assert.equal(state.modeOn, false);
    assert.equal(mode.scannerViewOn(state), false);
  });

  it("is kept across a restart", async () => {
    await startApp();
    mode.setScannerMode(true);
    assert.equal(mode.getScannerModeState().modeOn, true);

    const restarted = await startApp();
    assert.equal(restarted.modeOn, true);

    mode.setScannerMode(false);
    assert.equal((await startApp()).modeOn, false);
  });

  it("tells every subscriber when it changes", async () => {
    await startApp();
    let calls = 0;
    const unsubscribe = mode.subscribeScannerMode(() => {
      calls += 1;
    });
    mode.setScannerMode(true);
    unsubscribe();
    mode.setScannerMode(false);
    assert.equal(calls, 1);
  });

  it("stays off and quiet when storage cannot be read", async () => {
    storageFails = true;
    const state = await startApp({ manufacturer: "Zebra Technologies" });
    assert.equal(state.loaded, true);
    assert.equal(state.modeOn, false);
    assert.equal(mode.shouldOfferScannerMode(state), false);
  });
});

describe("the one-time offer", () => {
  it("is not shown before storage has been read", () => {
    mode.resetScannerModeForTests();
    platform.constants = { Manufacturer: "Zebra Technologies" };
    assert.equal(
      mode.shouldOfferScannerMode({
        ...mode.getScannerModeState(),
        handheld: true,
      }),
      false
    );
  });

  it("is shown on a handheld with a built-in scanner", async () => {
    const state = await startApp({ manufacturer: "Honeywell" });
    assert.equal(state.handheld, true);
    assert.equal(mode.shouldOfferScannerMode(state), true);
  });

  it("is not shown on a phone until a hardware scan arrives", async () => {
    assert.equal(mode.shouldOfferScannerMode(await startApp()), false);

    mode.noteHardwareScan();
    assert.equal(mode.shouldOfferScannerMode(mode.getScannerModeState()), true);
  });

  it("is not shown on an iPhone until a hardware scan arrives", async () => {
    const state = await startApp({ os: "ios", manufacturer: "Zebra" });
    assert.equal(mode.shouldOfferScannerMode(state), false);
    mode.noteHardwareScan();
    assert.equal(mode.shouldOfferScannerMode(mode.getScannerModeState()), true);
  });

  it("is never shown again after Not now, and leaves the setting off", async () => {
    await startApp({ manufacturer: "Datalogic" });
    mode.declineScannerModeOffer();
    assert.equal(
      mode.shouldOfferScannerMode(mode.getScannerModeState()),
      false
    );

    const restarted = await startApp({ manufacturer: "Datalogic" });
    mode.noteHardwareScan();
    assert.equal(
      mode.shouldOfferScannerMode(mode.getScannerModeState()),
      false
    );
    assert.equal(restarted.modeOn, false);
  });

  it("is never shown again after Switch, which turns the mode on", async () => {
    await startApp({ manufacturer: "Zebra Technologies" });
    mode.setScannerMode(true);
    assert.equal(
      mode.shouldOfferScannerMode(mode.getScannerModeState()),
      false
    );

    // Turned off later in Settings: still not offered again.
    const restarted = await startApp({ manufacturer: "Zebra Technologies" });
    assert.equal(restarted.modeOn, true);
    mode.setScannerMode(false);
    assert.equal(
      mode.shouldOfferScannerMode(mode.getScannerModeState()),
      false
    );
  });

  it("forgets a hardware scan at the next app start", async () => {
    await startApp();
    mode.noteHardwareScan();
    assert.equal((await startApp()).hardwareScanSeen, false);
  });

  it("is not shown on a device with no camera, which is in scanner view already", async () => {
    await startApp({ manufacturer: "Zebra Technologies" });
    mode.noteCameraEvent("mountError");
    const state = mode.getScannerModeState();
    assert.equal(mode.scannerViewOn(state), true);
    assert.equal(mode.shouldOfferScannerMode(state), false);
  });
});

describe("the camera fallback", () => {
  it("takes a camera that fails before it ever started as no camera on Android", () => {
    assert.equal(
      mode.cameraStateAfter("unknown", "mountError", "android"),
      "missing"
    );
  });

  it("takes a failure after the camera once started as busy, not missing", () => {
    assert.equal(
      mode.cameraStateAfter("works", "mountError", "android"),
      "works"
    );
  });

  it("never decides an iPhone has no camera", () => {
    assert.equal(
      mode.cameraStateAfter("unknown", "mountError", "ios"),
      "unknown"
    );
  });

  it("a camera that starts is a camera", () => {
    assert.equal(mode.cameraStateAfter("unknown", "ready", "android"), "works");
    assert.equal(mode.cameraStateAfter("missing", "ready", "android"), "works");
  });

  it("shows the scanner view on a device with no camera, even with the setting off", async () => {
    await startApp();
    mode.noteCameraEvent("mountError");
    const state = mode.getScannerModeState();
    assert.equal(state.modeOn, false);
    assert.equal(state.camera, "missing");
    assert.equal(mode.scannerViewOn(state), true);
  });

  it("remembers no camera across a restart, until Settings clears it", async () => {
    await startApp();
    mode.noteCameraEvent("mountError");
    assert.equal((await startApp()).camera, "missing");

    mode.forgetMissingCamera();
    assert.equal(mode.getScannerModeState().camera, "unknown");
    assert.equal((await startApp()).camera, "unknown");
  });

  it("remembers a working camera, so a later failure keeps Use camera", async () => {
    await startApp();
    mode.noteCameraEvent("ready");
    await startApp();
    mode.noteCameraEvent("mountError");
    assert.equal(mode.getScannerModeState().camera, "works");
  });
});
