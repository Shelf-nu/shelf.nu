/**
 * Tests for scan counting: one more scan of a counted row, the limit, the
 * card lines, the read value on a not-found card, and the camera gate that
 * counts a label held in view once.
 *
 * @see {@link file://./scan-count.ts}
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  applyCountPadKey,
  countAfterScan,
  countedScanMessage,
  createCameraPresenceGate,
  readValueForDisplay,
  readValueLine,
  scanLimitMessage,
  withReadValue,
} from "./scan-count";

describe("countAfterScan", () => {
  it("counts 1 on the first scan of an item", () => {
    assert.deepEqual(countAfterScan(undefined, 10), {
      kind: "counted",
      value: 1,
    });
  });

  it("adds 1 on each repeat scan", () => {
    let count: number | undefined;
    const seen: number[] = [];
    for (let scan = 0; scan < 3; scan++) {
      const step = countAfterScan(count, 10);
      assert.equal(step.kind, "counted");
      count = step.value;
      seen.push(count);
    }
    assert.deepEqual(seen, [1, 2, 3]);
  });

  it("stops at the units the row can move and says so", () => {
    assert.deepEqual(countAfterScan(3, 3), {
      kind: "at-limit",
      value: 3,
      max: 3,
    });
  });

  it("refuses the first scan when nothing can move", () => {
    assert.deepEqual(countAfterScan(undefined, 0), {
      kind: "at-limit",
      value: 0,
      max: 0,
    });
  });

  it("pulls a count above a lowered cap down to it", () => {
    assert.deepEqual(countAfterScan(12, 10), {
      kind: "at-limit",
      value: 10,
      max: 10,
    });
  });

  it("has no ceiling for an audit count", () => {
    assert.deepEqual(countAfterScan(10, Infinity), {
      kind: "counted",
      value: 11,
    });
  });
});

describe("scan card lines", () => {
  it("names the limit the way the count pad does", () => {
    assert.equal(scanLimitMessage(10, "pcs"), "Only 10 pcs available.");
    assert.equal(scanLimitMessage(10, null), "Only 10 available.");
  });

  it("shows the new count and the scan's +1", () => {
    assert.equal(countedScanMessage(4, null), "4 units (+1)");
    assert.equal(countedScanMessage(1, null), "1 unit (+1)");
    assert.equal(countedScanMessage(4, "m"), "4 m (+1)");
  });
});

describe("readValueForDisplay", () => {
  it("trims and keeps a short value whole", () => {
    assert.equal(readValueForDisplay("  ZZ-404 \n"), "ZZ-404");
  });

  it("drops control characters and folds whitespace", () => {
    assert.equal(
      readValueForDisplay("A\u0000B\tC\r\nD\u001b[0m\u202eE\u200bF\u200eG"),
      "AB C D[0mEFG"
    );
  });

  it("keeps the end of a long value", () => {
    const shown = readValueForDisplay(
      `https://app.shelf.nu/qr/${"x".repeat(60)}zz-404`
    );
    assert.equal(shown?.length, 48);
    assert.ok(shown?.startsWith("\u2026"));
    assert.ok(shown?.endsWith("zz-404"));
  });

  it("returns null when nothing readable is left", () => {
    assert.equal(readValueForDisplay(" \u0007\n "), null);
    assert.equal(readValueLine("\u0000"), "");
  });

  it("puts the read value in front of a card message", () => {
    assert.equal(
      withReadValue(" zz-404\n", "Not in this workspace."),
      "Read: zz-404. Not in this workspace."
    );
    assert.equal(withReadValue("\u0000", "Not found."), "Not found.");
    assert.equal(
      withReadValue("ZZ-1.", "Not in this workspace."),
      "Read: ZZ-1. Not in this workspace."
    );
  });

  it("prefixes the line", () => {
    assert.equal(readValueLine("4006381333931"), "Read: 4006381333931");
  });
});

describe("createCameraPresenceGate", () => {
  it("counts a label held in view once", () => {
    const gate = createCameraPresenceGate(1000);
    gate.take("A", 0);
    const reports = [200, 400, 900, 1700, 2600].map((t) =>
      gate.isStillInView("A", t)
    );
    assert.deepEqual(reports, [true, true, true, true, true]);
  });

  it("counts the label again once it left the view", () => {
    const gate = createCameraPresenceGate(1000);
    gate.take("A", 0);
    assert.equal(gate.isStillInView("A", 300), true);
    assert.equal(gate.isStillInView("A", 1400), false);
  });

  it("lets a label it never took through", () => {
    const gate = createCameraPresenceGate(1000);
    gate.take("A", 0);
    assert.equal(gate.isStillInView("B", 100), false);
  });

  it("keeps two labels in view from taking turns", () => {
    const gate = createCameraPresenceGate(1000);
    gate.take("A", 0);
    gate.take("B", 100);
    const reports = [200, 300, 400, 500].map((t, i) =>
      gate.isStillInView(i % 2 === 0 ? "A" : "B", t)
    );
    assert.deepEqual(reports, [true, true, true, true]);
  });
});

describe("applyCountPadKey", () => {
  /** Presses keys in order on a pad that opened showing `start`. */
  function press(
    start: string,
    keys: Parameters<typeof applyCountPadKey>[1][]
  ) {
    let value = start;
    let replace = true;
    for (const key of keys) {
      value = applyCountPadKey(value, key, replace);
      replace = false;
    }
    return value;
  }

  it("starts a new number on the first digit, then appends", () => {
    assert.equal(press("3", ["1", "0"]), "10");
  });

  it("clears and deletes", () => {
    assert.equal(press("3", ["clear"]), "");
    assert.equal(press("3", ["1", "2", "back"]), "1");
    assert.equal(press("12", ["back"]), "1");
    assert.equal(press("12", ["back", "5"]), "15");
  });

  it("drops leading zeros", () => {
    assert.equal(press("3", ["0", "0", "7"]), "7");
  });

  it("takes the audit's ten-digit bound and stops there", () => {
    const keys = Array.from("21474836479") as Parameters<
      typeof applyCountPadKey
    >[1][];
    assert.equal(press("", keys), "2147483647");
  });
});
