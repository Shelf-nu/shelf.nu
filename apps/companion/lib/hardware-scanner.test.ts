/**
 * Tests for hardware scanner mode: how typed codes reach the scan handler
 * (in order, one at a time, held while a sheet is open, double sends dropped),
 * when the hidden field takes focus back, and the stored preference.
 *
 * @see {@link file://./hardware-scanner.ts}
 */
import assert from "node:assert/strict";
import { before, beforeEach, describe, it, mock } from "node:test";

/** What the fake AsyncStorage holds. */
const store = new Map<string, string>();

// why: AsyncStorage is a native module; a Map stands in for the device store.
mock.module("@react-native-async-storage/async-storage", {
  defaultExport: {
    getItem: (key: string) => Promise.resolve(store.get(key) ?? null),
    setItem: (key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve();
    },
  },
});

let hw: typeof import("./hardware-scanner");

before(async () => {
  hw = await import("./hardware-scanner");
});

/** Lets pending promise callbacks run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A scan handler whose lookups finish only when the test says so. */
function slowHandler() {
  const calls: string[] = [];
  const finishers: (() => void)[] = [];
  return {
    calls,
    submit: (code: string) => {
      calls.push(code);
      return new Promise<void>((resolve) => finishers.push(resolve));
    },
    finishNext: async () => {
      finishers.shift()?.();
      await settle();
    },
  };
}

describe("takeCompleteScans", () => {
  it("returns each code before a line break and the unfinished rest", () => {
    assert.deepEqual(hw.takeCompleteScans(" ABC-1 \nXYZ\r\n\nPAR"), {
      scans: ["ABC-1", "XYZ"],
      rest: "PAR",
    });
  });

  it("returns no codes while no line break was typed", () => {
    assert.deepEqual(hw.takeCompleteScans("https://eam.sh/abc"), {
      scans: [],
      rest: "https://eam.sh/abc",
    });
  });
});

describe("createHardwareScanQueue", () => {
  it("sends codes typed during a lookup after it, in order", async () => {
    const handler = slowHandler();
    const queue = hw.createHardwareScanQueue({ submit: handler.submit });
    queue.setReady(true);

    queue.push("A");
    queue.push("B");
    queue.push("C");
    await settle();
    assert.deepEqual(handler.calls, ["A"]);

    await handler.finishNext();
    assert.deepEqual(handler.calls, ["A", "B"]);
    await handler.finishNext();
    assert.deepEqual(handler.calls, ["A", "B", "C"]);
  });

  it("holds codes while not ready and sends them once ready", async () => {
    const calls: string[] = [];
    const queue = hw.createHardwareScanQueue({
      submit: (code) => calls.push(code),
    });

    queue.push("A");
    await settle();
    assert.deepEqual(calls, []);

    queue.setReady(true);
    await settle();
    assert.deepEqual(calls, ["A"]);
  });

  it("stops sending when it stops being ready mid-queue", async () => {
    const handler = slowHandler();
    const queue = hw.createHardwareScanQueue({ submit: handler.submit });
    queue.setReady(true);
    queue.push("A");
    queue.push("B");
    await settle();

    // The scan of A opened a sheet.
    queue.setReady(false);
    await handler.finishNext();
    assert.deepEqual(handler.calls, ["A"]);

    queue.setReady(true);
    await settle();
    assert.deepEqual(handler.calls, ["A", "B"]);
  });

  it("drops the same code sent twice within the repeat window", async () => {
    let clock = 1_000;
    const calls: string[] = [];
    const queue = hw.createHardwareScanQueue({
      submit: (code) => calls.push(code),
      now: () => clock,
    });
    queue.setReady(true);

    queue.push("A");
    clock += hw.HARDWARE_REPEAT_MS - 1;
    queue.push("A");
    await settle();
    assert.deepEqual(calls, ["A"]);
  });

  it("sends the same code again on a second trigger press", async () => {
    let clock = 1_000;
    const calls: string[] = [];
    const queue = hw.createHardwareScanQueue({
      submit: (code) => calls.push(code),
      now: () => clock,
    });
    queue.setReady(true);

    queue.push("A");
    clock += hw.HARDWARE_REPEAT_MS;
    queue.push("A");
    await settle();
    assert.deepEqual(calls, ["A", "A"]);
  });

  it("trims codes and ignores blank ones", async () => {
    const calls: string[] = [];
    const queue = hw.createHardwareScanQueue({
      submit: (code) => calls.push(code),
    });
    queue.setReady(true);

    queue.push("   ");
    queue.push("  SAM-0042 ");
    await settle();
    assert.deepEqual(calls, ["SAM-0042"]);
  });

  it("moves on to the next code when a lookup throws", async () => {
    const calls: string[] = [];
    const queue = hw.createHardwareScanQueue({
      submit: (code) => {
        calls.push(code);
        if (code === "A") return Promise.reject(new Error("offline"));
        return undefined;
      },
    });
    queue.setReady(true);

    queue.push("A");
    queue.push("B");
    await settle();
    assert.deepEqual(calls, ["A", "B"]);
  });
});

describe("createFocusKeeper", () => {
  /** A keeper whose deferred reclaims run when the test flushes them. */
  function keeperRig() {
    const events: string[] = [];
    let pending: (() => void) | null = null;
    let otherFocused = false;
    const keeper = hw.createFocusKeeper({
      focus: () => events.push("focus"),
      blur: () => events.push("blur"),
      otherInputFocused: () => otherFocused,
      defer: (run) => {
        pending = run;
        return () => {
          pending = null;
        };
      },
    });
    return {
      keeper,
      events,
      flush: () => {
        const run = pending;
        pending = null;
        run?.();
      },
      setOtherFocused: (value: boolean) => {
        otherFocused = value;
      },
    };
  }

  it("focuses the field once the screen becomes active", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    assert.deepEqual(rig.events, []);
    rig.flush();
    assert.deepEqual(rig.events, ["focus"]);
  });

  it("takes focus back after a blur while active", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();

    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "focus"]);
  });

  it("leaves focus with a field the user is typing in", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.setOtherFocused(true);
    rig.flush();
    assert.deepEqual(rig.events, []);
  });

  it("lets go when a sheet opens and takes focus back when it closes", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();

    rig.keeper.setActive(false);
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "blur"]);

    rig.keeper.setActive(true);
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "blur", "focus"]);
  });

  it("drops a pending reclaim when the screen goes inactive first", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.keeper.setActive(false);
    rig.flush();
    assert.deepEqual(rig.events, ["blur"]);
  });

  it("does nothing on foreground while inactive", () => {
    const rig = keeperRig();
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, []);
  });
});

describe("hardware scanner preference", () => {
  beforeEach(() => {
    store.clear();
  });

  it("is off until turned on, and stores the choice", async () => {
    assert.equal(await hw.loadHardwareScannerPreference(), false);
    assert.equal(hw.isHardwareScannerEnabled(), false);

    const seen: boolean[] = [];
    const unsubscribe = hw.subscribeHardwareScanner(() =>
      seen.push(hw.isHardwareScannerEnabled())
    );
    await hw.setHardwareScannerEnabled(true);
    unsubscribe();

    assert.deepEqual(seen, [true]);
    assert.equal(hw.isHardwareScannerEnabled(), true);
    assert.equal(store.get("shelf_hardware_scanner_enabled"), "true");
    assert.equal(await hw.loadHardwareScannerPreference(), true);

    await hw.setHardwareScannerEnabled(false);
    assert.equal(store.get("shelf_hardware_scanner_enabled"), "false");
  });
});
