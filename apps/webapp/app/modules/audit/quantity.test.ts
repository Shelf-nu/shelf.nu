/**
 * Tests for the audit unit-count helpers shared by the scan drawer, the
 * overview and the receipt.
 *
 * @see {@link file://./quantity.ts}
 */
import { describe, expect, it } from "vitest";
import {
  auditDrawerResult,
  describeDrawerUnits,
  auditLineCountsFromRows,
  auditResultLines,
  auditResultFigures,
  describeAuditCompletion,
  describeAuditUnits,
  expectedQuantityFor,
  auditRowHeading,
  auditUnitScope,
  withoutScopeCustodian,
  scopedExpectedUnits,
  summarizeAudit,
  totalAuditUnits,
} from "./quantity";

describe("expectedQuantityFor", () => {
  it("snapshots the stock of a quantity-tracked asset", () => {
    expect(
      expectedQuantityFor({ type: "QUANTITY_TRACKED", quantity: 14 })
    ).toBe(14);
  });

  it("treats an unset stock on a quantity-tracked asset as zero", () => {
    expect(
      expectedQuantityFor({ type: "QUANTITY_TRACKED", quantity: null })
    ).toBe(0);
  });

  it("gives an individual asset no snapshot", () => {
    expect(expectedQuantityFor({ type: "INDIVIDUAL", quantity: null })).toBe(
      null
    );
  });
});

describe("totalAuditUnits", () => {
  it("returns null when the audit holds no quantity rows", () => {
    expect(
      totalAuditUnits(
        [{ expected: true, expectedQuantity: null, foundQuantity: null }],
        { isAuditCompleted: true }
      )
    ).toBeNull();
  });

  it("sums expected rows and counts the uncounted ones", () => {
    expect(
      totalAuditUnits(
        [
          { expected: true, expectedQuantity: 14, foundQuantity: 8 },
          { expected: true, expectedQuantity: 6, foundQuantity: null },
          { expected: true, expectedQuantity: null, foundQuantity: null },
        ],
        { isAuditCompleted: true }
      )
    ).toEqual({
      quantityRows: 2,
      expectedUnits: 20,
      foundUnits: 8,
      shortUnits: 6,
      uncountedRows: 1,
      unexpectedRows: 0,
      unexpectedUnits: 0,
      unexpectedUncountedRows: 0,
    });
  });

  it("totals units the audit never expected apart from the comparison", () => {
    expect(
      totalAuditUnits(
        [
          { expected: true, expectedQuantity: 14, foundQuantity: 14 },
          { expected: false, expectedQuantity: 5, foundQuantity: 5 },
        ],
        { isAuditCompleted: true }
      )
    ).toEqual({
      quantityRows: 1,
      expectedUnits: 14,
      foundUnits: 14,
      shortUnits: 0,
      uncountedRows: 0,
      unexpectedRows: 1,
      unexpectedUnits: 5,
      unexpectedUncountedRows: 0,
    });
  });

  it("reports an audit whose only pool was not on the list", () => {
    expect(
      totalAuditUnits(
        [{ expected: false, expectedQuantity: 0, foundQuantity: 5 }],
        { isAuditCompleted: true }
      )
    ).toMatchObject({ quantityRows: 0, unexpectedRows: 1, unexpectedUnits: 5 });
  });

  it("leaves a MISSING row without a count uncounted while the audit is open", () => {
    expect(
      totalAuditUnits(
        [
          {
            expected: true,
            status: "MISSING",
            expectedQuantity: 14,
            foundQuantity: null,
          },
        ],
        { isAuditCompleted: false }
      )
    ).toMatchObject({ foundUnits: 0, shortUnits: 0, uncountedRows: 1 });
  });

  it("counts a MISSING row as zero found, not as uncounted", () => {
    expect(
      totalAuditUnits(
        [
          {
            expected: true,
            status: "MISSING",
            expectedQuantity: 14,
            foundQuantity: null,
          },
          {
            expected: true,
            status: "FOUND",
            expectedQuantity: 14,
            foundQuantity: 8,
          },
        ],
        { isAuditCompleted: true }
      )
    ).toEqual({
      quantityRows: 2,
      expectedUnits: 28,
      foundUnits: 8,
      shortUnits: 20,
      uncountedRows: 0,
      unexpectedRows: 0,
      unexpectedUnits: 0,
      unexpectedUncountedRows: 0,
    });
  });
});

