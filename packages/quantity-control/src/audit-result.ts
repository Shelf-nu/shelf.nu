/**
 * The result of an audit, shared by the webapp and the companion app.
 *
 * An audit row of a QUANTITY_TRACKED asset carries `expectedQuantity`, the
 * units snapshotted when the row is created, and `foundQuantity`, what the
 * auditor counted. Both are null on INDIVIDUAL assets, which count as one.
 * The row status answers "was the pool located?"; a shortfall is not a
 * status. {@link summarizeAudit} splits the located lines into fully found,
 * counted short and not counted, so every surface on either app that reports
 * an audit's result reads the same split from the same rule
 * ({@link locatedLineKind}).
 *
 * Wording stays with each app (`@shelf/labels` holds the shared labels); this
 * module only counts.
 *
 * @see apps/webapp/app/modules/audit/quantity.ts
 * @see apps/companion/lib/audit-result.ts
 */

/** The count fields a surface needs to describe one audit row. */
export type AuditRowQuantity = {
  expectedQuantity: number | null | undefined;
  foundQuantity: number | null | undefined;
};

/**
 * Whether the row belongs to a quantity-tracked asset.
 *
 * The snapshot is the marker: every row of a quantity-tracked asset gets an
 * `expectedQuantity` when it is created, individual rows never do.
 */
export function isQuantityAuditRow(row: AuditRowQuantity): boolean {
  return row.expectedQuantity !== null && row.expectedQuantity !== undefined;
}

/** Unit totals across an audit's quantity rows. */
export type AuditUnitTotals = {
  /** Expected rows of quantity-tracked assets. */
  quantityRows: number;
  /** Sum of `expectedQuantity` over expected rows. */
  expectedUnits: number;
  /** Sum of counted units over expected rows; a MISSING row adds 0. */
  foundUnits: number;
  /**
   * Units below expectation, row by row, over expected rows that have a count,
   * and over MISSING rows once the audit is completed. A row counted above
   * expectation does not offset another row's shortfall, and a row not counted
   * yet adds nothing.
   */
  shortUnits: number;
  /**
   * Expected quantity rows still without a count: not scanned yet, scanned by
   * a build that did not ask, or, while the audit is open, MISSING after a
   * removed scan.
   */
  uncountedRows: number;
  /** Rows of quantity-tracked assets the audit did not expect. */
  unexpectedRows: number;
  /** Units counted on those rows. */
  unexpectedUnits: number;
  /** Those rows still without a count (scanned by a build that did not ask). */
  unexpectedUncountedRows: number;
};

/**
 * Totals the unit counts of an audit's rows. Expected rows make the
 * expected-versus-found comparison; units counted on rows the audit never
 * expected are totalled apart, so they are reported without being compared
 * with anything.
 *
 * A MISSING row without a count reads by the audit's state. Once the audit is
 * completed it was never found, so all its units are short. While the audit is
 * open it is a row whose scan was removed (`removeAuditScan`), which nobody
 * has counted yet, so it is uncounted like a row not scanned.
 *
 * @param rows - every row of the audit, with its `expected` flag and status
 * @param options.isAuditCompleted - whether the audit is completed
 * @returns the totals, or null when the audit holds no quantity rows (surfaces
 *   then show nothing extra)
 */
export function totalAuditUnits(
  rows: ReadonlyArray<
    AuditRowQuantity & { expected: boolean; status?: string | null }
  >,
  { isAuditCompleted }: { isAuditCompleted: boolean }
): AuditUnitTotals | null {
  const totals: AuditUnitTotals = {
    quantityRows: 0,
    expectedUnits: 0,
    foundUnits: 0,
    shortUnits: 0,
    uncountedRows: 0,
    unexpectedRows: 0,
    unexpectedUnits: 0,
    unexpectedUncountedRows: 0,
  };

  for (const row of rows) {
    if (!isQuantityAuditRow(row)) continue;
    if (!row.expected) {
      totals.unexpectedRows += 1;
      if (row.foundQuantity === null || row.foundQuantity === undefined) {
        totals.unexpectedUncountedRows += 1;
      } else {
        totals.unexpectedUnits += row.foundQuantity;
      }
      continue;
    }
    const expectedUnits = row.expectedQuantity ?? 0;
    totals.quantityRows += 1;
    totals.expectedUnits += expectedUnits;
    if (row.foundQuantity !== null && row.foundQuantity !== undefined) {
      totals.foundUnits += row.foundQuantity;
      totals.shortUnits += Math.max(0, expectedUnits - row.foundQuantity);
    } else if (row.status === "MISSING" && isAuditCompleted) {
      totals.shortUnits += expectedUnits;
    } else {
      totals.uncountedRows += 1;
    }
  }

  return totals.quantityRows + totals.unexpectedRows > 0 ? totals : null;
}

/**
 * An audit's line counts as the session (or the live scan drawer) keeps them:
 * one line per asset row, a quantity-tracked pool included, whatever was
 * counted on it.
 */
export type AuditLineCounts = {
  /** Lines the audit expected. */
  expected: number;
  /** Expected lines located (scanned), at any count. */
  found: number;
  /** Expected lines not located: not scanned yet, or missing once complete. */
  missing: number;
  /** Lines scanned that the audit did not expect. */
  unexpected: number;
};

