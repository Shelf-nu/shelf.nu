import type React from "react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { useFetcher, useRevalidator } from "react-router";
import { z } from "zod";
import {
  auditCountPromptAtom,
  auditCountsAtom,
  auditSessionAtom,
  clearScannedItemsAtom,
  auditAssetMetaAtom,
  mergeAuditCountsAtom,
  lastDuplicateScanAtom,
  removeMultipleScannedItemsAtom,
  removeScannedItemAtom,
  scannedItemsAtom,
  type AuditScannedItem,
  type AuditSessionInfo,
  type ScanListItems,
} from "~/atoms/qr-scanner";
import { buildAuditBlockers } from "~/components/audit/audit-blockers";
import {
  completeAuditDisabledReason,
  hasUnsavedCounts,
  recountPromptFor,
  scanRemovalPlan,
  scansOnList,
} from "~/components/audit/audit-count-flow";
import {
  getPendingAuditAssets,
  renderAuditPendingRows,
  renderAuditScannedRows,
} from "~/components/audit/audit-item-row";
import {
  refusedRemovalMessage,
  reloadWouldLoseWork,
} from "~/components/audit/audit-remove-scan";
import CompleteAuditDialog from "~/components/audit/complete-audit-dialog";
import {
  createBlockers,
  type BlockerConfig,
} from "~/components/scanner/drawer/blockers-factory";
import ConfigurableDrawer from "~/components/scanner/drawer/configurable-drawer";
import { ScanItemGroup } from "~/components/scanner/drawer/scan-item-group";
import { Button } from "~/components/shared/button";
import { Progress } from "~/components/shared/progress";
import { Spinner } from "~/components/shared/spinner";
import { useCompletionResultRefresh } from "~/hooks/use-completion-result-refresh";
import { SHARED_AUDIT_COMPLETION_MESSAGE } from "~/modules/audit/completion-policy";
import type { AuditResult } from "~/modules/audit/quantity";
import {
  auditDrawerResult,
  describeDrawerUnits,
} from "~/modules/audit/quantity";
import { tw } from "~/utils/tw";

const AuditSchema = z.object({
  intent: z.string(),
  auditSessionId: z.string(),
  foundAssetCount: z.string().optional(),
  missingAssetCount: z.string().optional(),
  unexpectedAssetCount: z.string().optional(),
});

export type AuditDrawerStats = {
  totalExpected: number;
  foundCount: number;
  missingCount: number;
  unexpectedCount: number;
};

type AdditionalBlockerFactoryArgs = {
  items: ScanListItems;
  removeItems: (ids: string[]) => void;
  removeItem: (id: string) => void;
  expectedAssetIds: Set<string>;
};

type AuditDrawerProps = {
  contextLabel: string;
  contextName: string;
  expectedAssets: AuditScannedItem[];
  /**
   * Whether the audit is completed, which decides how a row left MISSING
   * without a count reads (see `totalAuditUnits`).
   */
  isAuditCompleted?: boolean;
  /**
   * The audit's saved result (`getAuditResult`, from the audit layout's
   * loader). The Complete Audit dialog shows it: it is what completing
   * records, other auditors' scans included. The loader does not re-run after
   * a scan saved here (see the layout's `shouldRevalidate`), so the drawer
   * revalidates it when the dialog opens.
   */
  savedResult?: AuditResult;
  /** Whether the caller may complete this audit (see `completion-policy`). */
  canComplete: boolean;
  /** Whether several people are assigned, for the Complete Audit dialog. */
  isShared: boolean;
  /** Assignees without a recorded scan, for the Complete Audit dialog. */
  assigneesWithoutScans?: string[];
  pendingScanCount?: number;
  /**
   * Names of the scans whose save failed and is being retried; the reason
   * Complete Audit is held names them and says removing a row frees it.
   */
  failingScanNames?: string[];
  /**
   * Names of the saved scans whose new count failed to save and is being
   * retried; the reason offers a reload, never removing the row.
   */
  failingRecountNames?: string[];
  isLoading?: boolean;
  defaultExpanded?: boolean;
  className?: string;
  style?: React.CSSProperties;
  headerContent?: React.ReactNode;
  portalContainer?: HTMLElement;
  onScanRemoved?: (assetId: string) => void;
  /**
   * Whether this asset's save request is on its way. Its row can't be
   * removed until that save answers: a removal sent earlier could reach the
   * server first, find nothing, and leave the scan saved.
   */
  isSavingScan?: (assetId: string) => boolean;
  /**
   * Whether this page saw the asset's scan saved. A removal of any other scan
   * (one whose save failed and is retried) is sent `unconfirmed`, so the
   * server removes it only if the caller recorded it.
   */
  isScanConfirmed?: (assetId: string) => boolean;
  getAdditionalBlockers?: (
    args: AdditionalBlockerFactoryArgs
  ) => BlockerConfig[];
  emptyStateContent?: (args: {
    expanded: boolean;
    auditSession: AuditSessionInfo;
    stats: AuditDrawerStats;
    contextLabel: string;
    contextName: string;
  }) => React.ReactNode;
};

