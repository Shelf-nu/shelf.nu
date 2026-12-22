import { useCallback, useEffect, useReducer, useRef } from "react";
import { type FetcherWithComponents } from "react-router";
import type {
  AuditCount,
  AuditSessionInfo,
  AuditScannedItem,
  ScanListItems,
} from "~/atoms/qr-scanner";
import { isQuantityTracked } from "~/modules/asset/utils";
import type { AuditScanCountRequired } from "~/modules/audit/service.server";
import type { AssetFromQr } from "~/routes/api+/get-scanned-item.$qrId";

/** First pause before a scan is sent again after a transient failure. */
const RETRY_BASE_MS = 1_000;
/** Longest pause between attempts after transient failures in a row. */
const RETRY_MAX_MS = 30_000;

/**
 * Whether a scanned item is a quantity-tracked asset, and so needs a count
 * before it is saved. Restored rows carry no asset type, so a count entry
 * (seeded from the audit's rows) also marks one.
 */
export function isQuantityScan(
  data: Pick<AssetFromQr, "id"> & { type?: unknown },
  auditCounts: Record<string, AuditCount>
): boolean {
  return (
    auditCounts[data.id] !== undefined ||
    isQuantityTracked(data as { type?: string | null })
  );
}

/**
 * Props for the audit scan persistence hook.
 */
type UseAuditScanPersistenceProps = {
  /** Current audit session info from atoms */
  auditSession: AuditSessionInfo | null;
  /** Map of scanned items from atoms */
  scannedItems: ScanListItems;
  /** List of expected assets for this audit */
  expectedAssets: AuditScannedItem[];
  /** React Router fetcher for submitting scans */
  scanPersistFetcher: FetcherWithComponents<unknown>;
  /** Ref tracking which items are already saved */
  persistedItemsRef: { current: Set<string> };
  /** Ref tracking which items are being saved */
  pendingPersistsRef: { current: Map<string, string> };
  /** Ref to prevent persistence during initial restoration */
  isRestoringRef: { current: boolean };
  /**
   * Unit counts keyed by assetId. A quantity-tracked scan is held back until
   * its entry has a `foundQuantity`, then sent with it.
   */
  auditCounts: Record<string, AuditCount>;
  /** Called when the server refuses a scan because it needs a count. */
  onCountRequired: (request: AuditScanCountRequired) => void;
  /**
   * Called when a quantity-tracked scan is saved, with the count the server
   * stored. That is the count sent, unless the server kept another (the audit
   * finished, or the scan was removed, before a recount landed, or another
   * scanner's first count claimed the row). The caller adopts it so the drawer
   * shows what is stored; `refused` is true in that case so it can say why.
   */
  onCountSaved: (
    assetId: string,
    foundQuantity: number | null,
    refused: boolean
  ) => void;
  /**
   * Called when the server refuses for good (no permission any more, the
   * audit archived: the response says `refused`) a recount of a scan the
   * audit already holds, with those assets, the server's message and the
   * count the audit holds for each. The scan stays saved; the caller puts
   * that count back. A refused scan that was never saved goes to
   * `onScanRefused` instead, with or without a count. A transient failure (a
   * 5xx) calls neither: it is retried and still holds completion.
   */
  onCountFailed?: (
    assetIds: string[],
    message: string,
    storedCounts: ReadonlyMap<string, number | null>
  ) => void;
  /**
   * Called when the server refuses a scan without a count with a final answer
   * (the response says `refused`: the asset is gone, no permission any more,
   * the audit archived), with those assets and the server's message. Like a
   * refused count, the scan is not sent again while it stays on the list, so
   * it cannot hold "Complete audit".
   */
  onScanRefused?: (assetIds: string[], message: string) => void;
  /**
   * Called when the save of a row removed while that save was on its way
   * comes back saved (see `holdRemovalWhileSaving`): the caller now sends the
   * removal the auditor asked for, through the drawer's removal path.
   */
  onHeldRemovalReady?: (assetId: string, qrId: string) => void;
};

