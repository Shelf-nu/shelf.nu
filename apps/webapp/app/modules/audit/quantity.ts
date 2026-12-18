/**
 * Unit counts on audit rows.
 *
 * An audit row (`AuditAsset`) of a QUANTITY_TRACKED asset carries two numbers:
 * `expectedQuantity`, snapshotted when the row is created, and
 * `foundQuantity`, what the auditor counted. The snapshot is the units in the
 * audit's scope (see `AuditUnitScope`): placed at the audited locations, held
 * in the audited kits, or held by the audited person, never more than the
 * pool. It is the whole pool (`Asset.quantity`) when none of the pool is in
 * scope or the audit has no scope. Both are null on INDIVIDUAL assets, which
 * count as one.
 *
 * The row status keeps answering "was the pool located?" (FOUND / MISSING /
 * UNEXPECTED). A shortfall is not a status: a FOUND row with
 * `foundQuantity < expectedQuantity` is a pool that was located with units
 * short, and surfaces read the gap from these two numbers.
 *
 * The session's line counts (`foundAssetCount` and the rest) answer the same
 * row question, so a pool counted short is a found line there. Every surface
 * that reports an audit's result (the scan drawer, the Complete Audit dialog,
 * the overview, the receipt, the completion note and the completion email)
 * reads it through {@link summarizeAudit}, which splits the found lines into
 * fully found, counted short and not counted.
 *
 * Pure module (no server imports) so the web components, the PDF and the
 * server share one wording.
 */

import type { AssetType } from "@prisma/client";
import {
  AUDIT_ASSET_STATUS_LABELS,
  auditAssetStatusLabel,
} from "@shelf/labels";
import { MAX_AUDIT_COUNT } from "@shelf/quantity-control";
import { isQuantityTracked } from "~/modules/asset/utils";

/**
 * Largest count the server stores for one row: the Postgres INTEGER ceiling,
 * shared with the phone (`MAX_AUDIT_COUNT` in `@shelf/quantity-control`).
 * `Asset.quantity` has no lower cap, so a smaller bound would refuse a full
 * count of a large pool.
 */
export const MAX_AUDIT_FOUND_QUANTITY = MAX_AUDIT_COUNT;

/**
 * The expected-units snapshot for a new audit row.
 *
 * @param asset - the asset being added to the audit
 * @returns `Asset.quantity` (0 when unset) for a quantity-tracked asset, null
 *   for an individual one
 */
export function expectedQuantityFor(asset: {
  type: AssetType | null | undefined;
  quantity: number | null | undefined;
}): number | null {
  if (!isQuantityTracked(asset)) return null;
  return asset.quantity ?? 0;
}

/**
 * Where an audit counts the units of a quantity-tracked asset: the units
 * placed at some locations, held in some kits, or held by one person. An
 * audit of a selection of assets or of the index has no such scope and counts
 * the whole pool.
 */
export type AuditUnitScope =
  | { kind: "locations"; locationIds: string[] }
  | { kind: "kits"; kitIds: string[] }
  | { kind: "custodian"; custodianUserId: string };

/** The non-empty string ids of a stored list, or null. */
function storedIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.filter((id): id is string => typeof id === "string");
  return ids.length > 0 ? ids : null;
}

/**
 * The unit scope an audit stored in its `scopeMeta` when it started:
 * `locationIds` for an audit of locations (child locations included when
 * chosen), `kitIds` for an audit of kits, `custodianUserId` for an audit of a
 * person's custody.
 *
 * @returns the scope, or null when the audit counts whole pools
 */
export function auditUnitScope(scopeMeta: unknown): AuditUnitScope | null {
  if (!scopeMeta || typeof scopeMeta !== "object") return null;
  const meta = scopeMeta as {
    locationIds?: unknown;
    kitIds?: unknown;
    custodianUserId?: unknown;
  };
  const locationIds = storedIds(meta.locationIds);
  if (locationIds) return { kind: "locations", locationIds };
  const kitIds = storedIds(meta.kitIds);
  if (kitIds) return { kind: "kits", kitIds };
  if (typeof meta.custodianUserId === "string" && meta.custodianUserId) {
    return { kind: "custodian", custodianUserId: meta.custodianUserId };
  }
  return null;
}

/**
 * The expected units of a pool in a scoped audit: the units in scope, never
 * more than the pool, or the whole pool when none are in scope (a pool added
 * by hand, or scanned without being on the list, is expected in full rather
 * than at 0).
 *
 * @param scopedUnits - units of the pool inside the audit's scope
 * @param pool - `Asset.quantity`
 */
