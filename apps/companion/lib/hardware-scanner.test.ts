/**
 * Tests for hardware scans: how typed codes become whole codes, how they reach
 * the scan handler (in order, one at a time, held while the screen is busy,
 * double sends dropped), and when the hidden field takes focus back.
 *
 * @see {@link file://./hardware-scanner.ts}
 */
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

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

  it("keeps the start of the next code when line breaks end the settle wait's codes", async () => {
    const rig = collectorRig();
    rig.collector.change("FIRST");
    rig.collector.submit();
    // The rest arrives with its own line break: FIRST ends there, and the
    // text after it is the start of the next code.
    rig.collector.change("FIRST\nSEC");
    await settled();
    rig.collector.change("OND");
    rig.collector.submit();
    await settled();
    assert.deepEqual(rig.codes, ["FIRST", "SECOND"]);
  });

  it("tells when a code whose Enter arrived is still settling", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const collector = hw.createKeystrokeCollector({
      onCode: () => {},
      clearField: () => {},
    });
    collector.submit();
    assert.equal(collector.settling(), false, "a bare Enter is no code");
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    collector.change("ABC-1");
    assert.equal(collector.settling(), false, "no Enter yet");
    collector.submit();
    assert.equal(collector.settling(), true);
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.equal(collector.settling(), false, "handed over");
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

  it("leaves no old settle deadline behind after a flush", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const codes: string[] = [];
    const collector = hw.createKeystrokeCollector({
      onCode: (code) => codes.push(code),
      clearField: () => {},
    });
    collector.change("FIRST");
    collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS - 10);
    collector.flush();
    collector.change("SEC");
    collector.submit();
    // FIRST's own deadline passes here; SEC still waits for its last keys.
    t.mock.timers.tick(20);
    collector.change("SECOND");
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(codes, ["FIRST", "SECOND"]);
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

  it("restarts the settle wait when characters arrive after Enter", async () => {
    // Enter, then the tail of the same code arrives before the settle time
    // ends: the wait starts again, so the code is not cut at the old deadline.
    const codes: string[] = [];
    const collector = hw.createKeystrokeCollector({
      onCode: (code) => codes.push(code),
      clearField: () => {},
      settleMs: 60,
    });
    collector.change("http://localhost/q");
    collector.submit();
    await new Promise((resolve) => setTimeout(resolve, 40));
    collector.change("http://localhost/qr/abc123");
    // Past the first deadline (60 ms after Enter) but inside the restarted one.
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.deepEqual(codes, []);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(codes, ["http://localhost/qr/abc123"]);
  });

  it("hands each code over with the time its Enter arrived", async () => {
    let t = 1_000;
    const codes: [string, number][] = [];
    const collector = hw.createKeystrokeCollector({
      onCode: (code, at) => codes.push([code, at]),
      clearField: () => {},
      settleMs: 5,
      now: () => t,
    });
    collector.change("SAME");
    collector.submit();
    t = 1_600;
    collector.change("SAMESAME");
    collector.submit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(codes, [
      ["SAME", 1_000],
      ["SAME", 1_600],
    ]);
  });
});

