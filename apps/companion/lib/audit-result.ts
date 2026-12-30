/**
 * How the phone reports an audit's result: an expected pool that was located
 * reads as found, counted short or not counted, by the rule every web surface
 * uses (`locatedLineKind` and `summarizeAudit` in `@shelf/quantity-control`).
 *
 * Where it is read:
 * - the audit detail's summary, from the `result` the server sends
 *   ({@link auditSummaryFigures}); without one (a server too old to send it)
 *   from the session counters, its located lines split by the payload's rows;
 * - each row's badge and mark, from the row's own unit counts
 *   ({@link auditRowResultKey}, {@link scannedRowMark});
 * - the scanner, on every server: its expected and located lines from the
 *   payload's expected assets and the scanned rows it holds
 *   ({@link scannerLineCounts}), and the split from those rows
 *   ({@link scannedResult}), as the web scan drawer does from its own rows.
 *
 * A row without unit counts reads as found.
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
  type AuditResult,
  type AuditResultRow,
  type AuditRowQuantity,
} from "@shelf/quantity-control";

/**
 * The split of an audit's located lines: fully found, counted short and not
 * counted. Taken from the shared `AuditResult`, so a renamed field there
 * fails the phone's typecheck.
 */
export type AuditResultSplit = Pick<
  AuditResult,
  "found" | "countedShort" | "notCounted"
>;

/**
 * An audit's summary figures, as the server sends them in `audit.result`:
 * the shared `AuditResult` without its unit totals and completion flag.
 */
export type AuditSummary = AuditResultSplit &
  Pick<AuditResult, "expected" | "located" | "missing" | "unexpected">;

/**
 * One audit row as the detail payload gives it, for splitting the located
 * lines when the server sends no `result`.
 */
export type AuditPayloadRow = AuditResultRow & {
  status: "FOUND" | "PENDING";
};

/**
 * The audit's rows from the detail payload: each expected asset, located when
 * scanned, with its unit counts. Rows the audit did not expect are left out:
 * they never split the located lines.
 *
 * @param expectedAssets - the payload's expected assets
 * @param existingScans - the payload's scans
 */
export function auditRowsFromPayload(
  expectedAssets: readonly ({ id: string } & Partial<AuditRowQuantity>)[],
  existingScans: readonly { assetId: string }[]
): AuditPayloadRow[] {
  const scanned = new Set(existingScans.map((scan) => scan.assetId));
  return expectedAssets.map((asset) => ({
    expected: true,
    status: scanned.has(asset.id) ? "FOUND" : "PENDING",
    expectedQuantity: asset.expectedQuantity,
    foundQuantity: asset.foundQuantity,
  }));
}

/**
 * The figures an audit's summary shows.
 *
 * With the server's `result`, its figures, all from one read (an open audit's
 * rows, a completed audit's stored lines). Without it (a server too old to
 * send one), the session counters give the lines and the payload's rows split
 * the located ones by the same rule (`summarizeAudit`), so a pool counted
 * short reads as such in the summary as on its row.
 *
 * @param audit - the audit from the detail payload; `result` is absent on a
 *   server that does not send it
 * @param rows - the payload's rows (`auditRowsFromPayload`), read only
 *   without `result`
 * @returns the summary's figures
 */
export function auditSummaryFigures(
  audit: {
    expectedAssetCount: number;
    foundAssetCount: number;
    unexpectedAssetCount: number;
    result?: AuditSummary | null;
  },
  rows: readonly AuditPayloadRow[] = []
): AuditSummary {
  if (audit.result) return audit.result;
  const located = audit.foundAssetCount;
  const split = summarizeAudit({
    lines: {
      expected: audit.expectedAssetCount,
      found: located,
      missing: Math.max(0, audit.expectedAssetCount - located),
      unexpected: audit.unexpectedAssetCount,
    },
    rows,
    isAuditCompleted: false,
  });
  // The rows and the counters are two reads: the split is capped so its three
  // figures always add up to the lines the counters located.
  const countedShort = Math.min(split.countedShort, located);
  const notCounted = Math.min(split.notCounted, located - countedShort);
  const found = located - countedShort - notCounted;
  return {
    expected: audit.expectedAssetCount,
    located,
    found,
    countedShort,
    notCounted,
    missing: Math.max(0, audit.expectedAssetCount - located),
    unexpected: audit.unexpectedAssetCount,
  };
}

/**
 * The share of expected lines scanned, as the progress bars show it: rounded
 * to the nearest percent, but never 100 while a line is still to scan.
 *
 * @param located - expected lines scanned, at any count
 * @param expected - lines the audit expects
 *
 * MIRROR of the web's `foundPercentage` in
 * `apps/webapp/app/modules/audit/quantity.ts` (round, then never 100 while
 * short); change one, change both. Display only. Extraction target:
 * `@shelf/quantity-control`.
 */