export function scopedExpectedUnits(scopedUnits: number, pool: number): number {
  return scopedUnits > 0 ? Math.min(scopedUnits, pool) : pool;
}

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
   * Units below expectation, row by row, over expected rows that have a count
   * or are MISSING. A row counted above expectation does not offset another
   * row's shortfall, and a row not counted yet adds nothing.
   */
  shortUnits: number;
  /** Expected quantity rows still without a count (not scanned yet, or scanned by a build that did not ask). */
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
 * with anything. A MISSING row (the audit completed without it) counts as
 * zero found, not as uncounted.
 *
 * @param rows - every row of the audit, with its `expected` flag and status
 * @returns the totals, or null when the audit holds no quantity rows (surfaces
 *   then show nothing extra)
 */
export function totalAuditUnits(
  rows: ReadonlyArray<
    AuditRowQuantity & { expected: boolean; status?: string | null }
  >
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
    } else if (row.status === "MISSING") {
      totals.shortUnits += expectedUnits;
    } else {
      totals.uncountedRows += 1;
    }
  }

  return totals.quantityRows + totals.unexpectedRows > 0 ? totals : null;
}

/** "1 quantity-tracked asset" / "2 quantity-tracked assets". */
function quantityAssets(count: number): string {
  return `${count} quantity-tracked ${count === 1 ? "asset" : "assets"}`;
}

/** "1 asset" / "2 assets". */
function assets(count: number): string {
  return `${count} ${count === 1 ? "asset" : "assets"}`;
}

/**
 * The units line under an audit's statistics, e.g. "Units: 8 of 14 found, 6
 * short, 1 asset not counted; 5 more on 1 quantity-tracked asset not on the
 * list." One wording for every surface that reports an audit's result.
 */
export function describeAuditUnits(totals: AuditUnitTotals): string {
  const unexpectedUncounted =
    totals.unexpectedUncountedRows > 0
      ? `, ${assets(totals.unexpectedUncountedRows)} not counted`
      : "";
  const unexpected = `${totals.unexpectedUnits} ${
    totals.quantityRows > 0 ? "more" : "counted"
  } on ${quantityAssets(
    totals.unexpectedRows
  )} not on the list${unexpectedUncounted}`;
  if (totals.quantityRows === 0) {
    return `Units: ${unexpected}.`;
  }
  const short = totals.shortUnits > 0 ? `, ${totals.shortUnits} short` : "";
  const uncounted =
    totals.uncountedRows > 0
      ? `, ${assets(totals.uncountedRows)} not counted`
      : "";
  const extra = totals.unexpectedRows > 0 ? `; ${unexpected}` : "";
  return `Units: ${totals.foundUnits} of ${totals.expectedUnits} found${short}${uncounted}${extra}.`;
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
   * still PENDING turn MISSING, so their units read as short instead of not
   * counted. The Complete Audit dialog shows these.
   */
  unitsAtCompletion: AuditUnitTotals | null;
};

/**
 * An audit's line counts from its rows, so they and the split of the located
 * lines come from one read. Mirrors how the session's counters are kept: an
 * expected row is located when FOUND and not located otherwise (PENDING, or
 * MISSING after a removed scan or once complete), and a row the audit did not
 * expect is unexpected.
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
 * @returns the result every audit surface reports
 */
export function summarizeAudit({
  lines,
  rows,
}: {
  lines: AuditLineCounts;
  rows: ReadonlyArray<AuditResultRow>;
}): AuditResult {
  let countedShort = 0;
  let notCounted = 0;
  for (const row of rows) {
    if (!row.expected || row.status !== "FOUND" || !isQuantityAuditRow(row)) {
      continue;
    }
    if (row.foundQuantity === null || row.foundQuantity === undefined) {
      notCounted += 1;
    } else if (row.foundQuantity < (row.expectedQuantity ?? 0)) {
      countedShort += 1;
    }
  }

  return {
    expected: lines.expected,
    located: lines.found,
    found: Math.max(0, lines.found - countedShort - notCounted),
    countedShort,
    notCounted,
    missing: lines.missing,
    unexpected: lines.unexpected,
    units: totalAuditUnits(rows),
    unitsAtCompletion: totalAuditUnits(
      rows.map((row) =>
        row.expected && row.status === "PENDING"
          ? { ...row, status: "MISSING" }
          : row
      )
    ),
  };
}

/** Labels an audit's result adds to the asset status labels. */
export const AUDIT_RESULT_LABELS = {
  countedShort: "Counted short",
  notCounted: "Not counted",
} as const;

/** One figure of an audit's statistics, such as "Found 3". */
export type AuditResultFigure = {
  key:
    | "expected"
    | "found"
    | "countedShort"
    | "notCounted"
    | "missing"
    | "unexpected";
  label: string;
  value: number;
};