describe("createKeystrokeCollector on a field that keeps its text", () => {
  /**
   * A collector on a fake native field: typed characters add to the field's
   * text, each change reports the whole text, and only `clearField` empties
   * it. Codes are recorded with their Enter time.
   */
  function fieldRig({
    settleMs = 5,
    staleMs = 1_000,
  }: { settleMs?: number; staleMs?: number } = {}) {
    let text = "";
    let t = 1_000;
    const codes: [string, number][] = [];
    const collector = hw.createKeystrokeCollector({
      onCode: (code, at) => codes.push([code, at]),
      clearField: () => {
        text = "";
      },
      settleMs,
      staleMs,
      now: () => t,
    });
    return {
      collector,
      codes,
      names: () => codes.map(([code]) => code),
      type(chars: string) {
        text += chars;
        collector.change(text);
      },
      enter: () => collector.submit(),
      setNow(value: number) {
        t = value;
      },
    };
  }

  const wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  it("starts the stale wait again on every keystroke", async () => {
    const rig = fieldRig({ staleMs: 40 });
    rig.type("A");
    await wait(25);
    rig.type("B");
    await wait(25);
    rig.enter();
    await wait(20);
    assert.deepEqual(rig.names(), ["AB"]);
  });

  it("keeps a code whose stale wait ends during its settle wait", async () => {
    const rig = fieldRig({ settleMs: 40, staleMs: 20 });
    rig.type("ABC");
    await wait(10);
    rig.enter();
    await wait(70);
    assert.deepEqual(rig.names(), ["ABC"]);
  });

  it("drops the text after a line break once it goes stale", async () => {
    const rig = fieldRig({ staleMs: 15 });
    rig.type("FIRST\nSEC");
    await wait(30);
    rig.type("OND");
    rig.enter();
    await wait(20);
    assert.deepEqual(rig.names(), ["FIRST", "OND"]);
  });

  it("sends nothing for a second Enter once the field was cleared", async () => {
    const rig = fieldRig();
    rig.type("A");
    rig.enter();
    await wait(20);
    rig.enter();
    await wait(20);
    assert.deepEqual(rig.names(), ["A"]);
  });

  it("drops half-typed text after a code once it goes stale", async () => {
    const rig = fieldRig({ staleMs: 15 });
    rig.type("A");
    rig.enter();
    await wait(20);
    rig.type("HALF");
    await wait(30);
    rig.type("NEXT");
    rig.enter();
    await wait(20);
    assert.deepEqual(rig.names(), ["A", "NEXT"]);
  });

  it("does not put a line break's rest in front of later codes", async () => {
    const rig = fieldRig();
    rig.type("FIRST");
    rig.enter();
    rig.type("\nSEC");
    rig.type("OND");
    rig.enter();
    await wait(20);
    rig.type("THIRD");
    rig.enter();
    await wait(20);
    assert.deepEqual(rig.names(), ["FIRST", "SECOND", "THIRD"]);
  });

  it("after a reset, stamps a code with its own Enter time", async () => {
    const rig = fieldRig();
    rig.type("LONGER");
    rig.enter();
    rig.collector.reset();
    rig.setNow(2_000);
    rig.type("AB");
    rig.enter();
    await wait(20);
    assert.deepEqual(rig.codes, [["AB", 2_000]]);
  });

  it("drops a line break's rest on reset", async () => {
    const rig = fieldRig();
    rig.type("FIRST\nSEC");
    rig.collector.reset();
    rig.type("NEW");
    rig.enter();
    await wait(20);
    assert.deepEqual(rig.names(), ["FIRST", "NEW"]);
  });
});