/**
 * Custom footer form for audit drawer that includes Cancel button and Complete
 * Audit dialog, or the reason the caller may not complete the audit
 */
function AuditDrawerFooter({
  canComplete,
  isShared,
  assigneesWithoutScans,
  disabled,
  disabledReason,
  auditName,
  portalContainer,
  result,
  isResultUpdating,
  expanded,
  onDialogOpenChange,
}: {
  canComplete: boolean;
  isShared: boolean;
  assigneesWithoutScans?: string[];
  disabled: boolean;
  /** Why completion is disabled, for the open dialog to show. */
  disabledReason: string | null;
  auditName: string;
  portalContainer?: HTMLElement;
  /** What the audit holds right now, for the dialog's summary. */
  result: AuditResult;
  /** The saved result is being read again, so `result` may be older. */
  isResultUpdating: boolean;
  expanded: boolean;
  /** Called when the Complete Audit dialog opens or closes. */
  onDialogOpenChange?: (open: boolean) => void;
}) {
  return (
    <div
      className={tw(
        "flex w-full items-center gap-2 border-t border-gray-200 bg-white p-3",
        expanded && "sticky bottom-0"
      )}
    >
      {canComplete ? null : (
        <p className="text-sm text-gray-600">
          {SHARED_AUDIT_COMPLETION_MESSAGE}
        </p>
      )}
      {/* Close button */}
      <Button type="button" variant="secondary" to=".." className="ml-auto">
        Close
      </Button>
      {/* Complete Audit dialog trigger */}
      {canComplete ? (
        <CompleteAuditDialog
          disabled={disabled}
          disabledReason={disabledReason}
          auditName={auditName}
          portalContainer={portalContainer}
          // The scan route's client action reads the intent from the URL.
          intentInActionUrl
          result={result}
          isShared={isShared}
          assigneesWithoutScans={assigneesWithoutScans}
          isResultUpdating={isResultUpdating}
          onOpenChange={onDialogOpenChange}
        />
      ) : null}
    </div>
  );
}

/** Props for {@link AuditDrawerTitle}. */
type AuditDrawerTitleProps = {
  /** Human-readable name of the audited context (location/kit/selection). */
  contextName: string;
  /** What the audit holds right now, from `summarizeAudit`. */
  result: AuditResult;
  /** Count of resolved scans still being persisted to the database. */
  pendingScanCount: number;
};

/**
 * Drawer title shown while an audit session is active: a summary line plus
 * either a "saving scans" indicator (while persists are in flight) or a
 * progress bar of scanned-vs-expected assets. A pool counted below what was
 * expected is scanned, but reads as counted short, not as found.
 *
 * @param props - See {@link AuditDrawerTitleProps}.
 * @returns The active-audit drawer title node.
 */
