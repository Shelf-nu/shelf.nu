/**
 * Audit Count Flow
 *
 * The decisions the web audit scanner makes around unit counts, as pure
 * functions of the scanned list and `auditCountsAtom`:
 *
 * - which scan asks for its first count next (one dialog at a time),
 * - which scans are still waiting for a count, and so are not "saving",
 * - what a recount of a listed asset opens,
 * - whether an entered count is still unsaved, which holds "Complete audit".
 *
 * An asset on the audit's list counts against its snapshot ("All here (14)").
 * An asset that is not on the list has no expectation the auditor can confirm,
 * so its prompt asks for a plain count.
 *
 * @see {@link file://./../../routes/_layout+/audits.$auditId.scan.tsx}
 * @see {@link file://./audit-drawer.tsx}
 * @see {@link file://./audit-count-dialog.tsx}
 */

import type {
  AuditCount,
  AuditCountPrompt,
  ScanListItem,
  ScanListItems,
} from "~/atoms/qr-scanner";
import { isQuantityScan } from "~/hooks/use-audit-scan-persistence";

/** The asset fields of a resolved scan these decisions read. */
type ScannedAssetData = {
  id: string;
  title: string;
  type?: unknown;
  quantity?: number | null;
  unitOfMeasure?: string | null;
};

/** The resolved asset of a scanned list entry, or null for anything else. */
function scannedAsset(item: ScanListItem | undefined): ScannedAssetData | null {
  if (!item?.data || item.error || item.type !== "asset") return null;
  const data = item.data as Partial<ScannedAssetData>;
  if (!data.id) return null;
  return { title: "Asset", ...data } as ScannedAssetData;
}

/** Whether a count has been entered for this asset. */
function hasCount(count: AuditCount | undefined): boolean {
  return count?.foundQuantity !== null && count?.foundQuantity !== undefined;
}

/**
 * Whether a scanned entry is a quantity-tracked asset with no count yet: it is
 * held back from saving until the auditor counts it.
 *
 * @param item - one entry of the scanned list
 * @param auditCounts - the counts by asset id
 */
export function isWaitingForCount(
  item: ScanListItem | undefined,
  auditCounts: Record<string, AuditCount>
): boolean {
  const asset = scannedAsset(item);
  if (!asset) return false;
  return isQuantityScan(asset, auditCounts) && !hasCount(auditCounts[asset.id]);
}

/**
 * How many resolved scans are not saved yet. A scan waiting for its count is
 * not counted, nor is one the server refused for good: nothing is being saved
 * for either.
 *
 * @param scannedItems - the scanned list, keyed by code
 * @param auditCounts - the counts by asset id
 * @param savedAssetIds - assets whose scan the server already has
 * @param refusedAssetIds - assets whose scan the server refused for good
 * @param exceptAssetIds - assets left out of the count (the hold reason
 *   leaves out failing recounts, which it names apart)
 */
export function countScansToSave(
  scannedItems: ScanListItems,
  auditCounts: Record<string, AuditCount>,
  savedAssetIds: ReadonlySet<string>,
  refusedAssetIds: Pick<ReadonlySet<string>, "has"> = new Set(),
  exceptAssetIds: Pick<ReadonlySet<string>, "has"> = new Set()
): number {
  return Object.values(scannedItems).filter((item) => {
    if (!item?.data?.id || item.error) return false;
    if (savedAssetIds.has(item.data.id)) return false;
    if (refusedAssetIds.has(item.data.id)) return false;
    if (exceptAssetIds.has(item.data.id)) return false;
    return !isWaitingForCount(item, auditCounts);
  }).length;
}

/**
 * The first-count prompt for the next scan that needs one, or null when none
 * does. Scans are asked in list order, one at a time.
 *
 * @param args.scannedItems - the scanned list, keyed by code
 * @param args.auditCounts - the counts by asset id
 * @param args.savedAssetIds - assets whose scan the server already has
 * @param args.expectedAssetIds - assets on the audit's list
 */