/** What the persistence hook reports back to the drawer. */
export type AuditScanPersistence = {
  /**
   * Assets on the list whose scan the server refused with a final answer,
   * with the server's message. They are not sent again and are not waiting
   * to be saved. Removing the row clears the entry, so scanning the code
   * again sends it again.
   */
  refusedScans: ReadonlyMap<string, string>;
  /**
   * Sends a saved scan again, for a recount, with the count the audit holds
   * for it (read before the recount is written over it). If the server
   * refuses the recount for good, the scan stays saved and `onCountFailed`
   * gets that count back, so it is not taken for a refused scan.
   */
  resendSaved: (assetId: string, storedCount: number | null) => void;
  /**
   * Assets whose save has failed at least once for a transient reason and is
   * being retried after a pause. They still hold "Complete audit"; the
   * drawer says which ones, and that removing a row lets the audit complete.
   */
  failingAssetIds: string[];
  /**
   * Saved scans whose recount has failed at least once for a transient
   * reason and is being retried. Unlike `failingAssetIds`, removing such a
   * row would remove a scan the audit holds, so the drawer never offers that.
   */
  failingRecountAssetIds: string[];
  /**
   * Called when the auditor removes a row. If that row's save is on its way,
   * its removal is held, and the function returns true: the server removal
   * must not be sent yet. When the save answers, the removal is sent if it
   * saved the scan (`onHeldRemovalReady`); if it failed, nothing was saved,
   * so nothing is sent and the scan is not retried. A row with no save on its
   * way returns false: send its removal now.
   */
  holdRemovalWhileSaving: (assetId: string) => boolean;
};

/** The retry state of one scan whose save failed for a transient reason. */
type ScanRetry = {
  /** Transient failures in a row for this scan; sets the next pause. */
  failures: number;
  /** True until the pause's timer fires; a paused scan is not sent. */
  paused: boolean;
  /** The timer that ends the pause, while it runs. */
  timer: ReturnType<typeof setTimeout> | null;
};

/**
 * Hook to persist audit scans to the database after items are resolved.
 *
 * This hook:
 * - Watches for newly scanned items that have been resolved by GenericItemRow
 * - Submits them to the API to create AuditScan records
 * - Tracks which items are pending/persisted to avoid duplicates
 * - Skips persistence during initial restoration from the database
 *
 * The persistence only happens AFTER GenericItemRow has fetched the item data,
 * ensuring we have complete information before saving.
 *
 * @param auditSession - Current audit session info from atoms
 * @param scannedItems - Map of scanned items from atoms
 * @param expectedAssets - List of expected assets for this audit
 * @param scanPersistFetcher - React Router fetcher for submitting scans
 * @param persistedItemsRef - Ref tracking which items are already saved
 * @param pendingPersistsRef - Ref tracking which items are being saved
 * @param isRestoringRef - Ref to prevent persistence during initial restoration
 */
