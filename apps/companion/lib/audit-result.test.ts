/**
 * Tests for how the phone reports an audit's result: the summary figures, a
 * row's badge, the scanner's live split and the Complete audit sheet's lines.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths. The screens
 * cannot mount here, so the last group reads their source to pin the wiring.
 *
 * @see ./audit-result.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  auditRowResultKey,
  auditRowResultLabel,
  auditSummaryFigures,
  completeSheetLines,
  countLabelBeside,
  progressExtras,
  scannedPercent,
  scanToastSubtitle,
  auditRowsFromPayload,
  markColor,
  rowsOnAudit,
  scannedRowMark,
  rowAfterScanAnswer,
  unsyncedDraftRows,
  scanResultFeedback,
  scannedRowSpokenLabel,
  scannedTabCount,
  scannerLineCounts,
  scanToastKind,
  scanFeedback,
  scannedResult,
} from "./audit-result";
import {
  darkAuditAssetStatusBadge,
  lightAuditAssetStatusBadge,
} from "./theme-colors";

describe("auditSummaryFigures", () => {
  const counters = {
    expectedAssetCount: 2,
    foundAssetCount: 2,
    unexpectedAssetCount: 1,
  };

  it("reads every figure from the server's result when it sends one", () => {
    const result = {
      expected: 1,
      located: 1,
      found: 0,
      countedShort: 1,
      notCounted: 0,
      missing: 0,
      unexpected: 0,
    };
    assert.deepEqual(auditSummaryFigures({ ...counters, result }), result);
  });

  it("splits the located lines with the payload's rows on a server without it", () => {
    // Two expected: a pool of 2 counted 1 and a laptop, both scanned.
    const rows = auditRowsFromPayload(
      [
        { id: "pool", expectedQuantity: 2, foundQuantity: 1 },
        { id: "laptop", expectedQuantity: null, foundQuantity: null },
      ],
      [{ assetId: "pool" }, { assetId: "laptop" }]
    );
    assert.deepEqual(auditSummaryFigures(counters, rows), {
      expected: 2,
      located: 2,
      found: 1,
      countedShort: 1,
      notCounted: 0,
      missing: 0,
      unexpected: 1,
    });
  });

  it("reads every located line as found when the rows carry no counts", () => {
    assert.deepEqual(auditSummaryFigures(counters), {
      expected: 2,
      located: 2,
      found: 2,
      countedShort: 0,
      notCounted: 0,
      missing: 0,
      unexpected: 1,
    });
  });

  it("keeps the split within the lines the counters located", () => {
    // The counters located one line; the rows hold two pools counted short.
    const rows = auditRowsFromPayload(
      [
        { id: "a", expectedQuantity: 2, foundQuantity: 1 },
        { id: "b", expectedQuantity: 2, foundQuantity: 1 },
      ],
      [{ assetId: "a" }, { assetId: "b" }]
    );
    const figures = auditSummaryFigures(
      { expectedAssetCount: 2, foundAssetCount: 1, unexpectedAssetCount: 0 },
      rows
    );
    assert.equal(figures.found + figures.countedShort + figures.notCounted, 1);
    assert.equal(figures.countedShort, 1);
  });

  it("splits nothing when the counters located nothing, whatever the rows say", () => {
    // A scan committed between the two reads: the counters say 0 located,
    // the rows hold one pool scanned without a count.
    const rows = auditRowsFromPayload(
      [{ id: "a", expectedQuantity: 2, foundQuantity: null }],
      [{ assetId: "a" }]
    );
    const figures = auditSummaryFigures(
      { expectedAssetCount: 1, foundAssetCount: 0, unexpectedAssetCount: 0 },
      rows
    );
    assert.deepEqual(
      [
        figures.located,
        figures.found,
        figures.countedShort,
        figures.notCounted,
      ],
      [0, 0, 0, 0]
    );
  });
});

describe("scannerLineCounts", () => {
  const expectedIds = new Set(["a", "b"]);

  it("counts the expected assets and the scanned rows among them", () => {
    assert.deepEqual(
      scannerLineCounts(expectedIds, [
        { assetId: "a", isExpected: true },
        { assetId: "x", isExpected: false },
      ]),
      { expected: 2, located: 1, unexpected: 1 }
    );
  });

  it("counts a synced scan whose asset was deleted nowhere", () => {
    // The payload no longer expects the deleted asset; its scan survives
    // with a blank id.
    assert.deepEqual(
      scannerLineCounts(new Set(["b"]), [{ assetId: "", isExpected: true }]),
      { expected: 1, located: 0, unexpected: 0 }
    );
  });

  it("resumes a normal unsent scan as located", () => {
    const restored = [{ assetId: "a", isExpected: true }];
    const resumed = [{ assetId: "b", isExpected: true }, ...restored];
    assert.deepEqual(scannerLineCounts(expectedIds, resumed), {
      expected: 2,
      located: 2,
      unexpected: 0,
    });
  });

  it("resumes an unsent scan whose asset left the audit as nothing", () => {
    // Scanned while expected, the app was killed, the asset was deleted.
    const resumed = [
      { assetId: "gone", isExpected: true },
      { assetId: "a", isExpected: true },
    ];
    assert.deepEqual(scannerLineCounts(expectedIds, resumed), {
      expected: 2,
      located: 1,
      unexpected: 0,
    });
  });

  it("undoes a scan without counting a failed scan whose asset left the audit", () => {
    // A synced, B scanned offline then deleted on the web (its save failed,
    // the scan resumed after a reopen), C still open. Undo A: what is left is
    // B's failed scan, which counts nowhere, so 0 of 2.
    const expectedIds = new Set(["A", "C"]);
    const remaining = [{ assetId: "B", isExpected: true }];
    assert.deepEqual(scannerLineCounts(expectedIds, remaining), {
      expected: 2,
      located: 0,
      unexpected: 0,
    });
  });

  it("counts an unexpected asset once, whether synced, queued or recounted", () => {
    // Y's scan reached the server but its answer was lost, so it is restored
    // and still queued; a recount of it queued as well. One unexpected line.
    assert.equal(
      scannerLineCounts(new Set(["a"]), [
        { assetId: "Y", isExpected: false },
        { assetId: "Y", isExpected: false },
      ]).unexpected,
      1
    );
  });

  it("leaves an unexpected scan whose asset was deleted out", () => {
    assert.equal(
      scannerLineCounts(new Set(["a"]), [
        { assetId: "", isExpected: false, assetDeleted: true },
        { assetId: "Z", isExpected: false },
      ]).unexpected,
      1
    );
  });

  it("counts a resumed unexpected scan the server already counts once", () => {
    // X is in the restored rows (another auditor scanned it) and resumed from
    // this phone's draft too.
    assert.equal(
      scannerLineCounts(new Set(["a"]), [
        { assetId: "X", isExpected: false },
        { assetId: "X", isExpected: false },
      ]).unexpected,
      1
    );
  });

  it("counts an asset scanned twice once", () => {
    assert.equal(
      scannerLineCounts(expectedIds, [
        { assetId: "a", isExpected: true },
        { assetId: "a", isExpected: true },
      ]).located,
      1
    );
  });
});

describe("scannedRowSpokenLabel", () => {
  const extras = { countLabel: null, evidenceLabel: null };

  it("reads a pool counted short as counted short, with its count", () => {
    assert.equal(
      scannedRowSpokenLabel(
        {
          name: "Tripods",
          isExpected: true,
          expectedQuantity: 2,
          foundQuantity: 1,
        },
        { countLabel: "1 of 2" }
      ),
      "Tripods, counted short, 1 of 2. Tap to add notes or photos."
    );
  });

  it("reads a pool without a count as not counted, once", () => {
    assert.equal(
      scannedRowSpokenLabel(
        {
          name: "Cable ties",
          isExpected: true,
          expectedQuantity: 6,
          foundQuantity: null,
        },
        { countLabel: "Not counted" }
      ),
      "Cable ties, not counted. Tap to add notes or photos."
    );
  });

  it("reads an asset found in full as found, with where it belongs and its evidence", () => {
    assert.equal(
      scannedRowSpokenLabel(
        { name: "Laptop", isExpected: true, locationName: "Shelf A" },
        { countLabel: null, evidenceLabel: "1 note" }
      ),
      "Laptop, found, at Shelf A, 1 note. Tap to add notes or photos."
    );
  });

  it("reads an unexpected row as not on this audit, never as found", () => {
    const label = scannedRowSpokenLabel(
      { name: "Drill", isExpected: false, syncFailed: true },
      extras
    );
    assert.equal(
      label,
      "Drill, unexpected, not on this audit, not synced. Tap to add notes or photos."
    );
  });

  it("reads a scan whose asset was deleted as deleted, without a count or a tap", () => {
    const label = scannedRowSpokenLabel(
      {
        name: "Deleted asset (Mug)",
        isExpected: true,
        assetDeleted: true,
        expectedQuantity: 2,
        foundQuantity: 2,
      },
      { countLabel: "2 of 2" }
    );
    assert.equal(label, "Deleted asset (Mug), asset deleted, not counted.");
    assert.doesNotMatch(label, /found/);
  });
});

describe("unsyncedDraftRows", () => {
  it("offers back only rows that never reached the server", () => {
    const draft = [
      // Saved, then its asset was deleted: the server lists the scan without
      // an asset id, so the draft's copy must not come back with a tick.
      { assetId: "deleted", auditAssetId: "row-d" },
      // Scanned offline, never saved.
      { assetId: "offline" },
      // Saved and still on the server.
      { assetId: "kept", auditAssetId: "row-k" },
      // Refused because its asset is gone: it can never land.
      { assetId: "refused", assetDeleted: true },
    ];
    assert.deepEqual(
      unsyncedDraftRows(draft, new Set(["kept", ""])).map((row) => row.assetId),
      ["offline"]
    );
  });
});

describe("rowAfterScanAnswer", () => {
  const expectedIds = new Set(["a"]);
  /** A scanned row as the scanner holds it. */
  type Row = {
    assetId: string;
    isExpected: boolean;
    syncFailed?: boolean;
    assetDeleted?: boolean;
    auditAssetId?: string;
    foundQuantity?: number | null;
  };
  const row = (fields: Row): Row => fields;

  it("takes the server's row id and stored count and clears the failed marker", () => {
    assert.deepEqual(
      rowAfterScanAnswer(
        row({
          assetId: "a",
          isExpected: true,
          syncFailed: true,
          foundQuantity: 3,
        }),
        { kind: "synced", auditAssetId: "row-a", storedCount: 2 },
        expectedIds
      ),
      {
        assetId: "a",
        isExpected: true,
        syncFailed: false,
        assetDeleted: false,
        foundQuantity: 2,
        auditAssetId: "row-a",
      }
    );
  });

  it("clears an earlier deleted marker once a save succeeds", () => {
    const saved = rowAfterScanAnswer(
      row({
        assetId: "a",
        isExpected: true,
        assetDeleted: true,
        syncFailed: true,
      }),
      { kind: "synced", auditAssetId: "row-a" },
      expectedIds
    );
    assert.equal(saved.assetDeleted, false);
    assert.equal(scannerLineCounts(expectedIds, [saved]).located, 1);
  });

  it("takes an expected asset refused as gone out of every count", () => {
    // A and B expected; A scanned offline, then deleted on the web.
    const ids = new Set(["a", "b"]);
    const refused = rowAfterScanAnswer(
      row({ assetId: "a", isExpected: true }),
      { kind: "failed", gone: true },
      ids
    );
    assert.deepEqual(scannerLineCounts(ids, [refused]), {
      expected: 1,
      located: 0,
      unexpected: 0,
    });
    assert.equal(scannedTabCount(ids, [refused]), 0);
    assert.equal(scannedResult(0, rowsOnAudit(ids, [refused])).countedShort, 0);
  });

  it("makes a saved scan of an asset removed from the audit unexpected, so it counts as one", () => {
    // Scanned offline while expected; the asset left the audit before Resume.
    const saved = rowAfterScanAnswer(
      row({ assetId: "removed", isExpected: true }),
      { kind: "synced", auditAssetId: "row-r" },
      expectedIds
    );
    assert.equal(saved.isExpected, false);
    assert.deepEqual(scannerLineCounts(expectedIds, [saved]), {
      expected: 1,
      located: 0,
      unexpected: 1,
    });
  });

  it("marks a deleted unexpected asset's refused scan deleted, so it counts nowhere", () => {
    const refused = rowAfterScanAnswer(
      row({ assetId: "gone", isExpected: false }),
      { kind: "failed", gone: true },
      expectedIds
    );
    assert.equal(refused.assetDeleted, true);
    assert.equal(refused.syncFailed, true);
    assert.equal(scannerLineCounts(expectedIds, [refused]).unexpected, 0);
  });

  it("keeps a scan that failed for another reason, marked not synced", () => {
    const failed = rowAfterScanAnswer(
      row({ assetId: "a", isExpected: true }),
      { kind: "failed", gone: false },
      expectedIds
    );
    assert.equal(failed.syncFailed, true);
    assert.equal(failed.assetDeleted, undefined);
  });
});

