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
 * Without a `result` (a server too old to send one) the summary reads the
 * session counters with every located line as found, and a row without unit
 * counts reads as found.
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
  summarizeAudit,
  type AuditRowQuantity,
} from "@shelf/quantity-control";

/** The split of an audit's located lines. */
export type AuditResultSplit = {
  /** Expected lines fully found: individual assets, and pools counted in full. */
  found: number;
  /** Pools located and counted below what was expected. */
  countedShort: number;
  /** Pools located without a count. */
  notCounted: number;
};

/** An audit's summary figures, as the server sends them in `audit.result`. */
export type AuditSummary = AuditResultSplit & {
  /** Lines the audit expected. */
  expected: number;
  /** Expected lines located at any count: `found + countedShort + notCounted`. */
  located: number;
  /** Expected lines not located: not scanned yet, or missing once completed. */
  missing: number;
  /** Lines scanned that the audit did not expect. */
  unexpected: number;
};

/**
 * The figures an audit's summary shows, all from one read.
 *
 * @param audit - the audit from the detail payload; `result` is absent on a
 *   server that does not send it
 * @returns the server's figures, or, without them, the session counters with
 *   every located line as found
 */
export function auditSummaryFigures(audit: {
  expectedAssetCount: number;
  foundAssetCount: number;
  unexpectedAssetCount: number;
  result?: AuditSummary | null;
}): AuditSummary {
  if (audit.result) return audit.result;
  return {
    expected: audit.expectedAssetCount,
    located: audit.foundAssetCount,
    found: audit.foundAssetCount,
    countedShort: 0,
    notCounted: 0,
    missing: Math.max(0, audit.expectedAssetCount - audit.foundAssetCount),
    unexpected: audit.unexpectedAssetCount,
  };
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
  // Every scanned row is located; the located-line count comes from the
  // screen's counter, as the web drawer passes its own to `summarizeAudit`.
  const { found, countedShort, notCounted } = summarizeAudit({
    lines: { expected: 0, found: located, missing: 0, unexpected: 0 },
    rows: items.map((item) => ({
      expected: item.isExpected,
      status: "FOUND",
      expectedQuantity: item.expectedQuantity,
      foundQuantity: item.foundQuantity,
    })),
    isAuditCompleted: false,
  });
  return { found, countedShort, notCounted };
}

/**
 * What the scanner says when an expected asset is scanned: the fully found
 * figure for its toast and the words it announces.
 *
 * @param located - expected lines scanned, this one included
 * @param newItem - the row just scanned
 * @param items - the scanned rows, which may or may not hold `newItem` yet
 *   (the list update can run after this); it is counted once either way
 * @returns the fully found figure and the announcement
 */
export function scanFeedback(
  located: number,
  newItem: { isExpected: boolean } & Partial<AuditRowQuantity>,
  items: readonly ({ isExpected: boolean } & Partial<AuditRowQuantity>)[]
): { fullyFound: number; announcement: string } {
  const rows = [newItem, ...items.filter((item) => item !== newItem)];
  const key = auditRowResultKey({
    status: newItem.isExpected ? "FOUND" : "UNEXPECTED",
    expectedQuantity: newItem.expectedQuantity,
    foundQuantity: newItem.foundQuantity,
  });
  return {
    fullyFound: scannedResult(located, rows).found,
    announcement:
      key === "countedShort" ? "Asset counted short" : "Asset found",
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