describe("describeAuditUnits", () => {
  it("words the totals, naming rows without a count", () => {
    expect(
      describeAuditUnits({
        quantityRows: 2,
        expectedUnits: 20,
        foundUnits: 8,
        shortUnits: 6,
        uncountedRows: 1,
        unexpectedRows: 0,
        unexpectedUnits: 0,
        unexpectedUncountedRows: 0,
      })
    ).toBe("Units: 8 of 20 found, 6 short, 1 asset without a count.");
  });

  it("names the units short of what was expected", () => {
    expect(
      describeAuditUnits({
        quantityRows: 1,
        expectedUnits: 14,
        foundUnits: 8,
        shortUnits: 6,
        uncountedRows: 0,
        unexpectedRows: 0,
        unexpectedUnits: 0,
        unexpectedUncountedRows: 0,
      })
    ).toBe("Units: 8 of 14 found, 6 short.");
  });

  it("adds units found on assets not on the list", () => {
    expect(
      describeAuditUnits({
        quantityRows: 1,
        expectedUnits: 4,
        foundUnits: 6,
        shortUnits: 0,
        uncountedRows: 0,
        unexpectedRows: 1,
        unexpectedUnits: 3,
        unexpectedUncountedRows: 0,
      })
    ).toBe(
      "Units: 6 of 4 found; 3 more on 1 quantity-tracked asset not on the list."
    );
  });

  it("words an audit whose only counted pool was not on the list", () => {
    expect(
      describeAuditUnits({
        quantityRows: 0,
        expectedUnits: 0,
        foundUnits: 0,
        shortUnits: 0,
        uncountedRows: 0,
        unexpectedRows: 1,
        unexpectedUnits: 5,
        unexpectedUncountedRows: 0,
      })
    ).toBe("Units: 5 counted on 1 quantity-tracked asset not on the list.");
  });
});

describe("unlisted pools without a count", () => {
  it("counts them as not counted, not as zero units", () => {
    const totals = totalAuditUnits(
      [{ expected: false, expectedQuantity: 14, foundQuantity: null }],
      { isAuditCompleted: true }
    );
    expect(totals).toMatchObject({
      unexpectedRows: 1,
      unexpectedUnits: 0,
      unexpectedUncountedRows: 1,
    });
    expect(describeAuditUnits(totals!)).toBe(
      "Units: 0 counted on 1 quantity-tracked asset not on the list, 1 asset without a count."
    );
  });
});

describe("auditUnitScope", () => {
  it("reads the locations of a location audit", () => {
    expect(auditUnitScope({ locationIds: ["a", "b"] })).toEqual({
      kind: "locations",
      locationIds: ["a", "b"],
    });
  });

  it("reads the kits of a kit audit", () => {
    expect(auditUnitScope({ kitIds: ["k1"] })).toEqual({
      kind: "kits",
      kitIds: ["k1"],
    });
  });

  it("reads the person of a custody audit", () => {
    expect(auditUnitScope({ custodianUserId: "user-7" })).toEqual({
      kind: "custodian",
      custodianUserId: "user-7",
    });
  });

  it("returns null for an audit that counts whole pools", () => {
    expect(auditUnitScope(null)).toBeNull();
    expect(auditUnitScope({ contextType: "KIT" })).toBeNull();
    expect(auditUnitScope({ locationIds: [] })).toBeNull();
  });
});

describe("withoutScopeCustodian", () => {
  it("leaves out the person a custody audit covers and keeps the rest", () => {
    const stored = {
      id: "audit-1",
      scopeMeta: { contextType: "user", custodianUserId: "user-7" },
    };

    expect(withoutScopeCustodian(stored)).toEqual({
      id: "audit-1",
      scopeMeta: { contextType: "user" },
    });
    // The stored row still counts by its person on the server.
    expect(stored.scopeMeta.custodianUserId).toBe("user-7");
  });

  it.each([[{ locationIds: ["a"] }], [{ kitIds: ["k1"] }], [null]])(
    "sends a scope that names no person as stored: %j",
    (scopeMeta) => {
      expect(withoutScopeCustodian({ id: "audit-1", scopeMeta })).toEqual({
        id: "audit-1",
        scopeMeta,
      });
    }
  );
});