describe("scanResultFeedback", () => {
  it("warns for a pool counted short: amber frame, warning vibration and icon", () => {
    assert.deepEqual(scanResultFeedback("short"), {
      icon: "alert-circle",
      haptic: "warning",
      frameColor: "#FF9800",
    });
  });

  it("keeps the success feedback for a line found in full", () => {
    assert.deepEqual(scanResultFeedback("found"), {
      icon: "checkmark-circle",
      haptic: "success",
      frameColor: "#4CAF50",
    });
  });

  it("gives the other results their own feedback", () => {
    assert.equal(scanResultFeedback("unexpected").haptic, "heavy");
    assert.equal(scanResultFeedback("duplicate").icon, "copy-outline");
    assert.equal(scanResultFeedback("error").haptic, "error");
  });
});

describe("scannedTabCount", () => {
  it("counts the lines the header counts, leaving out rows that count nowhere", () => {
    const rows = [
      { assetId: "a", isExpected: true },
      // An unexpected scan whose asset was deleted, and a resumed scan whose
      // asset left the audit: both listed, neither counted.
      { assetId: "", isExpected: false, assetDeleted: true },
      { assetId: "gone", isExpected: true },
      { assetId: "x", isExpected: false },
    ];
    const lines = scannerLineCounts(new Set(["a", "b"]), rows);
    assert.equal(scannedTabCount(new Set(["a", "b"]), rows), 2);
    assert.equal(
      scannedTabCount(new Set(["a", "b"]), rows),
      lines.located + lines.unexpected
    );
  });
});