export function nextFirstCountPrompt({
  scannedItems,
  auditCounts,
  savedAssetIds,
  expectedAssetIds,
}: {
  scannedItems: ScanListItems;
  auditCounts: Record<string, AuditCount>;
  savedAssetIds: ReadonlySet<string>;
  expectedAssetIds: ReadonlySet<string>;
}): AuditCountPrompt | null {
  for (const [qrId, item] of Object.entries(scannedItems)) {
    const asset = scannedAsset(item);
    if (!asset || savedAssetIds.has(asset.id)) continue;
    if (!isWaitingForCount(item, auditCounts)) continue;
    const count = auditCounts[asset.id];
    return {
      assetId: asset.id,
      qrId,
      assetTitle: asset.title,
      expectedQuantity: count?.expectedQuantity ?? asset.quantity ?? 0,
      foundQuantity: null,
      unitOfMeasure: count?.unitOfMeasure ?? asset.unitOfMeasure ?? null,
      isExpected: expectedAssetIds.has(asset.id),
      mode: "first",
    };
  }
  return null;
}

/**
 * The prompt that corrects the count of a listed quantity-tracked asset, or
 * null when the asset has no count entry (an individual asset): the scan is
 * then an ordinary duplicate.
 *
 * @param args.assetId - the scanned asset
 * @param args.qrId - the list entry the asset is listed under
 * @param args.assetTitle - the asset's title, for the dialog
 * @param args.auditCounts - the counts by asset id
 * @param args.expectedAssetIds - assets on the audit's list
 */
export function recountPromptFor({
  assetId,
  qrId,
  assetTitle,
  auditCounts,
  expectedAssetIds,
}: {
  assetId: string;
  qrId: string;
  assetTitle: string;
  auditCounts: Record<string, AuditCount>;
  expectedAssetIds: ReadonlySet<string>;
}): AuditCountPrompt | null {
  const count = auditCounts[assetId];
  if (!count) return null;
  return {
    assetId,
    qrId,
    assetTitle,
    expectedQuantity: count.expectedQuantity,
    foundQuantity: count.foundQuantity,
    unitOfMeasure: count.unitOfMeasure,
    isExpected: expectedAssetIds.has(assetId),
    // Recount: closing it keeps the scan, whatever its count.
    mode: "recount",
  };
}

/**
 * What the count prompt can promise about the units. Shared with the phone so
 * both prompts decide the same way; see `countExpectation` in
 * `@shelf/quantity-control`.
 */
export { countExpectation } from "@shelf/quantity-control";

/**
 * Whether closing the prompt without a count drops the scan: a first count
 * does (the scan is not saved without one), a recount keeps the saved scan.
 */
export function cancelDiscardsScan(prompt: AuditCountPrompt): boolean {
  return prompt.mode === "first";
}

/**
 * Whether a count the auditor entered for a listed scan has not been saved
 * yet. It holds "Complete audit": completing first would print the previous
 * count. A count left behind by a scan removed from the list (one row, or the
 * whole list cleared) holds nothing: there is no row left to save it for.
 *
 * @param auditCounts - the counts by asset id
 * @param listedAssetIds - assets currently in the scanned list
 * @param exceptAssetIds - assets left out (the hold reason leaves out failing
 *   recounts, which it names apart)
 */
export function hasUnsavedCounts(
  auditCounts: Record<string, AuditCount>,
  listedAssetIds: ReadonlySet<string>,
  exceptAssetIds: Pick<ReadonlySet<string>, "has"> = new Set()
): boolean {
  return Object.entries(auditCounts).some(
    ([assetId, count]) =>
      count.unsaved === true &&
      listedAssetIds.has(assetId) &&
      !exceptAssetIds.has(assetId)
  );
}