describe("scopedExpectedUnits", () => {
  it("expects the units in scope", () => {
    expect(scopedExpectedUnits(4, 14)).toBe(4);
  });

  it("never expects more than the pool", () => {
    expect(scopedExpectedUnits(18, 14)).toBe(14);
  });

  it("expects the whole pool when none are in scope", () => {
    expect(scopedExpectedUnits(0, 14)).toBe(14);
  });
});

describe("auditRowHeading", () => {
  it("prefixes a counted expected row", () => {
    expect(
      auditRowHeading("8 of 14 pcs", { status: "FOUND", foundQuantity: 8 })
    ).toBe("Counted: 8 of 14 pcs • Notes and images");
  });

  it("shows the label alone for an uncounted row", () => {
    expect(
      auditRowHeading("Not counted", { status: "FOUND", foundQuantity: null })
    ).toBe("Not counted • Notes and images");
  });

  it("does not repeat 'counted' on an unexpected row", () => {
    expect(
      auditRowHeading("8 pcs counted", {
        status: "UNEXPECTED",
        foundQuantity: 8,
      })
    ).toBe("8 pcs counted • Notes and images");
  });

  it("has no count for an individual asset", () => {
    expect(
      auditRowHeading(null, { status: "FOUND", foundQuantity: null })
    ).toBe("Notes and images");
  });
});

/**
 * A location audit expecting one 2-unit pool. The auditor scanned it and
 * saved a count of 0, so the session counts the line as found.
 */
const POOL_COUNTED_ZERO = {
  isAuditCompleted: false,
  lines: { expected: 1, found: 1, missing: 0, unexpected: 0 },
  rows: [
    {
      expected: true,
      status: "FOUND",
      expectedQuantity: 2,
      foundQuantity: 0,
    },
  ],
};

describe("auditLineCountsFromRows", () => {
  it("counts expected, located, not located and unexpected rows", () => {
    expect(
      auditLineCountsFromRows([
        { expected: true, status: "FOUND" },
        { expected: true, status: "PENDING" },
        { expected: true, status: "MISSING" },
        { expected: false, status: "UNEXPECTED" },
      ])
    ).toEqual({ expected: 3, found: 1, missing: 2, unexpected: 1 });
  });
});

describe("auditDrawerResult", () => {
  /** A 14-unit pool the audit expects, as the drawer's count atom holds it. */
  const pool = (foundQuantity: number | null) => ({
    "pool-1": { expectedQuantity: 14, foundQuantity },
  });

  it("splits a pool scanned and counted short out of the found lines", () => {
    const result = auditDrawerResult({
      expectedAssets: [{ id: "pool-1", rowStatus: "FOUND" }, { id: "laptop" }],
      scans: [{ assetId: "pool-1" }, { assetId: "laptop" }],
      auditCounts: pool(8),
      isAuditCompleted: false,
    });

    expect(result).toMatchObject({
      expected: 2,
      located: 2,
      found: 1,
      countedShort: 1,
      notCounted: 0,
      missing: 0,
      unexpected: 0,
    });
    expect(result.units).toMatchObject({ foundUnits: 8, shortUnits: 6 });
  });

  it("locates a row another auditor saved as found only for the audit-wide result", () => {
    // Saved FOUND after this drawer loaded its scans: not scanned here.
    const args = {
      expectedAssets: [{ id: "pool-1", rowStatus: "FOUND" }],
      scans: [],
      auditCounts: pool(10),
      isAuditCompleted: false,
    };

    // The drawer's own progress: not scanned here, its count not shown.
    const local = auditDrawerResult(args);
    expect(local).toMatchObject({ expected: 1, located: 0, missing: 1 });
    expect(local.units).toMatchObject({ foundUnits: 0, uncountedRows: 1 });

    // What completing would record: counted short at 10 of 14, as on the
    // overview, not missing.
    const auditWide = auditDrawerResult({ ...args, auditWide: true });
    expect(auditWide).toMatchObject({
      expected: 1,
      located: 1,
      found: 0,
      countedShort: 1,
      missing: 0,
    });
    expect(auditWide.unitsAtCompletion).toMatchObject({
      foundUnits: 10,
      shortUnits: 4,
    });
  });

  it("ignores the stale count of a removed scan while the audit is open", () => {
    // Removing the scan left the row MISSING; the count atom still holds 8.
    const result = auditDrawerResult({
      expectedAssets: [{ id: "pool-1", rowStatus: "MISSING" }],
      scans: [],
      auditCounts: pool(8),
      isAuditCompleted: false,
    });

    expect(result).toMatchObject({ located: 0, countedShort: 0, missing: 1 });
    expect(result.units).toMatchObject({
      foundUnits: 0,
      shortUnits: 0,
      uncountedRows: 1,
    });
    expect(result.unitsAtCompletion).toMatchObject({
      foundUnits: 0,
      shortUnits: 14,
    });
  });

  it("totals a scanned pool not on the list apart, as unexpected", () => {
    const result = auditDrawerResult({
      expectedAssets: [],
      scans: [{ assetId: "pool-1" }],
      auditCounts: pool(5),
      isAuditCompleted: false,
    });

    expect(result).toMatchObject({ expected: 0, found: 0, unexpected: 1 });
    expect(result.units).toMatchObject({
      quantityRows: 0,
      unexpectedRows: 1,
      unexpectedUnits: 5,
    });
  });

  it("leaves a scanned asset deleted since out of every count, as its row is gone", () => {
    const result = auditDrawerResult({
      expectedAssets: [{ id: "laptop", rowStatus: "PENDING" }],
      scans: [{ assetId: "", assetDeleted: true }],
      auditCounts: {},
      isAuditCompleted: false,
    });

    expect(result).toMatchObject({
      expected: 1,
      located: 0,
      found: 0,
      missing: 1,
      unexpected: 0,
    });
  });
});