describe("rowsOnAudit", () => {
  it("leaves out expected rows whose asset left the audit, from the split too", () => {
    const rows = rowsOnAudit(new Set(["a"]), [
      { assetId: "a", isExpected: true, expectedQuantity: 2, foundQuantity: 1 },
      {
        assetId: "gone",
        isExpected: true,
        expectedQuantity: 2,
        foundQuantity: 1,
      },
      { assetId: "x", isExpected: false },
    ]);
    assert.deepEqual(
      rows.map((row) => row.assetId),
      ["a", "x"]
    );
    assert.equal(scannedResult(1, rows).countedShort, 1);
  });
});

describe("scannedRowMark", () => {
  it("ticks only a line found in full", () => {
    assert.deepEqual(scannedRowMark({ isExpected: true }), {
      key: "FOUND",
      icon: "checkmark-circle",
      tone: "success",
    });
    assert.equal(
      scannedRowMark({
        isExpected: true,
        expectedQuantity: 2,
        foundQuantity: 2,
      }).tone,
      "success"
    );
  });

  it("gives a pool counted short the warning mark and one without a count the neutral one", () => {
    assert.deepEqual(
      scannedRowMark({
        isExpected: true,
        expectedQuantity: 2,
        foundQuantity: 1,
      }),
      { key: "countedShort", icon: "alert-circle", tone: "warning" }
    );
    assert.deepEqual(
      scannedRowMark({
        isExpected: true,
        expectedQuantity: 2,
        foundQuantity: null,
      }),
      { key: "notCounted", icon: "ellipse-outline", tone: "neutral" }
    );
  });

  it("gives a scan whose asset was deleted the neutral mark, never a tick", () => {
    for (const row of [
      { isExpected: true, assetDeleted: true },
      {
        isExpected: true,
        assetDeleted: true,
        expectedQuantity: 2,
        foundQuantity: 2,
      },
      { isExpected: false, assetDeleted: true },
    ]) {
      assert.deepEqual(
        { icon: scannedRowMark(row).icon, tone: scannedRowMark(row).tone },
        { icon: "remove-circle-outline", tone: "neutral" }
      );
    }
  });

  it("gives no tick to a scan the server did not save", () => {
    assert.deepEqual(scannedRowMark({ isExpected: true, syncFailed: true }), {
      key: "FOUND",
      icon: "alert-circle",
      tone: "warning",
    });
    assert.equal(
      scannedRowMark({ isExpected: true, syncFailed: false }).tone,
      "success"
    );
  });

  it("keeps an unexpected row on the warning mark", () => {
    assert.equal(
      scannedRowMark({
        isExpected: false,
        expectedQuantity: 2,
        foundQuantity: 2,
      }).tone,
      "warning"
    );
  });

  it("gives the toast the same kind", () => {
    assert.equal(scanToastKind({ isExpected: true }), "found");
    assert.equal(
      scanToastKind({
        isExpected: true,
        expectedQuantity: 2,
        foundQuantity: 1,
      }),
      "short"
    );
    assert.equal(
      scanToastKind({
        isExpected: true,
        expectedQuantity: 2,
        foundQuantity: null,
      }),
      "short"
    );
  });

  it("colours each tone from the theme", () => {
    const colors = { success: "g", warning: "w", muted: "m" };
    assert.equal(
      markColor(
        { key: "FOUND", icon: "checkmark-circle", tone: "success" },
        colors
      ),
      "g"
    );
    assert.equal(
      markColor(
        { key: "countedShort", icon: "alert-circle", tone: "warning" },
        colors
      ),
      "w"
    );
    assert.equal(
      markColor(
        { key: "notCounted", icon: "ellipse-outline", tone: "neutral" },
        colors
      ),
      "m"
    );
  });
});