/**
 * Why "Complete audit" is held while something the auditor did is still on
 * its way to the server, or null when nothing of that kind holds it. The
 * dialog shows the saved result, so completing before these land would
 * confirm totals without them.
 *
 * A refused removal comes first: it needs a reload, not a wait. Then a scan
 * whose save keeps failing: it is retried, but may never land, so the reason
 * names it and the way out (removing its row). Then a saved scan whose
 * recount keeps failing: its way out is a reload, which it offers outright
 * only when a reload would lose nothing else (`otherWorkAtRisk`); otherwise
 * it says to finish or wait for that work first.
 *
 * @param args.removeRefusal - the server's message for a refused removal
 * @param args.pendingScanCount - scans not saved yet (see `countScansToSave`)
 * @param args.isRemovingScan - a scan removal is in flight
 * @param args.hasUnsavedCount - an entered count is not saved yet
 * @param args.failingScanNames - the assets whose save has failed and is
 *   being retried, by name
 * @param args.isRefreshingResult - the dialog is reading the saved result
 *   fresh, so its summary may not include the latest scans yet
 * @param args.failingRecountNames - saved scans whose new count failed to
 *   save and is being retried; removing such a row would remove a scan the
 *   audit holds, so the way out offered is a reload, which keeps the count
 *   the audit holds
 * @param args.otherWorkAtRisk - a reload would lose work beside the failing
 *   recounts (`reloadWouldLoseWork` with them left out, or a removal in
 *   flight): the recount reason then says to finish or wait for it before
 *   reloading
 */
export function completeAuditDisabledReason({
  removeRefusal,
  pendingScanCount,
  isRemovingScan,
  hasUnsavedCount,
  failingScanNames = [],
  isRefreshingResult = false,
  failingRecountNames = [],
  otherWorkAtRisk = false,
}: {
  removeRefusal: string | null;
  pendingScanCount: number;
  isRemovingScan: boolean;
  hasUnsavedCount: boolean;
  failingScanNames?: readonly string[];
  isRefreshingResult?: boolean;
  failingRecountNames?: readonly string[];
  otherWorkAtRisk?: boolean;
}): string | null {
  if (removeRefusal !== null) {
    return `The server refused to remove a scan: ${removeRefusal} Reload to see the audit as it is before you complete it.`;
  }
  if (failingScanNames.length === 1) {
    return `"${failingScanNames[0]}" could not be saved and is being retried. Remove its row to complete the audit without it.`;
  }
  if (failingScanNames.length > 1) {
    return `${failingScanNames.length} scans could not be saved and are being retried. Remove their rows to complete the audit without them.`;
  }
  if (failingRecountNames.length > 0) {
    // The way out is a reload; while it would lose other work, the auditor
    // finishes or waits for that first.
    const reload = otherWorkAtRisk
      ? "Finish or wait for your other scans and counts first, then reload the page"
      : "Reload the page";
    return failingRecountNames.length === 1
      ? `The new count for "${failingRecountNames[0]}" could not be saved and is being retried. ${reload} to keep the count the audit holds.`
      : `${failingRecountNames.length} new counts could not be saved and are being retried. ${reload} to keep the counts the audit holds.`;
  }
  if (pendingScanCount > 0) {
    return pendingScanCount === 1
      ? "Saving 1 scan. You can complete the audit once it is saved."
      : `Saving ${pendingScanCount} scans. You can complete the audit once they are saved.`;
  }
  if (isRemovingScan) {
    return "Removing a scan. You can complete the audit once it is removed.";
  }
  if (hasUnsavedCount) {
    return "Saving a count. You can complete the audit once it is saved.";
  }
  if (isRefreshingResult) return RESULT_UPDATING_REASON;
  return null;
}

/**
 * Why completion waits while the Complete Audit dialog reads the saved result
 * again. The dialog shows it in place of its figures (see
 * `CompleteAuditDialog`'s `isResultUpdating`).
 */
