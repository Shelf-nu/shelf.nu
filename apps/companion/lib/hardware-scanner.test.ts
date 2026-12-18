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
/** Releases a held read; null when reads answer at once. */
let releaseRead: (() => void) | null = null;
let holdReads = false;

// why: AsyncStorage is a native module; a Map stands in for the device store.
mock.module("@react-native-async-storage/async-storage", {
  defaultExport: {
    getItem: (key: string) => {
      const value = store.get(key) ?? null;
      if (!holdReads) return Promise.resolve(value);
      return new Promise<string | null>((resolve) => {
        releaseRead = () => resolve(value);
      });
    },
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

describe("createKeystrokeCollector", () => {
  /** A collector wired to a fake field, with no settle wait. */
  function collectorRig() {
    const codes: string[] = [];
    let clears = 0;
    const collector = hw.createKeystrokeCollector({
      onCode: (code) => codes.push(code),
      clearField: () => {
        clears += 1;
      },
      settleMs: 5,
    });
    return { collector, codes, clears: () => clears };
  }

  const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  it("takes the whole code when Enter arrives before its last characters", async () => {
    const rig = collectorRig();
    rig.collector.change("http://localhost:3584/q");
    rig.collector.submit();
    rig.collector.change("http://localhost:3584/qr/abc123");
    await settled();
    assert.deepEqual(rig.codes, ["http://localhost:3584/qr/abc123"]);
    assert.equal(rig.clears(), 1);
  });

  it("reads the next code after clearing the field, with no change event", async () => {
    const rig = collectorRig();
    rig.collector.change("FIRST");
    rig.collector.submit();
    await settled();

    rig.collector.change("SECOND");
    rig.collector.submit();
    await settled();
    assert.deepEqual(rig.codes, ["FIRST", "SECOND"]);
    assert.equal(rig.clears(), 2);
  });

  it("takes a code ended by a typed line break without waiting", () => {
    const rig = collectorRig();
    rig.collector.change("SAM-0042\nSAM-00");
    assert.deepEqual(rig.codes, ["SAM-0042"]);

    rig.collector.change("43\n");
    assert.deepEqual(rig.codes, ["SAM-0042", "SAM-0043"]);
  });

  it("drops text that waits too long for an Enter", async () => {
    const codes: string[] = [];
    let clears = 0;
    const collector = hw.createKeystrokeCollector({
      onCode: (code) => codes.push(code),
      clearField: () => {
        clears += 1;
      },
      settleMs: 5,
      staleMs: 10,
    });
    collector.change("qr/e2e");
    await settled();
    assert.equal(clears, 1);

    collector.change("SAM-0042");
    collector.submit();
    await new Promise<void>((resolve) => setTimeout(resolve, 8));
    assert.deepEqual(codes, ["SAM-0042"]);
  });

  it("sends nothing for an Enter on an empty field", async () => {
    const rig = collectorRig();
    rig.collector.submit();
    await settled();
    assert.deepEqual(rig.codes, []);
    assert.equal(rig.clears(), 0);
  });
});

describe("createHardwareScanQueue", () => {
  /** A queue with no settle pause and a fast retry, for tests. */
  function queueFor(
    submit: (code: string) => unknown,
    canSubmit: () => boolean = () => true,
    now?: () => number
  ) {
    return hw.createHardwareScanQueue({
      submit,
      canSubmit,
      now,
      settleMs: 0,
      retryMs: 5,
    });
  }

  /** Waits long enough for the settle pause and a retry. */
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  it("sends codes typed during a lookup after it, in order", async () => {
    const handler = slowHandler();
    const queue = queueFor(handler.submit);

    queue.push("A");
    queue.push("B");
    queue.push("C");
    await tick();
    assert.deepEqual(handler.calls, ["A"]);

    await handler.finishNext();
    await tick();
    assert.deepEqual(handler.calls, ["A", "B"]);
    await handler.finishNext();
    await tick();
    assert.deepEqual(handler.calls, ["A", "B", "C"]);
  });

  it("holds the next code while the last scan's sheet is open", async () => {
    // The lookup for A ends with a sheet open, the way a quantity asset's
    // count sheet opens: the screen only turns busy after A settles.
    let sheetOpen = false;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => {
        calls.push(code);
        if (code === "A") sheetOpen = true;
      },
      () => !sheetOpen
    );

    queue.push("A");
    queue.push("B");
    await tick();
    assert.deepEqual(calls, ["A"]);

    sheetOpen = false;
    await tick();
    assert.deepEqual(calls, ["A", "B"]);
  });

  it("waits while the screen is busy and sends once it is free", async () => {
    let busy = true;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => !busy
    );

    queue.push("A");
    await tick();
    assert.deepEqual(calls, []);

    busy = false;
    queue.wake();
    await tick();
    assert.deepEqual(calls, ["A"]);
  });

  it("drops the same code sent twice within the repeat window", async () => {
    let clock = 1_000;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      undefined,
      () => clock
    );

    queue.push("A");
    clock += hw.HARDWARE_REPEAT_MS - 1;
    queue.push("A");
    await tick();
    assert.deepEqual(calls, ["A"]);
  });

  it("sends the same code again on a second trigger press", async () => {
    let clock = 1_000;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      undefined,
      () => clock
    );

    queue.push("A");
    clock += hw.HARDWARE_REPEAT_MS;
    queue.push("A");
    await tick();
    assert.deepEqual(calls, ["A", "A"]);
  });

  it("trims codes and ignores blank ones", async () => {
    const calls: string[] = [];
    const queue = queueFor((code) => calls.push(code));

    queue.push("   ");
    queue.push("  SAM-0042 ");
    await tick();
    assert.deepEqual(calls, ["SAM-0042"]);
  });

  it("moves on to the next code when a lookup throws", async () => {
    const calls: string[] = [];
    const queue = queueFor((code) => {
      calls.push(code);
      if (code === "A") return Promise.reject(new Error("offline"));
      return undefined;
    });

    queue.push("A");
    queue.push("B");
    await tick();
    assert.deepEqual(calls, ["A", "B"]);
  });

  it("counts codes waiting and the one being looked up", async () => {
    const handler = slowHandler();
    const queue = queueFor(handler.submit);
    queue.push("A");
    queue.push("B");
    await tick();
    assert.equal(queue.backlog(), 2);

    await handler.finishNext();
    await tick();
    assert.equal(queue.backlog(), 1);
    await handler.finishNext();
    await tick();
    assert.equal(queue.backlog(), 0);
  });

  it("drops waiting codes once disposed", async () => {
    let busy = true;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => !busy
    );

    queue.push("A");
    queue.dispose();
    busy = false;
    queue.wake();
    await tick();
    assert.deepEqual(calls, []);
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

  // Runs first: the module's one stored read is still to come.
  it("keeps a choice made while the stored value is still being read", async () => {
    // Off until the stored value says otherwise.
    assert.equal(hw.isHardwareScannerEnabled(), false);

    store.set("shelf_hardware_scanner_enabled", "false");
    holdReads = true;
    const read = hw.loadHardwareScannerPreference();
    holdReads = false;

    await hw.setHardwareScannerEnabled(true);
    releaseRead?.();
    await read;

    assert.equal(hw.isHardwareScannerEnabled(), true);
    assert.equal(store.get("shelf_hardware_scanner_enabled"), "true");
  });

  it("stores each choice and tells subscribers", async () => {
    await hw.setHardwareScannerEnabled(false);
    assert.equal(hw.isHardwareScannerEnabled(), false);

    const seen: boolean[] = [];
    const unsubscribe = hw.subscribeHardwareScanner(() =>
      seen.push(hw.isHardwareScannerEnabled())
    );
    await hw.setHardwareScannerEnabled(true);
    unsubscribe();

    assert.deepEqual(seen, [true]);
    assert.equal(store.get("shelf_hardware_scanner_enabled"), "true");
    assert.equal(await hw.loadHardwareScannerPreference(), true);

    await hw.setHardwareScannerEnabled(false);
    assert.equal(store.get("shelf_hardware_scanner_enabled"), "false");
  });
});