describe("summarizeAudit", () => {
  it("does not count a pool counted at zero as found", () => {
    const result = summarizeAudit(POOL_COUNTED_ZERO);

    expect(result).toMatchObject({
      expected: 1,
      located: 1,
      found: 0,
      countedShort: 1,
      notCounted: 0,
      missing: 0,
      unexpected: 0,
    });
    expect(result.units).toMatchObject({
      expectedUnits: 2,
      foundUnits: 0,
      shortUnits: 2,
    });
  });

  it("keeps a located pool with no count apart from one counted at zero", () => {
    const result = summarizeAudit({
      isAuditCompleted: true,
      lines: { expected: 1, found: 1, missing: 0, unexpected: 0 },
      rows: [
        {
          expected: true,
          status: "FOUND",
          expectedQuantity: 2,
          foundQuantity: null,
        },
      ],
    });

    expect(result).toMatchObject({ found: 0, countedShort: 0, notCounted: 1 });
    expect(result.units).toMatchObject({ shortUnits: 0, uncountedRows: 1 });
  });

  it("counts a pool counted at or above what was expected as found", () => {
    const result = summarizeAudit({
      isAuditCompleted: true,
      lines: { expected: 2, found: 2, missing: 0, unexpected: 0 },
      rows: [
        {
          expected: true,
          status: "FOUND",
          expectedQuantity: 2,
          foundQuantity: 2,
        },
        {
          expected: true,
          status: "FOUND",
          expectedQuantity: 3,
          foundQuantity: 5,
        },
      ],
    });

    expect(result).toMatchObject({ found: 2, countedShort: 0, notCounted: 0 });
    expect(result.units).toMatchObject({ shortUnits: 0 });
  });

  it("takes individual assets from the line counts alone", () => {
    expect(
      summarizeAudit({
        isAuditCompleted: true,
        lines: { expected: 3, found: 2, missing: 1, unexpected: 1 },
        rows: [],
      })
    ).toEqual({
      expected: 3,
      located: 2,
      found: 2,
      countedShort: 0,
      notCounted: 0,
      missing: 1,
      unexpected: 1,
      units: null,
      unitsAtCompletion: null,
      isAuditCompleted: true,
    });
  });

  it("counts every unit of a pool never found as short", () => {
    const result = summarizeAudit({
      isAuditCompleted: true,
      lines: { expected: 1, found: 0, missing: 1, unexpected: 0 },
      rows: [
        {
          expected: true,
          status: "MISSING",
          expectedQuantity: 4,
          foundQuantity: null,
        },
      ],
    });

    expect(result).toMatchObject({ found: 0, countedShort: 0, missing: 1 });
    expect(result.units).toMatchObject({ foundUnits: 0, shortUnits: 4 });
  });

  it("leaves a pool whose scan was removed uncounted while the audit is open", () => {
    // Removing a scan turns the expected row MISSING with no count while the
    // audit is still open; nobody has counted the pool yet.
    const result = summarizeAudit({
      lines: { expected: 1, found: 0, missing: 1, unexpected: 0 },
      rows: [
        {
          expected: true,
          status: "MISSING",
          expectedQuantity: 14,
          foundQuantity: null,
        },
      ],
      isAuditCompleted: false,
    });

    expect(result.units).toMatchObject({
      foundUnits: 0,
      shortUnits: 0,
      uncountedRows: 1,
    });
    expect(result.unitsAtCompletion).toMatchObject({
      foundUnits: 0,
      shortUnits: 14,
      uncountedRows: 0,
    });
  });

  it("leaves a pool that was not on the list out of the found lines", () => {
    const result = summarizeAudit({
      isAuditCompleted: true,
      lines: { expected: 0, found: 0, missing: 0, unexpected: 1 },
      rows: [
        {
          expected: false,
          status: "UNEXPECTED",
          expectedQuantity: 6,
          foundQuantity: 0,
        },
      ],
    });

    expect(result).toMatchObject({ found: 0, countedShort: 0, unexpected: 1 });
    expect(result.units).toMatchObject({ shortUnits: 0, unexpectedUnits: 0 });
  });
});