export const RESULT_UPDATING_REASON =
  "Updating the audit's figures. You can complete it in a moment.";

/**
 * What to tell the auditor who saves a recount on a row whose scan the server
 * refused for good, or null when the scan was not refused. A refused scan is
 * not sent again, so the recount would never be saved and would hold
 * "Complete audit" for good; the auditor retries by removing the row and
 * scanning the code again.
 *
 * @param assetId - the asset being recounted
 * @param refusedScans - refused scans by asset id, with the server's message
 */
export function refusedRecountMessage(
  assetId: string,
  refusedScans: ReadonlyMap<string, string>
): string | null {
  const reason = refusedScans.get(assetId);
  if (reason === undefined) return null;
  return `${reason} This scan was not saved, so its count cannot be. Remove the row and scan the code again to retry.`;
}

/**
 * The asset scans on the scanner's list that the audit holds or is saving:
 * every resolved asset row except one with an error. A scan the server
 * refused for good keeps its asset data (to show what was scanned) but
 * carries an error, so it counts nowhere and its asset reads as pending.
 *
 * @param scannedItems - the scanned list, keyed by code
 * @returns one entry per such row, with whether its asset was deleted
 */
export function scansOnList(
  scannedItems: ScanListItems
): { assetId: string; assetDeleted?: boolean }[] {
  return Object.values(scannedItems).flatMap((item) => {
    if (!item?.data || item.type !== "asset" || item.error) return [];
    const asset = item.data as { id: string; assetDeleted?: boolean };
    return [{ assetId: asset.id, assetDeleted: asset.assetDeleted }];
  });
}

/**
 * The scanned list after the server refused these scans for good: each of
 * their rows keeps its asset (to show what was scanned) and carries the
 * refusal as its error, so it counts nowhere and can be removed.
 *
 * @param scannedItems - the scanned list, keyed by code
 * @param assetIds - the assets whose scan was refused
 * @param message - the server's message
 */
export function markScansRefused(
  scannedItems: ScanListItems,
  assetIds: readonly string[],
  message: string
): ScanListItems {
  return Object.fromEntries(
    Object.entries(scannedItems).map(([qrId, item]) => [
      qrId,
      item?.data && assetIds.includes(item.data.id)
        ? { ...item, error: `Not saved: ${message}` }
        : item,
    ])
  );
}

/**
 * The count entries to merge after the server refused these counts for good:
 * each stops reading as unsaved, and a refused recount of a saved scan gets
 * back the count the audit still holds.
 *
 * @param auditCounts - the counts by asset id
 * @param assetIds - the assets whose count was refused
 * @param storedCounts - the stored count of each saved scan being recounted
 */
export function countsAfterRefusal(
  auditCounts: Record<string, AuditCount>,
  assetIds: readonly string[],
  storedCounts: ReadonlyMap<string, number | null>
): Record<string, AuditCount> {
  return Object.fromEntries(
    assetIds
      .filter((assetId) => auditCounts[assetId])
      .map((assetId) => {
        const stored = storedCounts.get(assetId);
        return [
          assetId,
          {
            ...auditCounts[assetId],
            ...(stored !== undefined ? { foundQuantity: stored } : {}),
            unsaved: false,
          },
        ];
      })
  );
}

/**
 * The count entries to merge after the server refused these scans for good:
 * a count entered with a refused first scan was never saved, so it is
 * cleared. Scanning the code again then asks for a count instead of sending
 * the refused one.
 *
 * @param auditCounts - the counts by asset id
 * @param assetIds - the assets whose scan was refused
 */
export function countsAfterScanRefusal(
  auditCounts: Record<string, AuditCount>,
  assetIds: readonly string[]
): Record<string, AuditCount> {
  return Object.fromEntries(
    assetIds
      .filter((assetId) => auditCounts[assetId])
      .map((assetId) => [
        assetId,
        { ...auditCounts[assetId], foundQuantity: null, unsaved: false },
      ])
  );
}