describe("auditRowsFromPayload", () => {
  it("locates each expected asset that has a scan, with its counts", () => {
    assert.deepEqual(
      auditRowsFromPayload(
        [
          { id: "a", expectedQuantity: 3, foundQuantity: 1 },
          { id: "b", expectedQuantity: null, foundQuantity: null },
        ],
        [{ assetId: "a" }]
      ),
      [
        {
          expected: true,
          status: "FOUND",
          expectedQuantity: 3,
          foundQuantity: 1,
        },
        {
          expected: true,
          status: "PENDING",
          expectedQuantity: null,
          foundQuantity: null,
        },
      ]
    );
  });
});

describe("scannedPercent", () => {
  it("rounds to the nearest percent", () => {
    assert.equal(scannedPercent(2, 3), 67);
    assert.equal(scannedPercent(1, 1), 100);
    assert.equal(scannedPercent(0, 0), 0);
  });

  it("never reads 100 while a line is still to scan", () => {
    assert.equal(scannedPercent(199, 200), 99);
  });
});

describe("progressExtras", () => {
  it("names pools counted short and without a count, each when above 0", () => {
    assert.deepEqual(progressExtras(1, 2), [
      "1 counted short",
      "2 not counted",
    ]);
    assert.deepEqual(progressExtras(0, 1), ["1 not counted"]);
    assert.deepEqual(progressExtras(0, 0), []);
  });
});

