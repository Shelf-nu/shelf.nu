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
  AUDIT_RESULT_LABELS,
  auditAssetStatusLabel,
  isAuditCompleted as hasCompleted,
} from "@shelf/labels";
import {
  auditLineCountsFromRows,
  MAX_AUDIT_COUNT,
  summarizeAudit,
  type AuditLineCounts,
  type AuditResult,
  type AuditResultRow,
  type AuditRowQuantity,
  type AuditUnitTotals,
} from "@shelf/quantity-control";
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
 * An audit row as it may be sent to a client: its `scopeMeta` without the
 * person a custody audit covers. That id says whose custody is audited, which
 * the viewer may not be allowed to see, and only the server reads it (see
 * {@link auditUnitScope}). Pass every whole audit row through here before it
 * leaves a loader.
 *
 * @param audit - the audit row as stored
 * @returns the same row when it names no person, otherwise a copy without it
 */
export function withoutScopeCustodian<T extends { scopeMeta?: unknown }>(
  audit: T
): T {
  const { scopeMeta } = audit;
  if (
    !scopeMeta ||
    typeof scopeMeta !== "object" ||
    !("custodianUserId" in scopeMeta)
  ) {
    return audit;
  }
  const { custodianUserId: _custodianUserId, ...sentScope } = scopeMeta;
  return { ...audit, scopeMeta: sentScope };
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

export {
  auditLineCountsFromRows,
  isQuantityAuditRow,
  locatedLineKind,
  summarizeAudit,
  totalAuditUnits,
} from "@shelf/quantity-control";
export type {
  AuditLineCounts,
  AuditLocatedLineKind,
  AuditResult,
  AuditResultRow,
  AuditRowQuantity,
  AuditUnitTotals,
} from "@shelf/quantity-control";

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
 * short, 1 asset without a count; 5 more on 1 quantity-tracked asset not on the
 * list." One wording for every surface that reports an audit's result.
 */
export function describeAuditUnits(totals: AuditUnitTotals): string {
  const unexpectedUncounted =
    totals.unexpectedUncountedRows > 0
      ? `, ${assets(totals.unexpectedUncountedRows)} without a count`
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
      ? `, ${assets(totals.uncountedRows)} without a count`
      : "";
  const extra = totals.unexpectedRows > 0 ? `; ${unexpected}` : "";
  return `Units: ${totals.foundUnits} of ${totals.expectedUnits} found${short}${uncounted}${extra}.`;
}

/**
 * The units line under the scan drawer's title, shorter than
 * {@link describeAuditUnits}: "Units counted: 4/4 • 2 short • 1 without a
 * count • 5 not on the list • 1 not on the list without a count". The
 * shortfall is row by row, so it shows even when a row counted above
 * expectation brings the total up to what was expected.
 */
export function describeDrawerUnits(totals: AuditUnitTotals): string {
  const parts: string[] = [];
  if (totals.quantityRows > 0) {
    parts.push(`${totals.foundUnits}/${totals.expectedUnits}`);
  }
  if (totals.shortUnits > 0) parts.push(`${totals.shortUnits} short`);
  if (totals.uncountedRows > 0) {
    parts.push(`${totals.uncountedRows} without a count`);
  }
  // Rows not on the list: their counted units, and apart, the rows without a
  // count, so a missing count never reads as a counted 0.
  if (totals.unexpectedRows > totals.unexpectedUncountedRows) {
    parts.push(`${totals.unexpectedUnits} not on the list`);
  }
  if (totals.unexpectedUncountedRows > 0) {
    parts.push(
      `${totals.unexpectedUncountedRows} not on the list without a count`
    );
  }
  return `Units counted: ${parts.join(" • ")}`;
}

/** An audit session's stored line counters. */
export type AuditSessionCounters = {
  expectedAssetCount: number;
  foundAssetCount: number;
  missingAssetCount: number;
  unexpectedAssetCount: number;
};

/**
 * The line counts an audit's result reports.
 *
 * A completed audit keeps the lines it was completed with: its counters,
 * which completion writes from its result and which only a late scan moves
 * after that. Deleting an asset later deletes its row, but not its line. The
 * rows then only split the located lines (counted short, not counted) and
 * give the units. A located pool whose asset was deleted after completion has
 * no row left to say it was short, so it reads as found.
 *
 * An open audit counts its rows ({@link auditLineCountsFromRows}).
 *
 * @param args.session - the audit's completion state and counters, read in
 *   the same snapshot as `rows`
 * @param args.rows - every row of the audit
 * @returns the line counts
 */
export function auditResultLines({
  session,
  rows,
}: {
  session: (AuditSessionCounters & { completedAt: Date | null }) | null;
  rows: ReadonlyArray<Pick<AuditResultRow, "expected" | "status">>;
}): AuditLineCounts {
  if (session && hasCompleted(session)) {
    return {
      expected: session.expectedAssetCount,
      found: session.foundAssetCount,
      missing: session.missingAssetCount,
      unexpected: session.unexpectedAssetCount,
    };
  }
  return auditLineCountsFromRows(rows);
}

/** An expected asset in the scan drawer, with its row's saved status. */
export type AuditDrawerExpectedAsset = {
  id: string;
  /** The row's status when the drawer loaded: PENDING, FOUND or MISSING. */
  rowStatus?: string | null;
};

/** A scan in the scan drawer, saved or still being saved. */
export type AuditDrawerScan = {
  /** The scanned asset's id; empty once the asset is deleted. */
  assetId: string;
  /** True when the asset behind this scan has been deleted. */
  assetDeleted?: boolean;
};

/**
 * The scan drawer's result: its scans and expected list turned into audit
 * rows, then counted by the same rules as the audit's saved rows
 * ({@link auditLineCountsFromRows}, {@link summarizeAudit}), so the drawer
 * reads like the overview.
 *
 * - An expected asset scanned in the drawer is located, with its count.
 * - An expected asset saved FOUND that the drawer has no scan of (another
 *   auditor's scan, saved since the drawer loaded) is located only with
 *   `auditWide`: the drawer's progress counts its own scans, while completing
 *   the audit records every saved row.
 * - Any other expected asset is not located, and a count left on it from a
 *   removed scan is ignored.
 * - A scanned asset not on the list is unexpected, with its count.
 * - A scan whose asset was deleted counts nowhere: its row is gone, as on
 *   every other surface.
 *
 * @param args.expectedAssets - the audit's expected assets
 * @param args.scans - the drawer's scans
 * @param args.auditCounts - counts of the quantity-tracked assets, by asset id
 * @param args.isAuditCompleted - whether the audit is completed
 * @param args.auditWide - also locate rows saved FOUND elsewhere, for the
 *   Complete Audit dialog
 * @returns the result the drawer shows
 */
export function auditDrawerResult({
  expectedAssets,
  scans,
  auditCounts,
  isAuditCompleted,
  auditWide = false,
}: {
  expectedAssets: ReadonlyArray<AuditDrawerExpectedAsset>;
  scans: ReadonlyArray<AuditDrawerScan>;
  auditCounts: Readonly<Record<string, AuditRowQuantity | undefined>>;
  isAuditCompleted: boolean;
  auditWide?: boolean;
}): AuditResult {
  const expectedIds = new Set(expectedAssets.map((asset) => asset.id));
  const scannedIds = new Set(
    scans
      .filter((scan) => !scan.assetDeleted && scan.assetId)
      .map((scan) => scan.assetId)
  );

  const rows: AuditResultRow[] = [
    ...expectedAssets.map((asset) => {
      const located =
        scannedIds.has(asset.id) || (auditWide && asset.rowStatus === "FOUND");
      return {
        expected: true,
        status: located ? "FOUND" : notLocatedStatus(asset.rowStatus),
        expectedQuantity: auditCounts[asset.id]?.expectedQuantity ?? null,
        foundQuantity: located
          ? auditCounts[asset.id]?.foundQuantity ?? null
          : null,
      };
    }),
    ...[...scannedIds]
      .filter((assetId) => !expectedIds.has(assetId))
      .map((assetId) => ({
        expected: false,
        status: "UNEXPECTED",
        expectedQuantity: auditCounts[assetId]?.expectedQuantity ?? null,
        foundQuantity: auditCounts[assetId]?.foundQuantity ?? null,
      })),
  ];

  return summarizeAudit({
    lines: auditLineCountsFromRows(rows),
    rows,
    isAuditCompleted,
  });
}

/**
 * The status of an expected row the drawer has not located: its saved
 * MISSING stays (a removed scan, or a completed audit), anything else is not
 * scanned yet.
 */
function notLocatedStatus(rowStatus: string | null | undefined): string {
  return rowStatus === "MISSING" ? "MISSING" : "PENDING";
}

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
 * The share of expected lines fully found, rounded to the nearest percent as
 * every other audit percentage is (2 of 3 reads 67%), except that a shortfall
 * never reads as 100%: 199 of 200 reads 99%.
 */
function foundPercentage(result: AuditResult): number {
  if (result.expected <= 0) return 0;
  const percent = Math.round((result.found * 100) / result.expected);
  return result.found < result.expected ? Math.min(percent, 99) : percent;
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
    `${AUDIT_ASSET_STATUS_LABELS.FOUND}: ${result.found} of ${
      result.expected
    } expected ${result.expected === 1 ? "asset" : "assets"}`,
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