/**
 * What to tell the auditor who scans a code already on the list. A row the
 * server refused for good carries its refusal as its error: scanning it again
 * changes nothing until the row is removed, so the notice says so instead of
 * "Already scanned".
 *
 * @param listed - the row already on the list for that asset
 * @param assetTitle - the asset's title, for the message
 */
export function duplicateScanNotice(
  listed: ScanListItem | undefined,
  assetTitle: string
): { title: string; message: string; refused: boolean } {
  if (listed?.data && listed.error) {
    const reason = listed.error
      .replace(/^Not saved:\s*/, "")
      .replace(/\.$/, "");
    return {
      title: "Scan not saved",
      message: `Asset "${assetTitle}" was not saved (${reason}). Remove its row, then scan it again.`,
      refused: true,
    };
  }
  return {
    title: "Already scanned",
    message: `Asset "${assetTitle}" has already been scanned`,
    refused: false,
  };
}

/**
 * The names of the listed scans whose save is failing and being retried,
 * for the reason "Complete audit" is held.
 *
 * @param scannedItems - the scanned list, keyed by code
 * @param failingAssetIds - assets whose save failed and is being retried
 */
export function failingScanNames(
  scannedItems: ScanListItems,
  failingAssetIds: readonly string[]
): string[] {
  return scansOnList(scannedItems).flatMap(({ assetId }) => {
    if (!failingAssetIds.includes(assetId)) return [];
    const item = Object.values(scannedItems).find(
      (entry) => entry?.data?.id === assetId
    );
    const title = (item?.data as { title?: string } | undefined)?.title;
    return [title || "A scan"];
  });
}

/** What the scanner does about a code already on the list. */
export type DuplicateScanAction =
  | { kind: "refused"; title: string; message: string }
  | { kind: "recount"; prompt: AuditCountPrompt }
  | { kind: "alreadyScanned"; title: string; message: string };

/**
 * Decides what a duplicate scan does. A row the server refused for good says
 * to remove it first, and never opens a recount: its count entry is kept
 * (cleared to no count), so a recount prompt would otherwise open on it. A
 * counted quantity-tracked asset opens its count to correct it, unless a
 * count prompt is already open. Anything else is "Already scanned".
 *
 * @param args.listed - the row already on the list for that code
 * @param args.qrId - the code of that row
 * @param args.assetTitle - the asset's title, for the messages
 * @param args.auditCounts - the counts by asset id
 * @param args.expectedAssetIds - assets on the audit's list
 * @param args.isCountPromptOpen - a count prompt is already showing
 */
export function duplicateScanAction({
  listed,
  qrId,
  assetTitle,
  auditCounts,
  expectedAssetIds,
  isCountPromptOpen,
}: {
  listed: ScanListItem | undefined;
  qrId: string;
  assetTitle: string;
  auditCounts: Record<string, AuditCount>;
  expectedAssetIds: ReadonlySet<string>;
  isCountPromptOpen: boolean;
}): DuplicateScanAction {
  const notice = duplicateScanNotice(listed, assetTitle);
  if (notice.refused) {
    return { kind: "refused", title: notice.title, message: notice.message };
  }
  const assetId = listed?.data?.id;
  const prompt = assetId
    ? recountPromptFor({
        assetId,
        qrId,
        assetTitle,
        auditCounts,
        expectedAssetIds,
      })
    : null;
  if (prompt && !isCountPromptOpen) {
    return { kind: "recount", prompt };
  }
  return {
    kind: "alreadyScanned",
    title: notice.title,
    message: notice.message,
  };
}