describe("scanToastSubtitle", () => {
  it("gives a counted pool its count and the fully found figure", () => {
    assert.equal(
      scanToastSubtitle({
        count: { foundQuantity: 1, expectedQuantity: 2 },
        fullyFound: 0,
        expectedTotal: 1,
      }),
      "Counted 1 of 2 · 0/1 found"
    );
  });

  it("gives an individual asset the fully found figure", () => {
    assert.equal(
      scanToastSubtitle({ count: null, fullyFound: 3, expectedTotal: 4 }),
      "Found · 3/4"
    );
  });
});

describe("countLabelBeside", () => {
  it("drops a count label that says what the status says", () => {
    assert.equal(countLabelBeside("Not counted", "Not counted"), null);
    assert.equal(countLabelBeside("not counted", "Not counted"), null);
  });

  it("keeps a count label that adds something", () => {
    assert.equal(countLabelBeside("Counted short", "1 of 2 pcs"), "1 of 2 pcs");
    assert.equal(countLabelBeside("Found", null), null);
  });
});

describe("auditRowResultKey", () => {
  it("reads a located pool counted below what was expected as counted short", () => {
    const key = auditRowResultKey({
      status: "FOUND",
      expectedQuantity: 2,
      foundQuantity: 1,
    });
    assert.equal(key, "countedShort");
    assert.equal(auditRowResultLabel(key), "Counted short");
  });

  it("reads a located pool without a count as not counted", () => {
    const key = auditRowResultKey({
      status: "FOUND",
      expectedQuantity: 2,
      foundQuantity: null,
    });
    assert.equal(key, "notCounted");
    assert.equal(auditRowResultLabel(key), "Not counted");
  });

  it("reads a pool counted in full, and an individual asset, as found", () => {
    assert.equal(
      auditRowResultKey({
        status: "FOUND",
        expectedQuantity: 2,
        foundQuantity: 2,
      }),
      "FOUND"
    );
    assert.equal(
      auditRowResultKey({
        status: "FOUND",
        expectedQuantity: null,
        foundQuantity: null,
      }),
      "FOUND"
    );
  });

  it("reads a row without unit counts (an older server) as found", () => {
    assert.equal(auditRowResultKey({ status: "FOUND" }), "FOUND");
  });

  it("keeps an unexpected pool unexpected whatever was counted on it", () => {
    const key = auditRowResultKey({
      status: "UNEXPECTED",
      expectedQuantity: 5,
      foundQuantity: 1,
    });
    assert.equal(key, "UNEXPECTED");
    assert.equal(auditRowResultLabel(key), "Unexpected");
  });

  it("keeps an unlocated row's status", () => {
    assert.equal(
      auditRowResultKey({
        status: "PENDING",
        expectedQuantity: 2,
        foundQuantity: null,
      }),
      "PENDING"
    );
    assert.equal(
      auditRowResultKey({
        status: "MISSING",
        expectedQuantity: 2,
        foundQuantity: 0,
      }),
      "MISSING"
    );
  });
});

describe("scannedResult", () => {
  it("leaves pools counted short or without a count out of found", () => {
    assert.deepEqual(
      scannedResult(3, [
        { isExpected: true, expectedQuantity: 2, foundQuantity: 1 },
        { isExpected: true, expectedQuantity: 2, foundQuantity: null },
        { isExpected: true },
      ]),
      { found: 1, countedShort: 1, notCounted: 1 }
    );
  });

  it("never counts an unexpected pool as counted short", () => {
    assert.deepEqual(
      scannedResult(0, [
        { isExpected: false, expectedQuantity: 5, foundQuantity: 1 },
      ]),
      { found: 0, countedShort: 0, notCounted: 0 }
    );
  });
});

describe("scanFeedback", () => {
  const short = { isExpected: true, expectedQuantity: 2, foundQuantity: 1 };
  const full = { isExpected: true, expectedQuantity: 2, foundQuantity: 2 };

  it("counts the new row once whether or not the list holds it yet", () => {
    const before = [full];
    assert.deepEqual(scanFeedback(2, short, before), {
      fullyFound: 1,
      announcement: "Asset counted short",
    });
    assert.deepEqual(scanFeedback(2, short, [short, ...before]), {
      fullyFound: 1,
      announcement: "Asset counted short",
    });
  });

  it("announces a pool counted in full, and an individual asset, as found", () => {
    assert.deepEqual(scanFeedback(1, full, []), {
      fullyFound: 1,
      announcement: "Asset found",
    });
    assert.deepEqual(scanFeedback(1, { isExpected: true }, []), {
      fullyFound: 1,
      announcement: "Asset found",
    });
  });
});