/** One audit row, as {@link summarizeAudit} reads it. */
export type AuditResultRow = AuditRowQuantity & {
  expected: boolean;
  /** `FOUND` marks an expected row as located; `MISSING` as never found. */
  status?: string | null;
};

/**
 * The result of an audit, telling lines from units. Every expected line is
 * exactly one of `found`, `countedShort`, `notCounted` or `missing`.
 */
export type AuditResult = {
  /** Lines the audit expected. */
  expected: number;
  /** Expected lines located, at any count: `found + countedShort + notCounted`. */
  located: number;
  /**
   * Expected lines fully found: individual assets located, and pools counted
   * at or above what was expected.
   */
  found: number;
  /** Pools located and counted below what was expected, a count of 0 included. */
  countedShort: number;
  /** Pools located without a count, which is not the same as a count of 0. */
  notCounted: number;
  /** Expected lines not located. */
  missing: number;
  /** Lines scanned that the audit did not expect. */
  unexpected: number;
  /** Unit totals, or null when the audit holds no quantity-tracked rows. */
  units: AuditUnitTotals | null;
  /**
   * {@link units} as completing the audit now would leave them: expected rows
   * without a count that are not located (PENDING, or MISSING after a removed
   * scan) read as missing, so their units are short instead of not counted.
   * The Complete Audit dialog shows these.
   */
  unitsAtCompletion: AuditUnitTotals | null;
  /**
   * Whether the audit was completed in the read this result comes from. A
   * surface labels the result with this (unlocated lines read Missing only
   * once completed), not with a session read at another moment.
   */
  isAuditCompleted: boolean;
};

/**
 * An audit's line counts from its rows, so they and the split of the located
 * lines come from one read. An expected row is located when FOUND and not
 * located otherwise (PENDING, or MISSING after a removed scan or once
 * complete), and a row the audit did not expect is unexpected.
 *
 * While the audit is open the rows are its record. Deleting an asset deletes
 * its row, so a deleted asset leaves every count, its scan included: the
 * overview, the drawer, the receipt and the lists the statistics open all
 * count the same rows. A completed audit's lines come from its counters
 * instead (`auditResultLines` in `apps/webapp/app/modules/audit/quantity.ts`).
 *
 * @param rows - every row of the audit
 * @returns the line counts
 */
export function auditLineCountsFromRows(
  rows: ReadonlyArray<Pick<AuditResultRow, "expected" | "status">>
): AuditLineCounts {
  const lines: AuditLineCounts = {
    expected: 0,
    found: 0,
    missing: 0,
    unexpected: 0,
  };
  for (const row of rows) {
    if (!row.expected) {
      lines.unexpected += 1;
      continue;
    }
    lines.expected += 1;
    if (row.status === "FOUND") lines.found += 1;
    else lines.missing += 1;
  }
  return lines;
}

/** How an expected line the audit located reads in its result. */
export type AuditLocatedLineKind = "found" | "countedShort" | "notCounted";

/**
 * How an expected, located (FOUND) row reads: an individual asset, or a pool
 * counted at or above what was expected, is found; a pool counted below it,
 * a count of 0 included, is counted short; a pool without a count is not
 * counted. {@link summarizeAudit} and the overview's list filters both read
 * this, so a figure and the list it opens hold the same rows.
 *
 * @param row - the row's counts; its status must already be FOUND
 */
export function locatedLineKind(row: AuditRowQuantity): AuditLocatedLineKind {
  if (!isQuantityAuditRow(row)) return "found";
  if (row.foundQuantity === null || row.foundQuantity === undefined) {
    return "notCounted";
  }
  return row.foundQuantity < (row.expectedQuantity ?? 0)
    ? "countedShort"
    : "found";
}

/**
 * The result of an audit from its line counts and its rows.
 *
 * The line counts come from wherever the surface already reads them (the
 * session's counters, or the drawer's live scan list); the rows split the
 * located lines. Only quantity-tracked rows matter to the split, so a caller
 * may pass those alone.
 *
 * @param args.lines - the audit's line counts
 * @param args.rows - the audit's rows, or at least its quantity-tracked rows
 * @param args.isAuditCompleted - whether the audit is completed, which decides
 *   how a MISSING row without a count reads (see {@link totalAuditUnits})
 * @returns the result every audit surface reports
 */
export function summarizeAudit({
  lines,
  rows,
  isAuditCompleted,
}: {
  lines: AuditLineCounts;
  rows: ReadonlyArray<AuditResultRow>;
  isAuditCompleted: boolean;
}): AuditResult {
  let countedShort = 0;
  let notCounted = 0;
  for (const row of rows) {
    if (!row.expected || row.status !== "FOUND") continue;
    const kind = locatedLineKind(row);
    if (kind === "countedShort") countedShort += 1;
    else if (kind === "notCounted") notCounted += 1;
  }

  return {
    expected: lines.expected,
    located: lines.found,
    found: Math.max(0, lines.found - countedShort - notCounted),
    countedShort,
    notCounted,
    missing: lines.missing,
    unexpected: lines.unexpected,
    units: totalAuditUnits(rows, { isAuditCompleted }),
    unitsAtCompletion: totalAuditUnits(
      rows.map((row) =>
        row.expected && row.status === "PENDING"
          ? { ...row, status: "MISSING" }
          : row
      ),
      { isAuditCompleted: true }
    ),
    isAuditCompleted,
  };
}