/**
 * What removing a scanned row does:
 * - `wait`: the row's own save request is on its way, so nothing happens (its
 *   remove button is disabled for that; this covers a click that beat the
 *   re-render). A removal sent now could reach the server first, find
 *   nothing, and leave the scan saved.
 * - `listOnly`: the row leaves the list and nothing is sent: a row with an
 *   error was never saved, and a row outside an audit has nothing to remove.
 * - `send`: the removal goes to the server with `form`. A scan this page never
 *   saw saved is marked `unconfirmed`, so the server removes it only if the
 *   caller recorded it (`onlyOwnScan` in `removeAuditScan`).
 */
export type ScanRemovalPlan =
  | { kind: "wait" }
  | { kind: "listOnly" }
  | { kind: "send"; assetId: string; form: FormData };

/**
 * Decides what removing a scanned row does (see {@link ScanRemovalPlan}).
 *
 * @param args.item - the row being removed
 * @param args.qrId - the code the row was scanned with
 * @param args.inAuditSession - the drawer belongs to an audit
 * @param args.isSavingScan - whether an asset's save request is on its way
 * @param args.isScanConfirmed - whether this page saw an asset's scan saved
 *   (saved here, restored from the audit, or a saved scan being re-sent)
 * @returns the plan
 */
export function scanRemovalPlan({
  item,
  qrId,
  inAuditSession,
  isSavingScan,
  isScanConfirmed,
}: {
  item: ScanListItem | undefined;
  qrId: string;
  inAuditSession: boolean;
  isSavingScan?: (assetId: string) => boolean;
  isScanConfirmed?: (assetId: string) => boolean;
}): ScanRemovalPlan {
  const assetId = item?.data?.id;
  if (assetId && isSavingScan?.(assetId)) return { kind: "wait" };
  if (!inAuditSession || item?.type !== "asset" || !assetId || item.error) {
    return { kind: "listOnly" };
  }
  const form = new FormData();
  form.append("intent", "remove-scan");
  form.append("assetId", assetId);
  form.append("qrId", qrId);
  if (!isScanConfirmed?.(assetId)) form.append("unconfirmed", "true");
  return { kind: "send", assetId, form };
}

/**
 * What saving a count from the count prompt does:
 * - `refused`: the asset's scan was refused for good, so the count is not
 *   kept and `message` says how to retry (see {@link refusedRecountMessage});
 * - `save`: `count` goes into `auditCountsAtom`, unsaved until the hook sends
 *   it. For a saved scan (a recount), `heldCount` is the count the audit held
 *   before this one, read before it is written over, so the hook can put it
 *   back if the server refuses the recount; it is absent for a first count.
 */
export type CountSavePlan =
  | { kind: "refused"; message: string }
  | { kind: "save"; count: AuditCount; heldCount?: number | null };

/**
 * Decides what saving a count does (see {@link CountSavePlan}).
 *
 * @param args.prompt - the open count prompt
 * @param args.foundQuantity - the count entered
 * @param args.auditCounts - `auditCountsAtom` before this count
 * @param args.refusedScans - refused scans by asset id, with the server's message
 * @param args.isSaved - the asset's scan is saved, so this is a recount
 * @returns the plan
 */
export function countSavePlan({
  prompt,
  foundQuantity,
  auditCounts,
  refusedScans,
  isSaved,
}: {
  prompt: Pick<
    AuditCountPrompt,
    "assetId" | "expectedQuantity" | "unitOfMeasure"
  >;
  foundQuantity: number;
  auditCounts: Readonly<Record<string, AuditCount | undefined>>;
  refusedScans: ReadonlyMap<string, string>;
  isSaved: boolean;
}): CountSavePlan {
  const refusal = refusedRecountMessage(prompt.assetId, refusedScans);
  if (refusal) return { kind: "refused", message: refusal };
  const count: AuditCount = {
    expectedQuantity: prompt.expectedQuantity,
    foundQuantity,
    unitOfMeasure: prompt.unitOfMeasure,
    unsaved: true,
  };
  if (!isSaved) return { kind: "save", count };
  return {
    kind: "save",
    count,
    heldCount: auditCounts[prompt.assetId]?.foundQuantity ?? null,
  };
}