describe("completeSheetLines", () => {
  it("names a pool counted short and never says all found", () => {
    assert.deepEqual(
      completeSheetLines({ pendingCount: 0, countedShort: 1, notCounted: 0 }),
      {
        consequence: "All expected assets have been scanned.",
        shortfall: "1 counted short.",
      }
    );
  });

  it("says all found when every line was found in full", () => {
    assert.deepEqual(
      completeSheetLines({ pendingCount: 0, countedShort: 0, notCounted: 0 }),
      { consequence: "All expected assets have been found.", shortfall: null }
    );
  });

  it("keeps the missing warning and adds the pools not found in full", () => {
    assert.deepEqual(
      completeSheetLines({ pendingCount: 2, countedShort: 1, notCounted: 1 }),
      {
        consequence: "2 unscanned assets will be marked as missing.",
        shortfall: "1 counted short, 1 not counted.",
      }
    );
  });
});

describe("row badge colours", () => {
  it("gives counted short the warning colour and not counted the neutral one", () => {
    for (const badge of [
      lightAuditAssetStatusBadge,
      darkAuditAssetStatusBadge,
    ]) {
      assert.deepEqual(badge.countedShort, badge.UNEXPECTED);
      assert.deepEqual(badge.notCounted, badge.PENDING);
    }
  });
});

/** A screen or component's source, read from disk. */
function source(...path: string[]) {
  return readFileSync(join(__dirname, "..", ...path), "utf8");
}

