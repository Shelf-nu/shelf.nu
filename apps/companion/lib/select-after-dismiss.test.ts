/**
 * Tests for `createSelectAfterDismiss`.
 *
 * @see {@link file://./select-after-dismiss.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createSelectAfterDismiss } from "./select-after-dismiss";

/** A hand-driven timer, so the fallback fires exactly when a test says so. */
// why: real timers would make the fallback depend on wall-clock time; the fake
// is injected through the controller's setTimer/clearTimer options.
function fakeTimers() {
  let pending: { fn: () => void; ms: number } | null = null;
  return {
    setTimer: (fn: () => void, ms: number) => {
      pending = { fn, ms };
      return 1;
    },
    clearTimer: () => {
      pending = null;
    },
    get armedMs() {
      return pending?.ms ?? null;
    },
    fire: () => {
      const timer = pending;
      pending = null;
      timer?.fn();
    },
  };
}

describe("createSelectAfterDismiss", () => {
  it("delivers at once when the platform does not wait for the dismissal", () => {
    const delivered: string[] = [];
    const timers = fakeTimers();
    const selection = createSelectAfterDismiss<string>({
      waitForDismiss: false,
      deliver: (item) => delivered.push(item),
      ...timers,
    });

    selection.select("ada");

    assert.deepEqual(delivered, ["ada"]);
    assert.equal(timers.armedMs, null);
  });

  it("holds the selection until the sheet reports it has closed", () => {
    const delivered: string[] = [];
    const timers = fakeTimers();
    const selection = createSelectAfterDismiss<string>({
      waitForDismiss: true,
      deliver: (item) => delivered.push(item),
      ...timers,
    });

    selection.select("ada");
    assert.deepEqual(delivered, []);

    selection.dismissed();
    assert.deepEqual(delivered, ["ada"]);
    assert.equal(timers.armedMs, null);
  });

  it("delivers through the fallback when the close event never comes", () => {
    const delivered: string[] = [];
    const timers = fakeTimers();
    const selection = createSelectAfterDismiss<string>({
      waitForDismiss: true,
      deliver: (item) => delivered.push(item),
      fallbackMs: 900,
      ...timers,
    });

    selection.select("ada");
    assert.equal(timers.armedMs, 900);

    timers.fire();
    assert.deepEqual(delivered, ["ada"]);

    // A late close event must not deliver the same pick twice.
    selection.dismissed();
    assert.deepEqual(delivered, ["ada"]);
  });

  it("delivers nothing when the sheet closes without a pick", () => {
    const delivered: string[] = [];
    const selection = createSelectAfterDismiss<string>({
      waitForDismiss: true,
      deliver: (item) => delivered.push(item),
      ...fakeTimers(),
    });

    selection.dismissed();

    assert.deepEqual(delivered, []);
  });

  it("keeps only the first pick while the sheet is still closing", () => {
    const delivered: string[] = [];
    const selection = createSelectAfterDismiss<string>({
      waitForDismiss: true,
      deliver: (item) => delivered.push(item),
      ...fakeTimers(),
    });

    selection.select("ada");
    selection.select("grace");
    selection.dismissed();

    assert.deepEqual(delivered, ["ada"]);
  });

  it("drops a held pick when cancelled", () => {
    const delivered: string[] = [];
    const timers = fakeTimers();
    const selection = createSelectAfterDismiss<string>({
      waitForDismiss: true,
      deliver: (item) => delivered.push(item),
      ...timers,
    });

    selection.select("ada");
    selection.cancel();
    selection.dismissed();
    timers.fire();

    assert.deepEqual(delivered, []);
  });
});
