/**
 * How the phone reports an audit's result: an expected pool that was located
 * reads as found, counted short or not counted, by the rule every web surface
 * uses (`locatedLineKind` and `summarizeAudit` in `@shelf/quantity-control`).
 *
 * Three places read it:
 * - the audit detail's summary, from the `result` the server sends
 *   ({@link auditSummaryFigures});
 * - each row's badge, from the row's own unit counts ({@link auditRowResultKey});
 * - the scanner's live counter, from the scanned rows ({@link scannedResult}),
 *   as the web scan drawer does from its own rows.
 *
 * A server too old to send `result`, or rows without unit counts, read as
 * before: every located line is found.
 *
 * @see {@link file://./../app/(tabs)/audits/[id].tsx}
 * @see {@link file://./../app/(tabs)/audits/scan.tsx}
 * @see apps/webapp/app/modules/audit/audit-filter-utils.ts (`getAuditStatusLabel`)
 */
import {
  AUDIT_ASSET_STATUS_LABELS,
  AUDIT_RESULT_LABELS,
  type AuditAssetStatusKey,
} from "@shelf/labels";
import {
  locatedLineKind,
  type AuditRowQuantity,
} from "@shelf/quantity-control";

/** The split of an audit's located lines, as the server sends it. */
export type AuditResultSplit = {
  /** Expected lines fully found: individual assets, and pools counted in full. */
  found: number;
  /** Pools located and counted below what was expected. */
  countedShort: number;
  /** Pools located without a count. */
  notCounted: number;
};

/**
 * The figures an audit's summary shows.
 *
 * @param audit - the audit from the detail payload; `result` is absent on a
 *   server that does not send it
 * @returns the server's split, or every located line as found when there is
 *   none (what the phone showed before the server sent the split)
 */
export function auditSummaryFigures(audit: {
  foundAssetCount: number;
  result?: AuditResultSplit | null;
}): AuditResultSplit {
  if (audit.result) return audit.result;
  return { found: audit.foundAssetCount, countedShort: 0, notCounted: 0 };
}

/**
 * The key a row's badge reads: its status, or for an expected row that was
 * located (FOUND), how it reads by its unit counts. A row the audit did not
 * expect keeps its status whatever was counted on it.
 */
export type AuditRowResultKey =
  | AuditAssetStatusKey
  | keyof typeof AUDIT_RESULT_LABELS;

/**
 * How one audit row reads.
 *
 * @param row.status - the row's status as the screen shows it (PENDING while
 *   the audit is open, MISSING once completed)
 * @param row.expectedQuantity - null or absent on an individual asset, and on
 *   a server that does not send the counts
 * @returns `countedShort` or `notCounted` for a located pool that falls short
 *   or has no count, otherwise the status itself
 */
export function auditRowResultKey(
  row: { status: AuditAssetStatusKey } & Partial<AuditRowQuantity>
): AuditRowResultKey {
  if (row.status !== "FOUND") return row.status;
  const kind = locatedLineKind({
    expectedQuantity: row.expectedQuantity,
    foundQuantity: row.foundQuantity,
  });
  return kind === "found" ? "FOUND" : kind;
}

/**
 * The words for a row key.
 *
 * @param key - from {@link auditRowResultKey}
 */
export function auditRowResultLabel(key: AuditRowResultKey): string {
  if (key === "countedShort" || key === "notCounted") {
    return AUDIT_RESULT_LABELS[key];
  }
  return AUDIT_ASSET_STATUS_LABELS[key];
}

/**
 * The scanner's live split, worked out from the scanned rows the way the web
 * scan drawer works out its own.
 *
 * @param located - expected lines scanned, at any count (the screen's found
 *   counter)
 * @param items - the scanned rows
 * @returns the split; `found` never drops below 0
 */
export function scannedResult(
  located: number,
  items: readonly ({ isExpected: boolean } & Partial<AuditRowQuantity>)[]
): AuditResultSplit {
  let countedShort = 0;
  let notCounted = 0;
  for (const item of items) {
    if (!item.isExpected) continue;
    const kind = locatedLineKind({
      expectedQuantity: item.expectedQuantity,
      foundQuantity: item.foundQuantity,
    });
    if (kind === "countedShort") countedShort += 1;
    else if (kind === "notCounted") notCounted += 1;
  }
  return {
    found: Math.max(0, located - countedShort - notCounted),
    countedShort,
    notCounted,
  };
}

/**
 * What the Complete audit sheet says about the audit it is about to close.
 *
 * @param counts.pendingCount - expected lines nobody scanned, which become
 *   missing on completion
 * @param counts.countedShort - located pools counted below what was expected
 * @param counts.notCounted - located pools without a count
 * @returns the consequence line, and a second line naming the pools that were
 *   scanned without being found in full (null when there are none)
 */
export function completeSheetLines({
  pendingCount,
  countedShort,
  notCounted,
}: {
  pendingCount: number;
  countedShort: number;
  notCounted: number;
}): { consequence: string; shortfall: string | null } {
  const consequence =
    pendingCount > 0
      ? `${pendingCount} unscanned ${
          pendingCount === 1 ? "asset" : "assets"
        } will be marked as missing.`
      : countedShort + notCounted > 0
      ? "All expected assets have been scanned."
      : "All expected assets have been found.";
  const parts = [
    countedShort > 0
      ? `${countedShort} ${AUDIT_RESULT_LABELS.countedShort.toLowerCase()}`
      : null,
    notCounted > 0
      ? `${notCounted} ${AUDIT_RESULT_LABELS.notCounted.toLowerCase()}`
      : null,
  ].filter(Boolean);
  return {
    consequence,
    shortfall: parts.length > 0 ? `${parts.join(", ")}.` : null,
  };
}