export function useAuditScanPersistence({
  auditSession,
  scannedItems,
  expectedAssets,
  scanPersistFetcher,
  persistedItemsRef,
  pendingPersistsRef,
  isRestoringRef,
  auditCounts,
  onCountRequired,
  onCountSaved,
  onCountFailed,
  onScanRefused,
  onHeldRemovalReady,
}: UseAuditScanPersistenceProps): AuditScanPersistence {
  // The count each in-flight scan carried, keyed by assetId. A recount saved
  // while that request is in flight differs from it, and the scan is sent again.
  const sentCountsRef = useRef(new Map<string, number | null>());
  const latestCountsRef = useRef(auditCounts);
  latestCountsRef.current = auditCounts;
  // Assets whose scan the server refused with a final answer, with its
  // message (see `refusedScans`).
  const refusedRef = useRef(new Map<string, string>());
  // The last response the result effect handled. Until it has handled the
  // current one, nothing new is submitted: the answer belongs to the scan in
  // `pendingPersistsRef`, and a scan submitted first would take it.
  const consumedDataRef = useRef<unknown>(undefined);
  // Saved scans being sent again with a recount, with the count the audit
  // holds for each (see `resendSaved`). Kept current: a recount the server
  // saves while a later one is queued becomes the held count.
  const resendingSavedRef = useRef(new Map<string, number | null>());
  // Rows removed while their save was on its way (see
  // `holdRemovalWhileSaving`), with the row's qrId the removal is sent for.
  const heldRemovalsRef = useRef(new Map<string, string>());
  // Bumped after we mutate `persistedItemsRef` or `refusedRef` so the
  // consuming component re-renders and any derived value (e.g.
  // pendingScanCount, read during render) reflects the new membership. Refs
  // alone don't trigger renders, so "Saving scans: N remaining" would not
  // move when the fetcher resolves.
  const [persistedVersion, bumpPersistedVersion] = useReducer(
    (n: number) => n + 1,
    0
  );
  // A scan whose save fails for a transient reason (a 5xx, or an answer of
  // no known shape) waits out its own pause, which doubles with each failure
  // in a row for that scan, from 1 s to 30 s. Only that scan waits: the next
  // unsaved scans are sent meanwhile, so one failing row never holds back the
  // others, and a server that keeps failing is not sent the same scan in a
  // tight loop (each attempt takes the audit's session lock). A success, a
  // final refusal or removing the row ends that scan's pause and resets it.
  const retriesRef = useRef(new Map<string, ScanRetry>());
  const clearRetry = useCallback((assetId: string) => {
    const retry = retriesRef.current.get(assetId);
    if (retry?.timer) clearTimeout(retry.timer);
    retriesRef.current.delete(assetId);
  }, []);
  const scheduleRetry = useCallback((assetId: string) => {
    const previous = retriesRef.current.get(assetId);
    if (previous?.timer) clearTimeout(previous.timer);
    const failures = (previous?.failures ?? 0) + 1;
    const delay = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
    const retry: ScanRetry = { failures, paused: true, timer: null };
    // The timer firing is what ends the pause, not the clock: a browser
    // timer can fire a moment before `Date.now()` reaches the deadline.
    retry.timer = setTimeout(() => {
      retry.paused = false;
      retry.timer = null;
      bumpPersistedVersion();
    }, delay);
    retriesRef.current.set(assetId, retry);
  }, []);
  useEffect(
    () => () => {
      retriesRef.current.forEach((retry) => {
        if (retry.timer) clearTimeout(retry.timer);
      });
    },
    []
  );
  /**
   * Monitor scanned items and persist new ones to the database.
   *
   * React Router fetchers are single-flight: each `.submit()` aborts any
   * in-flight request. So we only submit ONE item per effect run (when the
   * fetcher is idle). Subsequent renders will pick up the next item.
   */
  useEffect(() => {
    if (!auditSession || isRestoringRef.current) {
      return;
    }

    // A refused scan whose row was removed may be scanned again. Checked
    // whatever the fetcher is doing, so a row removed and scanned again while
    // a request is in flight is not still taken for the refused one.
    const listedAssetIds = new Set(
      Object.values(scannedItems).flatMap((item) =>
        item?.data?.id ? [item.data.id] : []
      )
    );
    refusedRef.current.forEach((_message, assetId) => {
      if (!listedAssetIds.has(assetId)) refusedRef.current.delete(assetId);
    });
    // Likewise a recount whose row was removed: scanning the code again is a
    // new scan, and its answer must not be taken for the recount's.
    resendingSavedRef.current.forEach((_stored, assetId) => {
      if (!listedAssetIds.has(assetId)) {
        resendingSavedRef.current.delete(assetId);
      }
    });
    // And a failing scan whose row was removed: its pause ends with it, and
    // the drawer re-renders so it no longer names it as failing.
    const unlistedRetries = [...retriesRef.current.keys()].filter(
      (assetId) => !listedAssetIds.has(assetId)
    );
    unlistedRetries.forEach(clearRetry);
    if (unlistedRetries.length > 0) bumpPersistedVersion();

    // Only submit when fetcher is idle to avoid aborting in-flight requests
    if (scanPersistFetcher.state !== "idle") {
      return;
    }

    // An answer not handled yet belongs to the scan that is pending: wait for
    // the result effect, which re-runs this one when it is done.
    if (
      scanPersistFetcher.data &&
      scanPersistFetcher.data !== consumedDataRef.current
    ) {
      return;
    }

    const expectedAssetIds = new Set(expectedAssets.map((asset) => asset.id));

    // Find the first un-persisted, resolved item and submit it
    for (const [qrId, item] of Object.entries(scannedItems)) {
      if (!item || !item.data || !item.type || item.error) {
        continue;
      }

      // Defensive: audits only track assets (kits have no AuditAsset
      // record and record-scan would reject/fail on a kit id, hanging the
      // retry loop forever). The normal path already keeps kits out of
      // `scannedItems` with `data` set (see the `rejectItemType` guard in
      // `generic-item-row.tsx`), but this check stands on its own so a
      // non-asset item can never be submitted here regardless of how it
      // entered the map.
      if (item.type !== "asset") {
        continue;
      }

      const assetId = item.data.id;

      // Skip if already persisted, being persisted, refused for good, or
      // waiting out the pause after a transient failure (its timer re-runs
      // this effect)
      if (
        persistedItemsRef.current.has(assetId) ||
        pendingPersistsRef.current.has(assetId) ||
        refusedRef.current.has(assetId) ||
        retriesRef.current.get(assetId)?.paused
      ) {
        continue;
      }

      // A quantity-tracked scan waits for the count dialog.
      const isQuantity = isQuantityScan(item.data, auditCounts);
      const foundQuantity = auditCounts[assetId]?.foundQuantity ?? null;
      if (isQuantity && foundQuantity === null) {
        continue;
      }

      // Mark as pending
      pendingPersistsRef.current.set(assetId, qrId);

      const isExpected = expectedAssetIds.has(assetId);

      const formData = new FormData();
      formData.append("auditSessionId", auditSession.id);
      formData.append("qrId", qrId);
      formData.append("assetId", assetId);
      formData.append("isExpected", String(isExpected));
      // Marks a client that asks for counts. A request without it comes from a
      // page loaded before audits counted units, and is recorded uncounted.
      formData.append("countAware", "1");
      if (isQuantity && foundQuantity !== null) {
        formData.append("foundQuantity", String(foundQuantity));
      }
      sentCountsRef.current.set(assetId, isQuantity ? foundQuantity : null);

      // Submit only one item per effect run — next render will handle the rest
      void scanPersistFetcher.submit(formData, {
        method: "POST",
        action: "/api/audits/record-scan",
      });
      return;
    }
  }, [
    scannedItems,
    auditSession,
    expectedAssets,
    scanPersistFetcher,
    persistedItemsRef,
    pendingPersistsRef,
    isRestoringRef,
    auditCounts,
    persistedVersion,
    clearRetry,
  ]);

  /**
   * Track fetcher state to mark scans as successfully persisted.
   * When the fetcher completes successfully, move assets from pending to persisted.
   */
  useEffect(() => {
    if (
      scanPersistFetcher.state === "idle" &&
      scanPersistFetcher.data &&
      scanPersistFetcher.data !== consumedDataRef.current
    ) {
      consumedDataRef.current = scanPersistFetcher.data;
      const data = scanPersistFetcher.data as
        | {
            success?: boolean;
            data?: { scanId?: string };
            foundQuantity?: number | null;
          }
        | (AuditScanCountRequired & { success: false })
        | { error?: string };

      // The answer for a row the auditor removed while it was on its way:
      // its held removal is sent if this saved the scan, and nothing else
      // happens for it (no count prompt, no refusal notice). The removal took
      // the row out of `pendingPersistsRef` and the list, so it is never
      // saved or retried here, and the effect has already dropped its pause.
      const isSaved = "success" in data && data.success === true;
      const heldRemovals = [...heldRemovalsRef.current];
      heldRemovalsRef.current.clear();
      if (isSaved) {
        heldRemovals.forEach(
          ([assetId, qrId]) => onHeldRemovalReady?.(assetId, qrId)
        );
      }

      if (heldRemovals.length > 0) {
        // One scan is sent at a time, so this answer is the held row's: a
        // count request or refusal is for a row that is gone, and nothing
        // else is applied.
        sentCountsRef.current.clear();
        bumpPersistedVersion();
      } else if ("status" in data && data.status === "count-required") {
        // Nothing was saved; the scan goes back to waiting for a count. A
        // final answer, so any pause after an earlier failure ends with it.
        pendingPersistsRef.current.forEach((_qrId, assetId) =>
          clearRetry(assetId)
        );
        pendingPersistsRef.current.clear();
        sentCountsRef.current.clear();
        bumpPersistedVersion();
        onCountRequired(data);
      } else if ("success" in data && data.success) {
        const storedCount =
          "foundQuantity" in data ? data.foundQuantity : undefined;
        pendingPersistsRef.current.forEach((_qrId, assetId) => {
          const sent = sentCountsRef.current.get(assetId);
          const current = latestCountsRef.current[assetId]?.foundQuantity;
          const isCount = sent !== undefined && sent !== null;
          // The server kept another count than the one sent.
          const keptOther =
            isCount && storedCount !== undefined && storedCount !== sent;
          if (
            !keptOther &&
            sent !== undefined &&
            current !== undefined &&
            current !== sent
          ) {
            // Recounted while this request was in flight: send it again. The
            // audit now holds this scan with the count it kept, so a refusal
            // of the resend is a refused recount that puts that count back.
            resendingSavedRef.current.set(
              assetId,
              storedCount !== undefined ? storedCount : sent ?? null
            );
            // The save went through, so this scan's pause is reset too.
            clearRetry(assetId);
            return;
          }
          persistedItemsRef.current.add(assetId);
          resendingSavedRef.current.delete(assetId);
          // Saved: only this scan's pause is reset.
          clearRetry(assetId);
          if (isCount) {
            onCountSaved(
              assetId,
              keptOther ? storedCount ?? null : sent,
              keptOther
            );
          }
        });
        pendingPersistsRef.current.clear();
        sentCountsRef.current.clear();
        // Force a re-render so consumers reading `persistedItemsRef.current`
        // during render (e.g. pendingScanCount) recompute.
        bumpPersistedVersion();
      } else if ("error" in data && data.error) {
        // eslint-disable-next-line no-console
        console.error("Failed to persist scan:", data.error);
        const isFinalRefusal = (data as { refused?: unknown }).refused === true;
        if (isFinalRefusal) {
          const refusal = (data as { error?: { message?: unknown } | null })
            .error;
          const message =
            typeof refusal?.message === "string"
              ? refusal.message
              : "The server refused it.";
          // A recount of a scan the audit holds: the scan stays saved, only
          // its new count was refused. Anything else was never saved: a
          // refused scan, whether or not it carried a first count.
          const refusedRecounts: string[] = [];
          const heldCounts = new Map<string, number | null>();
          const refusedScans: string[] = [];
          pendingPersistsRef.current.forEach((_qrId, assetId) => {
            // A final answer ends the scan's pause.
            clearRetry(assetId);
            if (resendingSavedRef.current.has(assetId)) {
              heldCounts.set(
                assetId,
                resendingSavedRef.current.get(assetId) ?? null
              );
              resendingSavedRef.current.delete(assetId);
              persistedItemsRef.current.add(assetId);
              refusedRecounts.push(assetId);
            } else {
              refusedRef.current.set(assetId, message);
              refusedScans.push(assetId);
            }
          });
          if (refusedRecounts.length > 0) {
            onCountFailed?.(refusedRecounts, message, heldCounts);
          }
          if (refusedScans.length > 0) {
            onScanRefused?.(refusedScans, message);
          }
        }
        // Clear pending: a transient failure is retried after a pause, a
        // refused scan is not retried.
        if (!isFinalRefusal) {
          pendingPersistsRef.current.forEach((_qrId, assetId) =>
            scheduleRetry(assetId)
          );
        }
        pendingPersistsRef.current.clear();
        sentCountsRef.current.clear();
        bumpPersistedVersion();
      } else {
        // An answer of no known shape: treat it as transient, so the scan is
        // sent again after a pause.
        pendingPersistsRef.current.forEach((_qrId, assetId) =>
          scheduleRetry(assetId)
        );
        pendingPersistsRef.current.clear();
        sentCountsRef.current.clear();
        bumpPersistedVersion();
      }
    }
  }, [
    scanPersistFetcher.state,
    scanPersistFetcher.data,
    persistedItemsRef,
    pendingPersistsRef,
    onCountRequired,
    onCountSaved,
    onCountFailed,
    onScanRefused,
    onHeldRemovalReady,
    scheduleRetry,
    clearRetry,
  ]);

  const holdRemovalWhileSaving = useCallback(
    (assetId: string) => {
      const qrId = pendingPersistsRef.current.get(assetId);
      if (qrId === undefined) return false;
      heldRemovalsRef.current.set(assetId, qrId);
      return true;
    },
    [pendingPersistsRef]
  );

  const resendSaved = useCallback(
    (assetId: string, storedCount: number | null) => {
      resendingSavedRef.current.set(assetId, storedCount);
      persistedItemsRef.current.delete(assetId);
      bumpPersistedVersion();
    },
    [persistedItemsRef]
  );

  // Scans whose save has failed for a transient reason and is being retried,
  // split by whether the audit already holds the scan (a recount) or not. A
  // save, a final answer or removing the row clears the entry.
  const failingAssetIds: string[] = [];
  const failingRecountAssetIds: string[] = [];
  retriesRef.current.forEach((_retry, assetId) => {
    (resendingSavedRef.current.has(assetId)
      ? failingRecountAssetIds
      : failingAssetIds
    ).push(assetId);
  });

  return {
    refusedScans: refusedRef.current,
    resendSaved,
    failingAssetIds,
    failingRecountAssetIds,
    holdRemovalWhileSaving,
  };
}