describe("screens read the split", () => {
  it("the audit detail labels and colours each row by its result key", () => {
    const detail = source("app", "(tabs)", "audits", "[id].tsx");
    assert.match(detail, /auditAssetStatusBadge\[item\.resultKey\]/);
    assert.match(detail, /auditRowResultLabel\(item\.resultKey\)/);
    assert.equal(detail.match(/resultKey: auditRowResultKey\(/g)?.length, 2);
    assert.match(
      detail,
      /resultKey: auditRowResultKey\(\{\s*status: scan \? "FOUND" : notFoundStatus,/
    );
    assert.match(
      detail,
      /resultKey: auditRowResultKey\(\{\s*status: scan\.isExpected \? "FOUND" : "UNEXPECTED",/
    );
  });

  it("the audit detail summary and its Complete sheet read the server's split", () => {
    const detail = source("app", "(tabs)", "audits", "[id].tsx");
    assert.match(
      detail,
      /const figures = auditSummaryFigures\(\s*audit,\s*auditRowsFromPayload\(expectedAssets, existingScans\)\s*\)/
    );
    assert.match(
      detail,
      /auditSummaryFigures\(\s*data\.audit,\s*auditRowsFromPayload\(data\.expectedAssets, data\.existingScans\)\s*\)/
    );
    assert.match(detail, /\{figures\.found\}/);
    assert.match(detail, /of \{figures\.expected\} found/);
    assert.match(detail, /const notFoundCount = figures\.missing;/);
    assert.match(
      detail,
      /scannedPercent\(figures\.located, figures\.expected\)/
    );
    assert.match(detail, /\{progressPercent\}% scanned\s*<\/Text>/);
    assert.match(detail, /countLabelBeside\(statusLabel, item\.countLabel\)/);
    assert.match(detail, /summary\.located \/ summary\.expected/);
    assert.match(detail, /figures\.countedShort > 0/);
    assert.match(detail, /figures\.notCounted > 0/);
    assert.match(detail, /pendingCount=\{figures\.missing\}/);
    assert.match(detail, /countedShort=\{figures\.countedShort\}/);
    assert.match(detail, /notCounted=\{figures\.notCounted\}/);
  });

  it("the scanner's header and Complete sheet read the live split", () => {
    const scan = source("app", "(tabs)", "audits", "scan.tsx");
    assert.match(
      scan,
      /scannedResult\(\s*foundCount,\s*rowsOnAudit\(expectedAssetIdsRef\.current, scannedItems\)\s*\)/
    );
    assert.match(scan, /scanFeedback\(\s*newFound,\s*newItem,\s*rowsOnAudit\(/);
    assert.match(scan, /showToast\(\s*kind,/);
    assert.match(scan, /toast\.type === "short" && styles\.toastShort,/);
    // Toast icon, vibration and frame flash come from one helper.
    assert.match(scan, /name=\{scanResultFeedback\(toast\.type\)\.icon\}/);
    assert.match(
      scan,
      /const kind = scanToastKind\(newItem\);\s*flashFrame\(kind\);\s*playScanHaptic\(scanResultFeedback\(kind\)\.haptic\);/
    );
    assert.match(
      scan,
      /playScanHaptic\(scanResultFeedback\(recountToast\.type\)\.haptic\);/
    );
    assert.match(
      scan,
      /frameHighlight\s*\?\s*scanResultFeedback\(frameHighlight\)\.frameColor/
    );
    // A save's answer corrects the row and the open sheet, then recounts.
    assert.match(
      scan,
      /applyScanAnswerRef\.current\?\.\(assetId, \{\s*kind: "synced",/
    );
    assert.match(
      scan,
      /applyScanAnswerRef\.current\?\.\(assetId, \{ kind: "failed", gone \}\);/
    );
    assert.match(
      scan,
      /setSelectedItem\(\(prev\) => \(prev \? apply\(prev\) : prev\)\);/
    );
    assert.match(
      scan,
      /const lines = scannerLineCounts\(expectedAssetIdsRef\.current, next\);\s*setExpectedTotal\(lines\.expected\);\s*setFoundCount\(lines\.located\);\s*setUnexpectedCount\(lines\.unexpected\);/
    );
    assert.match(scan, /toast\.type === "short" && styles\.toastShortText/);
    assert.match(
      scan,
      /color=\{toast\.type === "short" \? "#1C1917" : "#fff"\}/
    );
    assert.doesNotMatch(scan, /uncounted/);
    // Sync answers go through applyScanAnswerRef only.
    assert.doesNotMatch(scan, /setScannedItemsRef|setSelectedItemRef/);
    assert.match(scan, /foundCount=\{liveResult\.found\}/);
    const header = scan.slice(scan.indexOf("<ProgressHeader"));
    const headerProps = header.slice(0, header.indexOf("/>"));
    assert.match(headerProps, /countedShort=\{liveResult\.countedShort\}/);
    assert.match(headerProps, /notCounted=\{liveResult\.notCounted\}/);
    assert.match(scan, /scanFeedback\(\s*newFound,\s*newItem,/);
    assert.match(scan, /announce\(announcement\)/);
    assert.match(
      scan,
      /scanToastSubtitle\(\{ count, fullyFound, expectedTotal \}\)/
    );
    assert.match(scan, /scannedPercent\(foundCount, expectedTotal\)/);
    const sheet = scan.slice(scan.indexOf("<CompleteAuditSheet"));
    const sheetProps = sheet.slice(0, sheet.indexOf("/>"));
    assert.match(sheetProps, /countedShort=\{liveResult\.countedShort\}/);
    assert.match(sheetProps, /notCounted=\{liveResult\.notCounted\}/);
  });

  it("the scanner takes expected and located from one source, at the start and after Resume", () => {
    const init = source("hooks", "use-audit-init.ts");
    assert.match(
      init,
      /const lines = scannerLineCounts\(expectedIds, restoredItems\);/
    );
    assert.match(init, /setExpectedTotal\(lines\.expected\);/);
    assert.match(init, /setFoundCount\(lines\.located\);/);
    assert.match(
      init,
      /const resumedLines = scannerLineCounts\(expectedIds, merged\);/
    );
    assert.match(
      init,
      /setExpectedTotal\(resumedLines\.expected\);\s*setFoundCount\(resumedLines\.located\);/
    );
    assert.match(init, /setUnexpectedCount\(lines\.unexpected\);/);
    // A queued count of a saved row left out rebuilds it from the draft row,
    // keeping its name and evidence.
    assert.match(
      init,
      /const draftRow = persisted\.scannedItems\.find\(\s*\(row\) => row\.assetId === e\.assetId\s*\);/
    );
    // Resume offers back only draft rows that never reached the server.
    assert.match(
      init,
      /const recoveredItems = unsyncedDraftRows\(\s*persisted\.scannedItems,\s*serverScannedIds\s*\);/
    );
    assert.match(init, /setUnexpectedCount\(resumedLines\.unexpected\);/);
    assert.doesNotMatch(init, /\(prev\) => prev \+/);
    assert.doesNotMatch(init, /auditSummaryFigures/);
  });

  it("the progress bar divides by the expected total it was just counted with", () => {
    // The expected total is state: the next render brings it, so a bar
    // animated from the last rendered total lags a recount that changed it.
    const scan = source("app", "(tabs)", "audits", "scan.tsx");
    const init = source("hooks", "use-audit-init.ts");
    assert.match(scan, /animateProgress\(lines\.located, lines\.expected\);/);
    assert.match(
      scan,
      /animateProgress\(linesLeft\.located, linesLeft\.expected\);/
    );
    assert.match(
      init,
      /animateProgress\(resumedLines\.located, resumedLines\.expected\);/
    );
    assert.match(
      scan,
      /const total = expected \?\? expectedTotalRef\.current;/
    );
  });

  it("every scanner count of located lines comes from the one source", () => {
    const scan = source("app", "(tabs)", "audits", "scan.tsx");
    // The undo: from the rows left, queued and failed scans included.
    assert.match(
      scan,
      /const linesLeft = scannerLineCounts\(\s*expectedAssetIdsRef\.current,\s*remaining\s*\);\s*setExpectedTotal\(linesLeft\.expected\);\s*setFoundCount\(linesLeft\.located\);/
    );
    // A new scan: from the rows with it.
    assert.match(
      scan,
      /const newFound = scannerLineCounts\(\s*expectedAssetIdsRef\.current,\s*rowsWithScan\s*\)\.located;/
    );
    // No other write to the located counter in the scanner.
    // The scan, the undo and the save's answer: every write reads
    // scannerLineCounts.
    const writes = scan.match(/setFoundCount\(/g) ?? [];
    assert.equal(writes.length, 3);
    assert.doesNotMatch(scan, /data\.foundAssetCount/);
    // Unexpected the same way, after an undo and on a new unexpected scan.
    assert.match(scan, /setUnexpectedCount\(linesLeft\.unexpected\);/);
    assert.match(
      scan,
      /setUnexpectedCount\(\s*scannerLineCounts\(expectedAssetIdsRef\.current, rowsWithScan\)\s*\.unexpected\s*\);/
    );
    assert.equal((scan.match(/setUnexpectedCount\(/g) ?? []).length, 3);
    // The Scanned tab counts the rows the header counts.
    assert.match(
      scan,
      /scannedCount=\{scannedTabCount\(\s*expectedAssetIdsRef\.current,\s*scannedItems\s*\)\}/
    );
    // The rows a new scan counts from hold every earlier scan at once, not
    // only once React has run its list update.
    assert.match(
      scan,
      /scannedItemsRef\.current = rowsWithScan;\s*setScannedItems\(/
    );
    assert.doesNotMatch(scan, /data\.unexpectedAssetCount/);
    assert.doesNotMatch(scan, /\(prev\) => prev \+ 1/);
  });

  it("the Remaining tab says what it measures when nothing is left", () => {
    const remaining = source(
      "components",
      "audit",
      "remaining-assets-list.tsx"
    );
    assert.match(remaining, /All expected assets have been scanned\./);
    assert.doesNotMatch(remaining, /All expected assets found/);
  });

  it("the detail's count and percentage wrap on a small phone", () => {
    const detail = source("app", "(tabs)", "audits", "[id].tsx");
    const row = detail.slice(detail.indexOf("heroHeadRow: {"));
    assert.match(row.slice(0, row.indexOf("}")), /flexWrap: "wrap"/);
  });

  it("both Complete sheets print the consequence and the pools not found in full", () => {
    const sheet = source("components", "audit", "complete-audit-sheet.tsx");
    assert.match(
      sheet,
      /completeSheetLines\(\{ pendingCount, countedShort, notCounted \}\)/
    );
    assert.match(sheet, /\{lines\.consequence\}/);
    assert.match(sheet, /\{lines\.shortfall\}/);
  });

  it("a scanned row speaks its result, and the bars say scanned, not found", () => {
    const list = source("components", "audit", "scanned-items-list.tsx");
    assert.match(
      list,
      /accessibilityLabel=\{scannedRowSpokenLabel\(item, \{\s*countLabel,/
    );
    assert.match(list, /const mark = scannedRowMark\(item\);/);
    assert.match(list, /name=\{mark\.icon\}/);
    assert.match(list, /color=\{markColor\(mark, colors\)\}/);
    const modal = source("components", "audit", "evidence-modal.tsx");
    assert.match(modal, /name=\{scannedRowMark\(item\)\.icon\}/);
    assert.match(
      modal,
      /color=\{markColor\(scannedRowMark\(item\), colors\)\}/
    );
    const header = source("components", "audit", "progress-header.tsx");
    assert.match(
      header,
      /accessibilityLabel=\{`\$\{progressPercent\}% scanned`\}/
    );
    assert.match(header, /\{progressPercent\}% scanned\s*<\/Text>/);
    assert.match(header, /progressExtras\(countedShort, notCounted\)\.map/);
    assert.match(header, /flexWrap: "wrap"/);
    // The header follows text size up to iOS's largest standard size only.
    assert.match(header, /PROGRESS_HEADER_MAX_FONT_SCALE = 23 \/ 17;/);
    assert.equal(
      (
        header.match(
          /maxFontSizeMultiplier=\{PROGRESS_HEADER_MAX_FONT_SCALE\}/g
        ) ?? []
      ).length,
      4
    );
    assert.equal((header.match(/<Text\b/g) ?? []).length, 4);
    const detail = source("app", "(tabs)", "audits", "[id].tsx");
    assert.match(
      detail,
      /accessibilityLabel=\{`\$\{progressPercent\}% scanned`\}/
    );
  });
});