export function scannedPercent(located: number, expected: number): number {
  if (expected <= 0) return 0;
  const percent = Math.round(Math.min(located / expected, 1) * 100);
  return located < expected ? Math.min(percent, 99) : percent;
}

/**
 * The figures the scanner's progress line names beside "found": pools counted
 * short and pools without a count, each when above 0.
 *
 * @param countedShort - located pools counted below what was expected
 * @param notCounted - located pools without a count
 */
export function progressExtras(
  countedShort: number,
  notCounted: number
): string[] {
  return [
    countedShort > 0
      ? `${countedShort} ${AUDIT_RESULT_LABELS.countedShort.toLowerCase()}`
      : null,
    notCounted > 0
      ? `${notCounted} ${AUDIT_RESULT_LABELS.notCounted.toLowerCase()}`
      : null,
  ].filter((part): part is string => part !== null);
}

/**
 * The subtitle of the toast for an expected asset just scanned.
 *
 * @param args.count - the units counted on a pool, or null for an individual
 *   asset
 * @param args.fullyFound - expected lines fully found, this one included
 * @param args.expectedTotal - lines the audit expects
 */
export function scanToastSubtitle({
  count,
  fullyFound,
  expectedTotal,
}: {
  count: { foundQuantity: number; expectedQuantity: number } | null;
  fullyFound: number;
  expectedTotal: number;
}): string {
  return count
    ? `Counted ${count.foundQuantity} of ${count.expectedQuantity} · ${fullyFound}/${expectedTotal} found`
    : `Found · ${fullyFound}/${expectedTotal}`;
}

/**
 * A row's count label, unless it says the same as the row's status word (a
 * pool without a count is "Not counted" in both), so it is shown and read once.
 *
 * @param statusLabel - the word the row's badge or spoken label carries
 * @param countLabel - `auditCountLabel` for the row, or null
 */
