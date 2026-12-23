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

  it("reads the counters, every located line as found, on a server without it", () => {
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
    assert.match(detail, /const figures = auditSummaryFigures\(audit\)/);
    assert.match(detail, /\{figures\.found\}/);
    assert.match(detail, /of \{figures\.expected\} found/);
    assert.match(detail, /const notFoundCount = figures\.missing;/);
    assert.match(detail, /figures\.located \/ figures\.expected/);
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
    assert.match(scan, /\$\{fullyFound\}\/\$\{expectedTotal\}/);
    const sheet = scan.slice(scan.indexOf("<CompleteAuditSheet"));
    const sheetProps = sheet.slice(0, sheet.indexOf("/>"));
    assert.match(sheetProps, /countedShort=\{liveResult\.countedShort\}/);
    assert.match(sheetProps, /notCounted=\{liveResult\.notCounted\}/);
  });

  it("a scanned row speaks its result, and the bars say scanned, not found", () => {
    const list = source("components", "audit", "scanned-items-list.tsx");
    assert.match(list, /auditRowResultLabel\(resultKey\)/);
    const header = source("components", "audit", "progress-header.tsx");
    assert.match(
      header,
      /accessibilityLabel=\{`\$\{progressPercent\}% scanned`\}/
    );
    const detail = source("app", "(tabs)", "audits", "[id].tsx");
    assert.match(
      detail,
      /accessibilityLabel=\{`\$\{progressPercent\}% scanned`\}/
    );
  });
});