/**
 * The statistics of an audit, in display order: Expected, Found, then
 * Counted short and Not counted when they are above 0, then Missing (or "Not
 * scanned" while the audit is open) and Unexpected.
 *
 * @param result - from {@link summarizeAudit}
 * @param options.isAuditCompleted - whether unlocated lines are missing yet
 */
export function auditResultFigures(
  result: AuditResult,
  { isAuditCompleted }: { isAuditCompleted: boolean }
): AuditResultFigure[] {
  const figures: AuditResultFigure[] = [
    { key: "expected", label: "Expected", value: result.expected },
    {
      key: "found",
      label: AUDIT_ASSET_STATUS_LABELS.FOUND,
      value: result.found,
    },
  ];
  if (result.countedShort > 0) {
    figures.push({
      key: "countedShort",
      label: AUDIT_RESULT_LABELS.countedShort,
      value: result.countedShort,
    });
  }
  if (result.notCounted > 0) {
    figures.push({
      key: "notCounted",
      label: AUDIT_RESULT_LABELS.notCounted,
      value: result.notCounted,
    });
  }
  figures.push(
    {
      key: "missing",
      label: auditAssetStatusLabel("PENDING", isAuditCompleted),
      value: result.missing,
    },
    {
      key: "unexpected",
      label: AUDIT_ASSET_STATUS_LABELS.UNEXPECTED,
      value: result.unexpected,
    }
  );
  return figures;
}

/**
 * The share of expected lines fully found, rounded down so a shortfall never
 * reads as 100%.
 */
function foundPercentage(result: AuditResult): number {
  return result.expected > 0
    ? Math.floor((result.found * 100) / result.expected)
    : 0;
}

/**
 * The opening of the note an audit's completion writes to its activity, in
 * Markdown: "Audit completed. Found **3/4** expected assets (**75%**), **1**
 * counted short, **0** missing, **0** unexpected. Units: 0 of 2 found, 2
 * short." Built from counts alone, so it carries no user text.
 */
export function describeAuditCompletion(result: AuditResult): string {
  const parts = [
    `Found **${result.found}/${
      result.expected
    }** expected assets (**${foundPercentage(result)}%**)`,
  ];
  if (result.countedShort > 0) {
    parts.push(`**${result.countedShort}** counted short`);
  }
  if (result.notCounted > 0) {
    parts.push(`**${result.notCounted}** not counted`);
  }
  parts.push(
    `**${result.missing}** missing`,
    `**${result.unexpected}** unexpected`
  );
  const units = result.units ? ` ${describeAuditUnits(result.units)}` : "";
  return `Audit completed. ${parts.join(", ")}.${units}`;
}

/**
 * The result block of the audit completion email, one line each: "Found: 3
 * of 4 expected assets", "Counted short: 1" and "Not counted: 1" when above
 * 0, "Missing: 0", "Unexpected: 0", and the units line when the audit holds
 * quantity-tracked rows. The plain-text and HTML emails print the same lines.
 */
export function auditResultEmailLines(result: AuditResult): string[] {
  const lines = [
    `Found: ${result.found} of ${result.expected} expected ${
      result.expected === 1 ? "asset" : "assets"
    }`,
  ];
  if (result.countedShort > 0) {
    lines.push(`${AUDIT_RESULT_LABELS.countedShort}: ${result.countedShort}`);
  }
  if (result.notCounted > 0) {
    lines.push(`${AUDIT_RESULT_LABELS.notCounted}: ${result.notCounted}`);
  }
  lines.push(
    `${AUDIT_ASSET_STATUS_LABELS.MISSING}: ${result.missing}`,
    `${AUDIT_ASSET_STATUS_LABELS.UNEXPECTED}: ${result.unexpected}`
  );
  if (result.units) lines.push(describeAuditUnits(result.units));
  return lines;
}

/**
 * The heading of an audit row's details panel, led by its count label:
 * "Counted: 8 of 14 pcs • Notes and images" for a counted expected row, the
 * label alone otherwise ("Not counted", "14 pcs expected", and "8 pcs counted"
 * for an unexpected row, whose label already says counted), and "Notes and
 * images" for an individual asset (no label).
 *
 * @param countLabel - `auditCountLabel` for the row, or null
 * @param row - the row's status and count
 */
export function auditRowHeading(
  countLabel: string | null,
  row: { status: string; foundQuantity: number | null }
): string {
  if (!countLabel) return "Notes and images";
  const prefix =
    row.foundQuantity !== null && row.status !== "UNEXPECTED"
      ? "Counted: "
      : "";
  return `${prefix}${countLabel} • Notes and images`;
}