function AuditDrawerTitle({
  contextName,
  result,
  pendingScanCount,
}: AuditDrawerTitleProps) {
  const units = result.units;
  return (
    <div className="text-right">
      <span className="block text-gray-600">
        Audit: {contextName} • {result.found}/{result.expected} found
        {result.countedShort > 0 && ` • ${result.countedShort} counted short`}
        {result.unexpected > 0 && ` • ${result.unexpected} unexpected`}
      </span>
      {units ? (
        <span className="block text-xs text-gray-500">
          {describeDrawerUnits(units)}
        </span>
      ) : null}
      {pendingScanCount > 0 ? (
        <span className="flex items-center gap-1.5 text-xs text-gray-500">
          Saving scans: {pendingScanCount} remaining
          <Spinner className="size-3" />
        </span>
      ) : (
        <span className="flex h-5 flex-col justify-center font-medium text-gray-900">
          <Progress
            aria-label={`Audit progress: ${result.located} of ${result.expected} assets scanned`}
            value={
              result.expected > 0 ? (result.located / result.expected) * 100 : 0
            }
          />
        </span>
      )}
    </div>
  );
}

/** Props for {@link AuditDrawerEmptyState}. */
type AuditDrawerEmptyStateProps = {
  /** Whether the drawer is currently expanded (affects copy + extra panel). */
  expanded: boolean;
  /**
   * Optional caller-provided empty-state renderer. When present it takes
   * precedence over the default empty state below.
   */
  customEmptyState?: AuditDrawerProps["emptyStateContent"];
  /** The active audit session, or `null` when none is in progress. */
  auditSession: AuditSessionInfo;
  /** Aggregate audit counts, surfaced in the expanded info panel. */
  stats: AuditDrawerStats;
  /** Label of the audited context type (e.g. "Location"). */
  contextLabel: string;
  /** Human-readable name of the audited context. */
  contextName: string;
};

/**
 * Empty-state content for the audit drawer. Delegates to a caller-provided
 * renderer when supplied; otherwise renders the default prompt (plus, when
 * expanded during an active session, a small audit summary panel).
 *
 * @param props - See {@link AuditDrawerEmptyStateProps}.
 * @returns The empty-state node.
 */