describe("describeAuditUnits, found and short", () => {
  it("names the units short", () => {
    expect(describeAuditUnits(summarizeAudit(POOL_COUNTED_ZERO).units!)).toBe(
      "Units: 0 of 2 found, 2 short."
    );
  });
});

describe("auditResultFigures", () => {
  it("adds Counted short beside Found when a pool was counted short", () => {
    expect(
      auditResultFigures(summarizeAudit(POOL_COUNTED_ZERO), {
        isAuditCompleted: true,
      }).map(({ label, value }) => [label, value])
    ).toEqual([
      ["Expected", 1],
      ["Found", 0],
      ["Counted short", 1],
      ["Missing", 0],
      ["Unexpected", 0],
    ]);
  });

  it("adds Not counted beside Found when a pool was located without a count", () => {
    expect(
      auditResultFigures(
        summarizeAudit({
          isAuditCompleted: true,
          lines: { expected: 1, found: 1, missing: 0, unexpected: 0 },
          rows: [
            {
              expected: true,
              status: "FOUND",
              expectedQuantity: 2,
              foundQuantity: null,
            },
          ],
        }),
        { isAuditCompleted: true }
      ).map(({ label, value }) => [label, value])
    ).toEqual([
      ["Expected", 1],
      ["Found", 0],
      ["Not counted", 1],
      ["Missing", 0],
      ["Unexpected", 0],
    ]);
  });

  it("keeps the four figures when nothing was short", () => {
    expect(
      auditResultFigures(
        summarizeAudit({
          isAuditCompleted: true,
          lines: { expected: 3, found: 1, missing: 2, unexpected: 0 },
          rows: [],
        }),
        { isAuditCompleted: false }
      ).map(({ label, value }) => [label, value])
    ).toEqual([
      ["Expected", 3],
      ["Found", 1],
      ["Not scanned", 2],
      ["Unexpected", 0],
    ]);
  });
});

describe("describeAuditCompletion", () => {
  it("does not claim every asset was found when a pool was counted short", () => {
    expect(describeAuditCompletion(summarizeAudit(POOL_COUNTED_ZERO))).toBe(
      "Audit completed. Found **0/1** expected assets (**0%**), **1** counted short, **0** missing, **0** unexpected. Units: 0 of 2 found, 2 short."
    );
  });

  it("words an audit of individual assets without a units line", () => {
    expect(
      describeAuditCompletion(
        summarizeAudit({
          isAuditCompleted: true,
          lines: { expected: 30, found: 27, missing: 3, unexpected: 2 },
          rows: [],
        })
      )
    ).toBe(
      "Audit completed. Found **27/30** expected assets (**90%**), **3** missing, **2** unexpected."
    );
  });

  it("never rounds a shortfall up to 100%", () => {
    expect(
      describeAuditCompletion(
        summarizeAudit({
          isAuditCompleted: true,
          lines: { expected: 200, found: 199, missing: 1, unexpected: 0 },
          rows: [],
        })
      )
    ).toContain("(**99%**)");
  });

  it("rounds to the nearest percent, as the audit's other percentages do", () => {
    expect(
      describeAuditCompletion(
        summarizeAudit({
          isAuditCompleted: true,
          lines: { expected: 3, found: 2, missing: 1, unexpected: 0 },
          rows: [],
        })
      )
    ).toContain("(**67%**)");
  });

  it("keeps an exact share exact", () => {
    // why: (29 / 50) * 100 is 57.99999999999999 in floating point.
    expect(
      describeAuditCompletion(
        summarizeAudit({
          isAuditCompleted: true,
          lines: { expected: 50, found: 29, missing: 21, unexpected: 0 },
          rows: [],
        })
      )
    ).toContain("(**58%**)");
  });
});