describe("createKeystrokeCollector when a clear does not land", () => {
  const FIRST = "https://app.shelf.nu/qr/firstcode1";
  const SECOND = "https://app.shelf.nu/qr/secondcod2";

  /**
   * A collector on a fake native field that follows React Native's rule: a
   * clear carries the number of the last change JS has seen, and the field
   * ignores it when a newer change already happened there. `type` changes the
   * field at once; `deliver` is when JS hears about it.
   */
  function racingRig() {
    let text = "";
    let nativeCount = 0;
    let jsCount = 0;
    let ignoredClears = 0;
    const events: { text: string; count: number }[] = [];
    const codes: string[] = [];
    const collector = hw.createKeystrokeCollector({
      onCode: (code) => codes.push(code),
      clearField: () => {
        if (jsCount === nativeCount) text = "";
        else ignoredClears += 1;
      },
    });
    const rig = {
      collector,
      codes,
      ignoredClears: () => ignoredClears,
      fieldText: () => text,
      type(chars: string) {
        text += chars;
        nativeCount += 1;
        events.push({ text, count: nativeCount });
      },
      deliver() {
        for (const event of events.splice(0)) {
          jsCount = event.count;
          collector.change(event.text);
        }
      },
      typeKeys(chars: string) {
        for (const char of chars) {
          rig.type(char);
          rig.deliver();
        }
      },
      /** Types a code and Enter, then lets the settle time pass. */
      scan(t: TestContext, code: string) {
        rig.typeKeys(code);
        collector.submit();
        t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
      },
      /** Types `next` so its first key reaches the field just before the clear. */
      scanRacing(t: TestContext, code: string, next: string) {
        rig.typeKeys(code);
        collector.submit();
        t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS - 1);
        rig.type(next[0]);
        t.mock.timers.tick(1);
        rig.deliver();
        rig.typeKeys(next.slice(1));
      },
    };
    return rig;
  }

  it("hands over two codes whole when the second starts as the field is cleared", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    rig.scanRacing(t, FIRST, SECOND);
    assert.equal(rig.ignoredClears(), 1);
    assert.equal(rig.fieldText(), FIRST + SECOND);
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(rig.codes, [FIRST, SECOND]);
    assert.equal(rig.fieldText(), "");
  });

  it("keeps the codes apart when the second takes longer to type than a clear takes", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    rig.scanRacing(t, FIRST, SECOND.slice(0, 5));
    t.mock.timers.tick(hw.CLEAR_LANDS_MS);
    rig.typeKeys(SECOND.slice(5));
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(rig.codes, [FIRST, SECOND]);
  });

  it("hands over every code of a run in which every clear is ignored", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    rig.scanRacing(t, "AAA", "BBB");
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS - 1);
    rig.type("C");
    t.mock.timers.tick(1);
    rig.deliver();
    rig.typeKeys("CC");
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.equal(rig.ignoredClears(), 2);
    assert.deepEqual(rig.codes, ["AAA", "BBB", "CCC"]);
  });

  it("counts the same label twice when its second press races the clear", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    rig.scanRacing(t, FIRST, FIRST);
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(rig.codes, [FIRST, FIRST]);
  });

  it("does not repeat a code ended by a line break when its clear is ignored", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    rig.typeKeys("AAA");
    rig.type("\n");
    rig.type("B");
    rig.deliver();
    rig.typeKeys("BB");
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(rig.codes, ["AAA", "BBB"]);
  });

  it("counts the same label twice when it is inserted whole into a cleared field", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    for (let press = 0; press < 2; press += 1) {
      rig.type(FIRST);
      rig.deliver();
      rig.collector.submit();
      t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    }
    assert.equal(rig.ignoredClears(), 0);
    assert.deepEqual(rig.codes, [FIRST, FIRST]);
  });

  it("does not cut a typed code that begins with the code before it", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    rig.scan(t, "AB1");
    rig.scan(t, "AB12");
    assert.deepEqual(rig.codes, ["AB1", "AB12"]);
  });

  it("does not cut a code inserted whole that begins with the code before it", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    rig.scan(t, "AB1");
    t.mock.timers.tick(hw.CLEAR_LANDS_MS);
    rig.type("AB12");
    rig.deliver();
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(rig.codes, ["AB1", "AB12"]);
  });

  it("gives each clear its own time to land", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rig = racingRig();
    rig.scan(t, "AAA");
    // The wait that began at AAA's clear ends while BBB's clear is racing.
    t.mock.timers.tick(hw.CLEAR_LANDS_MS - hw.KEYSTROKE_SETTLE_MS - 10);
    rig.typeKeys("BBB");
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS - 1);
    rig.type("C");
    t.mock.timers.tick(1);
    t.mock.timers.tick(20);
    rig.deliver();
    rig.typeKeys("CC");
    rig.collector.submit();
    t.mock.timers.tick(hw.KEYSTROKE_SETTLE_MS);
    assert.deepEqual(rig.codes, ["AAA", "BBB", "CCC"]);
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

  it("pauses after a scan, so a sheet it opens in the next commit holds the next code", async () => {
    // The screen turns busy only after the lookup settled, in a later task
    // (React commits the sheet after the handler returns).
    let sheetOpen = false;
    const calls: string[] = [];
    const queue = queueFor(
      (code) => {
        calls.push(code);
        if (code === "A") {
          setTimeout(() => {
            sheetOpen = true;
          }, 0);
        }
      },
      () => !sheetOpen
    );
    queue.push("A");
    queue.push("B");
    await tick();
    assert.deepEqual(calls, ["A"]);
    queue.dispose();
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

  it("judges double sends by when each press happened", async () => {
    // Two presses of the same label 600 ms apart, handed over together by the
    // collector: both count, because their Enter times are 600 ms apart.
    const calls: string[] = [];
    const queue = queueFor((code) => calls.push(code));
    queue.push("SAME", 1_000);
    queue.push("SAME", 1_600);
    await tick();
    await tick();
    assert.deepEqual(calls, ["SAME", "SAME"]);
  });

  it("does not keep retrying while the screen is inactive", async () => {
    let active = false;
    let checks = 0;
    const calls: string[] = [];
    const queue = hw.createHardwareScanQueue({
      submit: (code) => calls.push(code),
      canSubmit: () => {
        checks += 1;
        return true;
      },
      isActive: () => active,
      settleMs: 0,
      retryMs: 5,
    });
    queue.push("A");
    await tick();
    assert.equal(checks, 0, "no checks while inactive");
    assert.deepEqual(calls, []);
    active = true;
    queue.wake();
    await tick();
    assert.deepEqual(calls, ["A"]);
  });

  it("counts a code still settling in a source, until it unregisters", () => {
    const queue = queueFor(
      () => new Promise(() => {}),
      () => false
    );
    let settling = false;
    const unregister = queue.registerSource(() => settling);
    assert.equal(queue.backlog(), 0);
    settling = true;
    assert.equal(queue.backlog(), 1);
    queue.push("WAITS");
    assert.equal(queue.backlog(), 2);
    unregister();
    assert.equal(queue.backlog(), 1);
    queue.dispose();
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

describe("createTouchSignal", () => {
  it("says a blur came from a touch only right after one", () => {
    let t = 0;
    const touches = hw.createTouchSignal(() => t);
    assert.equal(touches.recentlyTouched(), false);
    touches.touched();
    t = hw.TOUCH_BLUR_WINDOW_MS - 1;
    assert.equal(touches.recentlyTouched(), true);
    t = hw.TOUCH_BLUR_WINDOW_MS;
    assert.equal(touches.recentlyTouched(), false);
  });

  it("tells subscribers about each touch until they unsubscribe", () => {
    const touches = hw.createTouchSignal();
    let seen = 0;
    const off = touches.subscribe(() => {
      seen += 1;
    });
    touches.touched();
    off();
    touches.touched();
    assert.equal(seen, 1);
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

  it("starts the focus delay again when another reclaim comes in", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const events: string[] = [];
    const keeper = hw.createFocusKeeper({
      focus: () => events.push("focus"),
      blur: () => {},
      otherInputFocused: () => false,
      defer: (run) => {
        const timer = setTimeout(run, 100);
        return () => clearTimeout(timer);
      },
    });
    keeper.setActive(true);
    t.mock.timers.tick(60);
    keeper.reclaim();
    t.mock.timers.tick(60);
    assert.deepEqual(events, []);
    t.mock.timers.tick(40);
    assert.deepEqual(events, ["focus"]);
  });

  it("takes focus back after a blur that a touch caused", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();

    rig.keeper.blurred(true);
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "focus"]);
  });

  it("leaves focus on a button reached by keyboard navigation", () => {
    // A blur with no touch: Tab or the D-pad moved focus to a button. The
    // keeper parks, so Enter presses that button instead of a scan.
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();

    rig.keeper.blurred(false);
    rig.flush();
    rig.keeper.reclaim(); // e.g. a result card cleared meanwhile
    rig.flush();
    assert.deepEqual(rig.events, ["focus"]);

    // The next touch ends keyboard navigation and the field takes focus back.
    rig.keeper.touched();
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "focus"]);
  });

  it("is no longer parked once the field has focus again", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();
    rig.keeper.blurred(false);
    rig.keeper.focused();
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "focus"]);
  });

  it("is no longer parked after the screen comes back", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();
    rig.keeper.blurred(false);
    rig.keeper.setActive(false);
    rig.keeper.setActive(true);
    rig.flush();
    assert.deepEqual(rig.events, ["focus", "blur", "focus"]);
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

  it("stays parked when told again that the screen is active", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();
    rig.keeper.blurred(false);
    rig.keeper.setActive(true);
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, ["focus"]);
  });

  it("drops a pending reclaim when keyboard navigation parks it", () => {
    const rig = keeperRig();
    rig.keeper.setActive(true);
    rig.flush();
    rig.keeper.reclaim(); // e.g. a result card cleared
    rig.keeper.blurred(false); // then the D-pad moved to a button
    rig.flush();
    assert.deepEqual(rig.events, ["focus"]);
  });

  it("does nothing on foreground while inactive", () => {
    const rig = keeperRig();
    rig.keeper.reclaim();
    rig.flush();
    assert.deepEqual(rig.events, []);
  });
});
