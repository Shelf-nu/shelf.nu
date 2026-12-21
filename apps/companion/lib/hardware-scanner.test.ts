/**
 * Tests for hardware scans: how typed codes become whole codes, how they reach
 * the scan handler (in order, one at a time, held while the screen is busy,
 * double sends dropped), and when the hidden field takes focus back.
 *
 * @see {@link file://./hardware-scanner.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hw from "./hardware-scanner";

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

  it("keeps two scans apart when the second arrives inside the settle time", async () => {
    const rig = collectorRig();
    rig.collector.change("FIRST");
    rig.collector.submit();
    rig.collector.change("FIRSTSECOND");
    rig.collector.submit();
    await settled();
    assert.deepEqual(rig.codes, ["FIRST", "SECOND"]);
  });

  it("hands over a code on flush without waiting for the settle time", () => {
    const codes: string[] = [];
    const rig = hw.createKeystrokeCollector({
      onCode: (code) => codes.push(code),
      clearField: () => {},
      settleMs: 10_000,
    });
    rig.change("ABC-1");
    rig.flush();
    assert.deepEqual(codes, []);
    rig.submit();
    rig.flush();
    assert.deepEqual(codes, ["ABC-1"]);
  });

  it("hands over a code whose Enter arrived when disposed", () => {
    const codes: string[] = [];
    const collector = hw.createKeystrokeCollector({
      onCode: (code) => codes.push(code),
      clearField: () => {},
      settleMs: 10_000,
    });
    collector.change("ABC-1");
    collector.submit();
    collector.dispose();
    assert.deepEqual(codes, ["ABC-1"]);
  });

  it("drops a code still settling on reset", async () => {
    const rig = collectorRig();
    rig.collector.change("OLD");
    rig.collector.submit();
    rig.collector.reset();
    await settled();
    assert.deepEqual(rig.codes, []);

    rig.collector.change("NEW");
    rig.collector.submit();
    await settled();
    assert.deepEqual(rig.codes, ["NEW"]);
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

  it("ignores codes handed over after it was disposed", async () => {
    // A catcher that unmounts after the screen's queue flushes its last code
    // into the disposed queue; nothing may run against the gone screen.
    const calls: string[] = [];
    const queue = queueFor((code) => calls.push(code));
    queue.dispose();
    queue.push("LATE");
    queue.wake();
    await tick();
    assert.deepEqual(calls, []);
    assert.equal(queue.backlog(), 0);
  });

  it("takes the same code again right after a switch", async () => {
    let t = 1_000;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => true,
      () => t
    );
    queue.push("X");
    await tick();
    queue.clear();
    t += 100;
    queue.push("X");
    await tick();
    assert.deepEqual(calls, ["X", "X"]);
  });

  it("drops waiting codes on a switch and takes new ones after", async () => {
    // A workspace or action switch: a code typed before it must not run in
    // the new context, and the queue keeps working for the next press.
    let busy = true;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => calls.push(code),
      () => !busy
    );

    queue.push("OLD");
    queue.clear();
    assert.equal(queue.backlog(), 0);
    busy = false;
    queue.push("NEW");
    await tick();
    assert.deepEqual(calls, ["NEW"]);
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