describe("describeDrawerUnits", () => {
  it("names a row not on the list without a count instead of reading it as 0", () => {
    const onlyUncounted = totalAuditUnits(
      [{ expected: false, expectedQuantity: 5, foundQuantity: null }],
      { isAuditCompleted: false }
    )!;
    expect(describeDrawerUnits(onlyUncounted)).toBe(
      "Units counted: 1 not on the list without a count"
    );

    const both = totalAuditUnits(
      [
        { expected: false, expectedQuantity: 5, foundQuantity: 3 },
        { expected: false, expectedQuantity: 2, foundQuantity: null },
      ],
      { isAuditCompleted: false }
    )!;
    expect(describeDrawerUnits(both)).toBe(
      "Units counted: 3 not on the list • 1 not on the list without a count"
    );
  });

  it("shows a shortfall that a row counted over hides in the total", () => {
    // Two 2-unit pools counted at 0 and 4: 4 of 4 in total, 2 short.
    const totals = totalAuditUnits(
      [
        {
          expected: true,
          status: "FOUND",
          expectedQuantity: 2,
          foundQuantity: 0,
        },
        {
          expected: true,
          status: "FOUND",
          expectedQuantity: 2,
          foundQuantity: 4,
        },
      ],
      { isAuditCompleted: false }
    )!;

    expect(describeDrawerUnits(totals)).toBe("Units counted: 4/4 • 2 short");
  });

  it("names rows without a count and units not on the list", () => {
    const totals = totalAuditUnits(
      [
        {
          expected: true,
          status: "PENDING",
          expectedQuantity: 6,
          foundQuantity: null,
        },
        {
          expected: false,
          status: "UNEXPECTED",
          expectedQuantity: 5,
          foundQuantity: 5,
        },
      ],
      { isAuditCompleted: false }
    )!;

    expect(describeDrawerUnits(totals)).toBe(
      "Units counted: 0/6 • 1 without a count • 5 not on the list"
    );
  });

  it("words an audit whose only pool was not on the list", () => {
    const totals = totalAuditUnits(
      [{ expected: false, expectedQuantity: 5, foundQuantity: 3 }],
      { isAuditCompleted: false }
    )!;

    expect(describeDrawerUnits(totals)).toBe(
      "Units counted: 3 not on the list"
    );
  });
});

describe("auditResultLines", () => {
  const counters = {
    expectedAssetCount: 3,
    foundAssetCount: 2,
    missingAssetCount: 1,
    unexpectedAssetCount: 0,
  };
  const found = { expected: true, status: "FOUND" };

  it("counts an open audit's rows", () => {
    expect(
      auditResultLines({
        session: { ...counters, completedAt: null },
        rows: [found],
      })
    ).toEqual({ expected: 1, found: 1, missing: 0, unexpected: 0 });
  });

  it("keeps a completed audit's counters when rows are gone", () => {
    expect(
      auditResultLines({
        session: { ...counters, completedAt: new Date("2026-12-01") },
        rows: [found],
      })
    ).toEqual({ expected: 3, found: 2, missing: 1, unexpected: 0 });
  });

  it("reads a located pool deleted after completion as found, having no row to say it was short", () => {
    // Completed with two located pools, one counted short; the short pool's
    // asset was deleted since, so only the full one's row is left.
    const rows = [{ ...found, expectedQuantity: 2, foundQuantity: 2 }];
    const result = summarizeAudit({
      lines: auditResultLines({
        session: {
          expectedAssetCount: 2,
          foundAssetCount: 2,
          missingAssetCount: 0,
          unexpectedAssetCount: 0,
          completedAt: new Date("2026-12-01"),
        },
        rows,
      }),
      rows,
      isAuditCompleted: true,
    });
    expect(result).toMatchObject({ expected: 2, found: 2, countedShort: 0 });
  });
});