function AuditDrawerEmptyState({
  expanded,
  customEmptyState,
  auditSession,
  stats,
  contextLabel,
  contextName,
}: AuditDrawerEmptyStateProps) {
  if (customEmptyState) {
    return customEmptyState({
      expanded,
      auditSession,
      stats,
      contextLabel,
      contextName,
    });
  }

  return (
    <div className="py-8 text-center">
      <p className="text-gray-500">
        {expanded
          ? `No assets scanned yet. Start scanning to audit this ${contextLabel.toLowerCase()}.`
          : `Scan assets to audit this ${contextLabel.toLowerCase()}...`}
      </p>
      {auditSession && expanded && (
        <div className="mt-4 rounded-lg bg-blue-50 p-3">
          <p className="text-sm text-blue-700">
            Audit: <strong>{contextName}</strong>
          </p>
          <p className="mt-1 text-xs text-blue-600">
            Expected: {stats.totalExpected} • Found: {stats.foundCount} •
            Unexpected: {stats.unexpectedCount}
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * Bottom drawer for an in-progress audit scan session.
 *
 * Renders the live list of scanned items (via {@link AuditItemRow}) and the
 * still-expected-but-unscanned assets (via {@link AuditPendingRow}), a progress
 * title, an empty state, and a footer with completion controls — all inside a
 * shared `ConfigurableDrawer`. Reads scan state from the audit Jotai atoms.
 *
 * @param props - See {@link AuditDrawerProps}.
 * @param props.contextLabel - Entity-type label for the audit (e.g. "Location").
 * @param props.contextName - Name of the entity being audited.
 * @param props.expectedAssets - Assets expected to be found in this audit.
 * @param props.pendingScanCount - Count of scans still being processed.
 * @param props.failingScanNames - Scans whose save is failing and retried.
 * @param props.failingRecountNames - Saved scans whose recount is failing.
 * @param props.onScanRemoved - Called when a scanned item is removed from the list.
 * @param props.isSavingScan - Whether an asset's save request is on its way.
 * @param props.isScanConfirmed - Whether this page saw an asset's scan saved.
 * @param props.getAdditionalBlockers - Supplies extra "cannot complete" blockers.
 * @param props.emptyStateContent - Overrides the default empty-state render.
 * @returns The audit scan drawer.
 */
export default function AuditDrawer({
  contextLabel,
  contextName,
  expectedAssets,
  isAuditCompleted = false,
  savedResult,
  canComplete,
  isShared,
  assigneesWithoutScans,
  pendingScanCount = 0,
  failingScanNames,
  failingRecountNames,
  isLoading,
  defaultExpanded,
  className,
  style,
  headerContent,
  portalContainer,
  onScanRemoved,
  isSavingScan,
  isScanConfirmed,
  getAdditionalBlockers,
  emptyStateContent,
}: AuditDrawerProps) {
  const items = useAtomValue(scannedItemsAtom);
  const auditSession = useAtomValue(auditSessionAtom);
  const duplicateScan = useAtomValue(lastDuplicateScanAtom);

  /** Duration of the row-highlight animation after a duplicate scan. */
  const HIGHLIGHT_DURATION_MS = 2500;

  /**
   * Derive the currently highlighted row at render time from the duplicate
   * scan atom's timestamp — if the timestamp is within the highlight window
   * we show the highlight, otherwise we don't. The companion effect only
   * schedules a single re-render at the window boundary via an "expiry"
   * counter bump, so no cascading state transitions happen in reaction to
   * the atom change.
   */
  const [, setHighlightExpiryTick] = useState(0);
  const now = Date.now();
  const highlightedQrId =
    duplicateScan && now - duplicateScan.timestamp < HIGHLIGHT_DURATION_MS
      ? duplicateScan.qrId
      : null;

  useEffect(() => {
    if (!duplicateScan) return;
    const remaining =
      HIGHLIGHT_DURATION_MS - (Date.now() - duplicateScan.timestamp);
    if (remaining <= 0) return;
    const timer = setTimeout(() => {
      // Single state update — forces a re-render so the derived
      // `highlightedQrId` above becomes `null`.
      setHighlightExpiryTick((tick) => tick + 1);
    }, remaining);
    return () => clearTimeout(timer);
    // `highlightExpiryTick` intentionally excluded — it only exists to force
    // re-renders when the highlight window ends and does not affect
    // scheduling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duplicateScan]);
  const auditAssetMeta = useAtomValue(auditAssetMetaAtom);
  const auditCounts = useAtomValue(auditCountsAtom);
  const mergeAuditCounts = useSetAtom(mergeAuditCountsAtom);
  const setCountPrompt = useSetAtom(auditCountPromptAtom);
  const clearList = useSetAtom(clearScannedItemsAtom);
  const removeItem = useSetAtom(removeScannedItemAtom);
  const removeItemsFromList = useSetAtom(removeMultipleScannedItemsAtom);
  const removeScanFetcher = useFetcher();
  const revalidator = useRevalidator();
  // The Complete Audit dialog's saved result is read fresh when it opens and
  // for scans saved while it is open; completion waits for the latest read.
  const {
    isRefreshing: isRefreshingResult,
    onDialogOpenChange: handleCompleteDialogOpenChange,
  } = useCompletionResultRefresh({
    pendingScanCount,
    revalidate: revalidator.revalidate,
  });
  // A caller who may no longer complete loses the dialog without closing it.
  useEffect(() => {
    if (!canComplete) handleCompleteDialogOpenChange(false);
  }, [canComplete, handleCompleteDialogOpenChange]);
  // The server's reason when it refused a removal: the list may be out of
  // date until the page is reloaded. It belongs to the list on screen, so a
  // change of audit (which rebuilds the list from the server) clears it.
  const [removeRefusal, setRemoveRefusal] = useState<string | null>(null);
  useEffect(() => {
    setRemoveRefusal(null);
  }, [auditSession?.id]);
  // The audit the last removal was sent for, and the last answer read, so an
  // answer is read once and only shown on the audit that sent the removal. A
  // new removal replaces the fetcher's request, so the answer read here is
  // always the last removal's.
  const removalAuditIdRef = useRef<string | undefined>(undefined);
  const readRemoveAnswerRef = useRef<unknown>(undefined);
  const removeAnswer = removeScanFetcher.data;
  useEffect(() => {
    if (
      removeScanFetcher.state !== "idle" ||
      removeAnswer === undefined ||
      removeAnswer === readRemoveAnswerRef.current
    ) {
      return;
    }
    readRemoveAnswerRef.current = removeAnswer;
    const message = refusedRemovalMessage(removeAnswer);
    if (message && removalAuditIdRef.current === auditSession?.id) {
      setRemoveRefusal(message);
    }
  }, [removeScanFetcher.state, removeAnswer, auditSession?.id]);

  // Show location when the audit is not already scoped to a specific location
  const showLocation = contextLabel.toLowerCase() !== "location";

  const expectedAssetIds = useMemo(
    () => new Set(expectedAssets.map((asset) => asset.id)),
    [expectedAssets]
  );

  // The scans the audit holds or is saving (`scansOnList`): a row with an
  // error, such as a scan the server refused, counts nowhere.
  const drawerScans = useMemo(() => scansOnList(items), [items]);

  // Ids of the scanned assets, for quick lookup.
  const scannedAssetIds = useMemo(
    () => new Set(drawerScans.map((scan) => scan.assetId)),
    [drawerScans]
  );

  const result = useMemo(
    () =>
      auditDrawerResult({
        expectedAssets,
        scans: drawerScans,
        auditCounts,
        isAuditCompleted,
      }),
    [drawerScans, expectedAssets, auditCounts, isAuditCompleted]
  );

  // What completing the audit would record, for the Complete Audit dialog:
  // the saved result when the page has it, else the drawer's rows with those
  // saved FOUND elsewhere. The title keeps the drawer's own progress.
  const completionResult = useMemo(
    () =>
      savedResult ??
      auditDrawerResult({
        expectedAssets,
        scans: drawerScans,
        auditCounts,
        isAuditCompleted,
        auditWide: true,
      }),
    [savedResult, drawerScans, expectedAssets, auditCounts, isAuditCompleted]
  );

  const stats: AuditDrawerStats = useMemo(
    () => ({
      totalExpected: result.expected,
      foundCount: result.located,
      missingCount: result.missing,
      unexpectedCount: result.unexpected,
    }),
    [result]
  );

  /** Opens the count dialog to correct a scanned quantity-tracked row. */
  const handleEditCount = useCallback(
    (qrId: string) => {
      const data = items[qrId]?.data;
      const assetId = data?.id;
      if (!assetId) return;
      const prompt = recountPromptFor({
        assetId,
        qrId,
        assetTitle: data && "title" in data ? data.title : "Asset",
        auditCounts,
        expectedAssetIds,
      });
      if (prompt) setCountPrompt(prompt);
    },
    [items, auditCounts, expectedAssetIds, setCountPrompt]
  );

  const formData = useMemo(() => {
    if (!auditSession) return {};
    return {
      intent: "complete-audit",
      auditSessionId: auditSession.id,
      foundAssetCount: String(stats.foundCount),
      missingAssetCount: String(stats.missingCount),
      unexpectedAssetCount: String(stats.unexpectedCount),
    };
  }, [auditSession, stats]);

  const auditTitle = useMemo(() => {
    if (!auditSession) {
      return contextLabel;
    }
    return (
      <AuditDrawerTitle
        contextName={contextName}
        result={result}
        pendingScanCount={pendingScanCount}
      />
    );
  }, [contextLabel, contextName, auditSession, pendingScanCount, result]);

  const { Blockers, hasBlockers } = useMemo(() => {
    // Unexpected assets are findings and never block; kits and codes that
    // resolved to nothing do (see `buildAuditBlockers`).
    const baseBlockers: BlockerConfig[] = buildAuditBlockers({
      items,
      removeItems: removeItemsFromList,
    }).blockerConfigs;

    const additionalBlockers = getAdditionalBlockers
      ? getAdditionalBlockers({
          items,
          removeItems: removeItemsFromList,
          removeItem,
          expectedAssetIds,
        })
      : [];

    const allBlockers = [...baseBlockers, ...additionalBlockers];
    const [hasActiveBlockers, BlockersComponent] = createBlockers({
      blockerConfigs: allBlockers,
    });
    return {
      Blockers: BlockersComponent,
      hasBlockers: hasActiveBlockers,
    };
  }, [
    getAdditionalBlockers,
    items,
    removeItemsFromList,
    removeItem,
    expectedAssetIds,
  ]);

  /**
   * Persist the removal of a scanned asset (when part of an audit session) and
   * drop it from the local scanned-items list.
   */
  const handleRemove = useCallback(
    (qrId: string) => {
      const scannedItem = items[qrId];
      const plan = scanRemovalPlan({
        item: scannedItem,
        qrId,
        inAuditSession: Boolean(auditSession),
        isSavingScan,
        isScanConfirmed,
      });
      if (plan.kind === "wait") return;
      if (plan.kind === "send" && auditSession) {
        const formData = plan.form;
        removalAuditIdRef.current = auditSession.id;
        void removeScanFetcher.submit(formData, {
          method: "post",
          action: `/audits/${auditSession.id}/scan`,
        });

        onScanRemoved?.(plan.assetId);

        // The server clears the row's count with the scan.
        const count = auditCounts[plan.assetId];
        if (count) {
          mergeAuditCounts({
            [plan.assetId]: {
              ...count,
              foundQuantity: null,
              unsaved: false,
            },
          });
        }
      }

      removeItem(qrId);
    },
    [
      auditSession,
      auditCounts,
      items,
      mergeAuditCounts,
      onScanRemoved,
      isSavingScan,
      isScanConfirmed,
      removeItem,
      removeScanFetcher,
    ]
  );

  /**
   * Renders the list as two foldable groups, the same as the booking scan
   * drawers: "Scanned this session" (each row keeps its Expected / Unexpected
   * badge; reopens on a new scan) and "Pending" (expected assets not scanned
   * yet). A group with nothing in it is not rendered.
   */
  const renderGroups = (): ReactNode => {
    const rowArgs = {
      items,
      expectedAssets,
      scannedAssetIds,
      onRemove: handleRemove,
      highlightedQrId,
      auditSession,
      expectedAssetIds,
      auditAssetMeta,
      showLocation,
      auditCounts,
      onEditCount: handleEditCount,
      isSavingScan,
    };
    const scannedCount = Object.keys(items).length;
    const pendingCount = getPendingAuditAssets({
      expectedAssets,
      scannedAssetIds,
    }).length;

    return (
      <>
        {scannedCount > 0 ? (
          <ScanItemGroup
            label="Scanned this session"
            count={scannedCount}
            tone="active"
            openWhenCountGrows
          >
            {renderAuditScannedRows(rowArgs)}
          </ScanItemGroup>
        ) : null}
        {pendingCount > 0 ? (
          <ScanItemGroup label="Pending" count={pendingCount} tone="muted">
            {renderAuditPendingRows(rowArgs)}
          </ScanItemGroup>
        ) : null}
      </>
    );
  };

  // Completing with nothing scanned is legal: it marks every expected asset
  // missing. The CompleteAuditDialog this drawer submits through states that
  // outcome before anything is committed, so the button itself stays enabled.
  //
  // A count the auditor entered but the server has not saved yet also holds
  // completion: completing first would print the previous count. So does a
  // refused removal: the list may be out of date, and the completion would
  // confirm its totals. A reload clears it.
  // Also while a scan or a removal is still being saved: the dialog shows the
  // saved result, which does not hold it yet.
  const waitReason = completeAuditDisabledReason({
    removeRefusal,
    pendingScanCount,
    isRemovingScan: removeScanFetcher.state !== "idle",
    hasUnsavedCount: hasUnsavedCounts(auditCounts, scannedAssetIds),
    failingScanNames,
    failingRecountNames,
    isRefreshingResult,
  });
  const shouldDisableSubmit =
    hasBlockers || !auditSession || waitReason !== null;

  return (
    <ConfigurableDrawer
      schema={AuditSchema}
      formData={formData}
      items={items}
      onClearItems={clearList}
      title={auditTitle}
      isLoading={isLoading}
      renderGroups={renderGroups}
      Blockers={Blockers}
      disableSubmit={shouldDisableSubmit}
      defaultExpanded={defaultExpanded}
      className={className}
      style={style}
      emptyStateContent={(expanded) => (
        <AuditDrawerEmptyState
          expanded={expanded}
          customEmptyState={emptyStateContent}
          auditSession={auditSession}
          stats={stats}
          contextLabel={contextLabel}
          contextName={contextName}
        />
      )}
      // Render pending assets list even when no scans exist yet.
      renderWhenEmpty
      headerContent={headerContent}
      // Larger collapsed height to fit first item with larger header
      collapsedHeight={193}
      form={(expanded) => (
        <>
          {removeRefusal ? (
            <RemoveRefusalNotice
              message={removeRefusal}
              unsavedWork={
                removeScanFetcher.state !== "idle" ||
                reloadWouldLoseWork({
                  pendingScanCount,
                  items,
                  auditCounts,
                  listedAssetIds: scannedAssetIds,
                  isScanSaved: isScanConfirmed,
                })
              }
            />
          ) : null}
          <AuditDrawerFooter
            canComplete={canComplete}
            isShared={isShared}
            assigneesWithoutScans={assigneesWithoutScans}
            disabled={shouldDisableSubmit}
            disabledReason={waitReason}
            auditName={auditSession?.name || ""}
            portalContainer={portalContainer}
            result={completionResult}
            isResultUpdating={isRefreshingResult}
            expanded={expanded}
            // The saved result is not re-read after each scan (see the audit
            // layout's shouldRevalidate): read it fresh when the dialog opens.
            onDialogOpenChange={handleCompleteDialogOpenChange}
          />
        </>
      )}
    />
  );
}

/**
 * Says the server refused a removal, so the list may be out of date, and
 * offers a reload to show the audit as the server holds it. Reload is never
 * disabled: when work is still on its way to the server, the notice says a
 * reload now drops it, and the operator decides.
 *
 * @param props.message - The server's reason
 * @param props.unsavedWork - Whether a reload now would drop work not saved
 *   yet (a lookup, a scan, a count, or a removal still waiting)
 */
function RemoveRefusalNotice({
  message,
  unsavedWork,
}: {
  message: string;
  unsavedWork: boolean;
}) {
  return (
    <div
      role="alert"
      className="mx-3 mt-2 rounded border border-warning-300 bg-warning-25 px-3 py-2 text-[13px] text-warning-800"
    >
      <p className="font-semibold">The server refused to remove a scan.</p>
      <p>
        {message} The list may be out of date until you reload.
        {unsavedWork
          ? " Some scans or counts are not saved yet: wait for them, or a reload now drops them."
          : null}{" "}
        <Button
          type="button"
          variant="link"
          onClick={() => window.location.reload()}
          className="inline text-[13px] font-semibold text-warning-800 underline"
        >
          Reload
        </Button>
      </p>
    </div>
  );
}
