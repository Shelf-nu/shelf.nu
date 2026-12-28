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

  it("starts the scanner from the rows, not counters that still count a deleted asset", () => {
    // An open audit expected two assets; one was scanned, then deleted. The
    // counters still count it; the server's result, from the rows, does not.
    const summary = auditSummaryFigures({
      expectedAssetCount: 2,
      foundAssetCount: 1,
      unexpectedAssetCount: 0,
      result: {
        expected: 1,
        located: 0,
        found: 0,
        countedShort: 0,
        notCounted: 0,
        missing: 1,
        unexpected: 0,
      },
    });
    assert.deepEqual(
      { expected: summary.expected, located: summary.located },
      { expected: 1, located: 0 }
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
    assert.match(scan, /scannedResult\(foundCount, scannedItems\)/);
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

  it("the scanner starts from the summary, as the detail does", () => {
    const init = source("hooks", "use-audit-init.ts");
    assert.match(
      init,
      /auditSummaryFigures\(\s*data\.audit,\s*auditRowsFromPayload\(data\.expectedAssets, data\.existingScans\)\s*\)/
    );
    assert.match(init, /setExpectedTotal\(summary\.expected\);/);
    assert.match(init, /setFoundCount\(summary\.located\);/);
    assert.match(init, /setUnexpectedCount\(summary\.unexpected\);/);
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
    assert.match(list, /auditRowResultLabel\(resultKey\)/);
    assert.match(
      list,
      /countLabelBeside\(auditRowResultLabel\(resultKey\), countLabel\)/
    );
    assert.match(
      list,
      /item\.isExpected && !isShort \? colors\.success : colors\.warning/
    );
    const header = source("components", "audit", "progress-header.tsx");
    assert.match(
      header,
      /accessibilityLabel=\{`\$\{progressPercent\}% scanned`\}/
    );
    assert.match(header, /\{progressPercent\}% scanned\s*<\/Text>/);
    assert.match(header, /progressExtras\(countedShort, notCounted\)\.map/);
    assert.match(header, /flexWrap: "wrap"/);
    const detail = source("app", "(tabs)", "audits", "[id].tsx");
    assert.match(
      detail,
      /accessibilityLabel=\{`\$\{progressPercent\}% scanned`\}/
    );
  });
});