export function countLabelBeside(
  statusLabel: string,
  countLabel: string | null
): string | null {
  if (!countLabel) return null;
  return countLabel.toLowerCase() === statusLabel.toLowerCase()
    ? null
    : countLabel;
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
 *
 * MIRROR of the web's row label choice, `getAuditStatusLabel` in
 * `apps/webapp/app/modules/audit/audit-filter-utils.ts`: the deciding rule is
 * shared (`locatedLineKind`), the choice of key and words is copied. The
 * server decides nothing from it. Extraction target: `@shelf/quantity-control`
 * (a pure row-result key both apps read).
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
 * The scanned rows that are lines of the audit: expected rows whose asset the
 * audit still expects, and unexpected rows. A row whose asset was deleted, or
 * an expected row whose asset left the audit, is a line of nothing, so it
 * counts nowhere: not located, not unexpected, not in the split.
 *
 * @param expectedIds - the assets the audit expects, from the same payload
 * @param items - the scanned rows
 */
export function rowsOnAudit<
  T extends { assetId: string; isExpected: boolean; assetDeleted?: boolean },
>(expectedIds: ReadonlySet<string>, items: readonly T[]): T[] {
  return items.filter(
    (item) =>
      !item.assetDeleted && (!item.isExpected || expectedIds.has(item.assetId))
  );
}

/**
 * The scanner's lines, all from what the scanner holds: the assets the audit
 * expects and the rows scanned, queued and failed scans included. Every write
 * of the scanner's counters reads it (the start, each scan, an undo, Resume),
 * so no figure mixes reads or counts a row twice.
 *
 * @param expectedIds - the assets the audit expects
 * @param items - the scanned rows
 * @returns expected lines; expected lines scanned at any count; and unexpected
 *   lines. A scan whose asset was deleted counts in none of them, and an
 *   expected asset found deleted leaves the expected lines, as the audit's
 *   rows leave it out
 */
export function scannerLineCounts(
  expectedIds: ReadonlySet<string>,
  items: readonly {
    assetId: string;
    isExpected: boolean;
    assetDeleted?: boolean;
  }[]
): { expected: number; located: number; unexpected: number } {
  const onAudit = rowsOnAudit(expectedIds, items);
  const located = new Set(
    onAudit.filter((item) => item.isExpected).map((item) => item.assetId)
  );
  const unexpected = new Set(
    onAudit.filter((item) => !item.isExpected).map((item) => item.assetId)
  );
  // An expected asset found deleted since the audit loaded (its save was
  // refused as gone) leaves the expected lines too, as the server's rows do.
  const deletedExpected = new Set(
    items
      .filter((item) => item.assetDeleted && expectedIds.has(item.assetId))
      .map((item) => item.assetId)
  );
  return {
    expected: expectedIds.size - deletedExpected.size,
    located: located.size,
    unexpected: unexpected.size,
  };
}

/**
 * The Scanned tab's figure: the lines the header counts, expected lines
 * located plus unexpected lines (`scannerLineCounts`), so the tab and the
 * header never disagree. Rows that count nowhere stay in the list.
 *
 * @param expectedIds - the assets the audit expects
 * @param items - the scanned rows
 */
export function scannedTabCount(
  expectedIds: ReadonlySet<string>,
  items: Parameters<typeof scannerLineCounts>[1]
): number {
  const lines = scannerLineCounts(expectedIds, items);
  return lines.located + lines.unexpected;
}

/** The mark a scanned row carries: its icon and the tone of its colour. */
export type ScannedRowMark = {
  key: AuditRowResultKey;
  icon:
    | "checkmark-circle"
    | "alert-circle"
    | "ellipse-outline"
    | "remove-circle-outline";
  tone: "success" | "warning" | "neutral";
};

/**
 * The mark of a scanned row, wherever it shows (the scanned list, the sheet
 * its row opens, the scan toast), by the shared rule: a tick only for a line
 * found in full and saved; a pool counted short, a scan the server did not
 * save and an unexpected row get the warning mark, a pool without a count the
 * neutral one (the tones of their badges). A scan whose asset was deleted is
 * history, counted nowhere: it gets its own neutral mark, whatever its count.
 *
 * @param item - the scanned row
 */
export function scannedRowMark(
  item: {
    isExpected: boolean;
    syncFailed?: boolean;
    assetDeleted?: boolean;
  } & Partial<AuditRowQuantity>
): ScannedRowMark {
  const key = auditRowResultKey({
    status: item.isExpected ? "FOUND" : "UNEXPECTED",
    expectedQuantity: item.expectedQuantity,
    foundQuantity: item.foundQuantity,
  });
  if (item.assetDeleted) {
    return { key, icon: "remove-circle-outline", tone: "neutral" };
  }
  if (key === "notCounted") {
    return { key, icon: "ellipse-outline", tone: "neutral" };
  }
  // A scan the server did not save (refused, or out of retries) has found
  // nothing yet: no tick, whatever its count.
  if (key === "FOUND" && !item.syncFailed) {
    return { key, icon: "checkmark-circle", tone: "success" };
  }
  return { key, icon: "alert-circle", tone: "warning" };
}

/**
 * The colour of a mark from the theme's tokens.
 *
 * @param mark - from {@link scannedRowMark}
 * @param colors - the theme's colours
 */
export function markColor(
  mark: ScannedRowMark,
  colors: { success: string; warning: string; muted: string }
): string {
  if (mark.tone === "success") return colors.success;
  if (mark.tone === "warning") return colors.warning;
  return colors.muted;
}

/**
 * The toast an expected scan or recount shows, by the row's mark: a tick only
 * when found in full, otherwise the counted short toast. A pool is always
 * asked for a count before its scan is recorded, so a scan toast never reports
 * a pool without one.
 *
 * @param item - the row as scanned or recounted
 */
export function scanToastKind(
  item: { isExpected: boolean } & Partial<AuditRowQuantity>
): "found" | "short" {
  return scannedRowMark(item).tone === "success" ? "found" : "short";
}

/**
 * What a screen reader says for a scanned row: its name, how it reads, its
 * count when that adds something, where it belongs, its evidence, whether it
 * is saved, and what a tap does.
 *
 * A row whose asset was deleted is read as deleted and counted nowhere, with
 * no count and no tap; an unexpected row as not on this audit; an expected
 * row by the shared rule (found, counted short, not counted).
 *
 * @param row - the scanned row
 * @param extras.countLabel - `auditCountLabel` for the row, or null
 * @param extras.evidenceLabel - "2 notes, 1 photo", or null when there is none
 * @returns the spoken label
 */
export function scannedRowSpokenLabel(
  row: {
    name?: string | null;
    isExpected: boolean;
    assetDeleted?: boolean;
    syncFailed?: boolean;
    locationName?: string | null;
  } & Partial<AuditRowQuantity>,
  extras: { countLabel: string | null; evidenceLabel?: string | null }
): string {
  const name = row.name?.trim() || "Untitled asset";
  let state: string;
  let count: string | null;
  if (row.assetDeleted) {
    state = "asset deleted, not counted";
    count = null;
  } else if (row.isExpected) {
    const word = auditRowResultLabel(
      auditRowResultKey({
        status: "FOUND",
        expectedQuantity: row.expectedQuantity,
        foundQuantity: row.foundQuantity,
      })
    );
    state = word.toLowerCase();
    // Not read twice when the count says what the state says.
    count = countLabelBeside(word, extras.countLabel);
  } else {
    state = "unexpected, not on this audit";
    count = extras.countLabel;
  }
  const parts = [
    name,
    state,
    count,
    row.locationName ? `at ${row.locationName}` : null,
    extras.evidenceLabel || null,
    row.syncFailed ? "not synced" : null,
  ].filter((part): part is string => Boolean(part));
  return `${parts.join(", ")}${
    row.assetDeleted ? "." : ". Tap to add notes or photos."
  }`;
}

/**
 * The rows of a saved draft that never reached the server, which Resume
 * offers back: those the server holds no scan for and that never got a
 * server row id. A row with a row id was saved; when the server no longer
 * lists it under its asset (the asset was deleted, so its scan comes back
 * without an asset id, or the scan was removed elsewhere), the server's own
 * answer stands, and the draft's copy is not offered back.
 *
 * @param draftRows - the rows of the saved draft
 * @param serverScannedIds - the assets the server holds a scan for
 */
export function unsyncedDraftRows<
  T extends { assetId: string; auditAssetId?: string; assetDeleted?: boolean },
>(draftRows: readonly T[], serverScannedIds: ReadonlySet<string>): T[] {
  return draftRows.filter(
    (row) =>
      !serverScannedIds.has(row.assetId) &&
      !row.auditAssetId &&
      // Refused because its asset is gone: it can never land.
      !row.assetDeleted
  );
}

/** The server's answer to one queued scan, as the scanner applies it. */
export type ScanSaveAnswer =
  | {
      kind: "synced";
      /** The audit row the scan landed on, when the server sent it. */
      auditAssetId: string | null;
      /** The count the server stored; undefined when another count will. */
      storedCount?: number | null;
    }
  | {
      kind: "failed";
      /** The server refused for good because the asset is gone (404). */
      gone: boolean;
    };

/**
 * A scanned row after the server answered its save.
 *
 * Saved: the row takes the server's row id and stored count and loses any
 * failed marker; a row marked expected whose asset the audit no longer
 * expects was saved as unexpected, so it reads unexpected. Refused for good:
 * the row is marked not synced, and deleted when the asset is gone, so it
 * counts nowhere.
 *
 * @param row - the scanned row
 * @param answer - the server's answer
 * @param expectedIds - the assets the audit expects
 */
export function rowAfterScanAnswer<
  T extends {
    assetId: string;
    isExpected: boolean;
    syncFailed?: boolean;
    assetDeleted?: boolean;
    auditAssetId?: string;
    foundQuantity?: number | null;
  },
>(row: T, answer: ScanSaveAnswer, expectedIds: ReadonlySet<string>): T {
  if (answer.kind === "failed") {
    return {
      ...row,
      syncFailed: true,
      ...(answer.gone ? { assetDeleted: true } : {}),
    };
  }
  return {
    ...row,
    ...(answer.auditAssetId ? { auditAssetId: answer.auditAssetId } : {}),
    // Saved: the asset exists, whatever an earlier answer said.
    syncFailed: false,
    assetDeleted: false,
    ...(answer.storedCount !== undefined
      ? { foundQuantity: answer.storedCount }
      : {}),
    isExpected: row.isExpected && expectedIds.has(row.assetId),
  };
}

/** What the scanner shows and plays for a result. */
export type ScanResultFeedback = {
  /** The toast's icon. */
  icon: "checkmark-circle" | "alert-circle" | "copy-outline" | "close-circle";
  /** The vibration. */
  haptic: "success" | "warning" | "error" | "heavy" | "light";
  /** The camera frame's flash colour. */
  frameColor: string;
};

/**
 * The toast icon, vibration and frame flash for each scan result, so a
 * counted short scan or recount warns the same way everywhere: an amber
 * frame, a warning vibration and the warning icon, never the success ones.
 *
 * @param kind - the result
 */
export function scanResultFeedback(
  kind: "found" | "short" | "unexpected" | "duplicate" | "error"
): ScanResultFeedback {
  switch (kind) {
    case "found":
      return {
        icon: "checkmark-circle",
        haptic: "success",
        frameColor: "#4CAF50",
      };
    case "short":
      return { icon: "alert-circle", haptic: "warning", frameColor: "#FF9800" };
    case "unexpected":
      return { icon: "alert-circle", haptic: "heavy", frameColor: "#FF9800" };
    case "duplicate":
      return { icon: "copy-outline", haptic: "light", frameColor: "#FFC107" };
    case "error":
      return { icon: "close-circle", haptic: "error", frameColor: "#F04438" };
  }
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
  const parts = progressExtras(countedShort, notCounted);
  return {
    consequence,
    shortfall: parts.length > 0 ? `${parts.join(", ")}.` : null,
  };
}
