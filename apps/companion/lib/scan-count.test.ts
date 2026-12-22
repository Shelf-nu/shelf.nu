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
  allCountedMessage,
  applyCountPadKey,
  countAfterScan,
  countedScanMessage,
  createCameraPresenceGate,
  fillToFull,
  readValueForDisplay,
  readValueLine,
  rowsBelowFull,
  partialCountLines,
  scanLimitMessage,
  withPartialLines,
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

describe("filling a row to its full amount", () => {
  it("says a scan at the full amount counted everything", () => {
    assert.equal(allCountedMessage(12, null), "All 12 counted");
    assert.equal(allCountedMessage(12, "pcs"), "All 12 pcs counted");
  });

  it("stops scans at the row's full amount", () => {
    let count: number | undefined;
    const kinds = [1, 2, 3, 4].map(() => {
      const step = countAfterScan(count, 3);
      count = step.value;
      return step.kind;
    });
    assert.deepEqual(kinds, ["counted", "counted", "counted", "at-limit"]);
  });

  it("names each row below full, per flow", () => {
    const rows = [
      { title: "ZZ Batteries", value: 3, max: 12 },
      { title: "ZZ Cable", value: 2, max: 2 },
      { title: "ZZ Tape", value: 1, max: 4, unitOfMeasure: "m" },
    ];
    assert.deepEqual(partialCountLines("checkout", rows), [
      "Checking out 3 of 12 ZZ Batteries; 9 stay on the booking.",
      "Checking out 1 of 4 m ZZ Tape; 3 m stay on the booking.",
    ]);
    assert.deepEqual(partialCountLines("checkin", rows.slice(0, 1)), [
      "Checking in 3 of 12 ZZ Batteries; 9 stay out.",
    ]);
    assert.deepEqual(partialCountLines("release", rows.slice(0, 1)), [
      "Releasing 3 of 12 ZZ Batteries; 9 stay with them.",
    ]);
    assert.deepEqual(
      partialCountLines("checkout", [{ title: "ZZ Cable", value: 1, max: 2 }]),
      ["Checking out 1 of 2 ZZ Cable; 1 stays on the booking."]
    );
    assert.deepEqual(
      partialCountLines("checkin", [{ title: "ZZ Cable", value: 1, max: 2 }]),
      ["Checking in 1 of 2 ZZ Cable; 1 stays out."]
    );
  });

  it("adds nothing when every row is full", () => {
    const lines = partialCountLines("checkout", [
      { title: "ZZ Cable", value: 2, max: 2 },
    ]);
    assert.deepEqual(lines, []);
    assert.equal(
      withPartialLines("Check out 1 asset?", lines),
      "Check out 1 asset?"
    );
  });

  it("puts the lines under the confirm message", () => {
    assert.equal(
      withPartialLines("Check out 2 assets?", [
        "Checking out 3 of 12 X; 9 stay on the booking.",
      ]),
      "Check out 2 assets?\n\nChecking out 3 of 12 X; 9 stay on the booking."
    );
  });
});

describe("All and Count all", () => {
  type Row = { id: string; count?: number; full?: number };
  const rows: Row[] = [
    { id: "bat", count: 3, full: 12 },
    { id: "cable", count: 1, full: 2 },
    { id: "camera" },
  ];
  const full = (row: Row) => row.full ?? null;
  const set = (row: Row, value: number): Row => ({ ...row, count: value });

  it("fills one row with All", () => {
    const after = fillToFull(rows, full, set, (row) => row.id === "bat");
    assert.deepEqual(
      after.map((row) => row.count),
      [12, 1, undefined]
    );
  });

  it("fills every counted row with Count all and leaves the rest", () => {
    const after = fillToFull(rows, full, set);
    assert.deepEqual(
      after.map((row) => row.count),
      [12, 2, undefined]
    );
  });

  it("leaves a row with nothing to move", () => {
    const after = fillToFull([{ id: "x", count: 0, full: 0 }], full, set);
    assert.equal(after[0].count, 0);
  });

  it("offers Count all only while a row is below full", () => {
    assert.equal(
      rowsBelowFull([{ value: 3, max: 12 }, { value: 2, max: 2 }, null]),
      1
    );
    assert.equal(rowsBelowFull([{ value: 2, max: 2 }, undefined]), 0);
  });
});
