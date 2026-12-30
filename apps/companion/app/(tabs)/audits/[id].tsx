import { useState, useCallback, useMemo, useRef, useEffect } from "react";
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  RefreshControl,
  Alert,
  Animated,
  type AccessibilityActionEvent,
} from "react-native";
import * as Haptics from "expo-haptics";
import { Image } from "expo-image";
import { useLocalSearchParams, useRouter, useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import {
  api,
  type AuditDetailResponse,
  type AuditExpectedAsset,
  type AuditScanData,
  type AuditAssetStatus,
  type AuditEvidenceResponse,
  type AuditEvidenceNote,
  type AuditEvidenceImage,
} from "@/lib/api";
import { useOrg } from "@/lib/org-context";
import { assetDetailHref } from "@/lib/asset-routes";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useDateFormatter } from "@/lib/use-date-formatter";
import { CompleteAuditSheet } from "@/components/audit/complete-audit-sheet";
import { EvidenceViewer } from "@/components/audit/evidence-viewer";
import {
  ASSET_DISPLAY_STATE_LABELS,
  auditCountLabel,
  AUDIT_ASSET_STATUS_LABELS,
  AUDIT_RESULT_LABELS,
  AUDIT_STATUS_LABELS,
  AUDIT_UNASSIGNED_LABELS,
  auditAssetStatusLabel,
  auditDeletedAssetLabel,
  isAuditCompleted,
} from "@shelf/labels";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { ErrorBoundary } from "@/components/error-boundary";
import { LinkedParagraph } from "@/components/links/linked-paragraph";
import { AuditDetailSkeleton } from "@/components/skeleton-loader";
import { useReducedMotion, announce } from "@/lib/a11y";
import {
  auditRowResultKey,
  auditRowResultLabel,
  auditRowsFromPayload,
  auditSummaryFigures,
  countLabelBeside,
  scannedPercent,
  type AuditRowResultKey,
} from "@/lib/audit-result";
import { auditRowStateWord } from "@/lib/out-of-service";

// ── Asset filter pills ──────────────────────────────────

const ASSET_FILTERS = [
  { label: "All", value: "ALL" },
  { label: AUDIT_ASSET_STATUS_LABELS.PENDING, value: "PENDING" },
  { label: AUDIT_ASSET_STATUS_LABELS.FOUND, value: "FOUND" },
  { label: AUDIT_ASSET_STATUS_LABELS.MISSING, value: "MISSING" },
  { label: AUDIT_ASSET_STATUS_LABELS.UNEXPECTED, value: "UNEXPECTED" },
] as const;

type AssetFilterValue = (typeof ASSET_FILTERS)[number]["value"];

/**
 * What the list says when a filter matches nothing.
 *
 * why a per-filter phrase and not `No ${label.toLowerCase()} assets`: that
 * template read "No not scanned assets" for the PENDING pill — and PENDING is
 * the pill a field worker lands on at the END of every audit, when everything
 * has been scanned. The other filters happened to survive the template, which
 * is exactly why it went unnoticed. Wording mirrors the web's
 * `getAuditFilterMetadata` empty states.
 */
const ASSET_FILTER_EMPTY_TEXT: Record<AssetFilterValue, string> = {
  ALL: "No assets in this audit",
  PENDING: "Nothing left to scan",
  FOUND: "No assets found yet",
  MISSING: "No missing assets",
  UNEXPECTED: "No unexpected assets",
};

/**
 * Whether an asset-status filter is meaningful for the given audit. An audit
 * that has not been CONCLUDED has "Not scanned" items but no Missing ones; a
 * completed one is the reverse. Shared by the filter pills and the derived
 * `effectiveFilter` (which clamps a now-hidden selection) so the visible pills
 * and the applied filter never drift.
 *
 * @param value - the filter being considered
 * @param audit - the audit session, read for its `completedAt` only
 * @returns true if the filter should be shown / is a valid selection
 */
function isAssetFilterVisible(
  value: AssetFilterValue,
  audit: { completedAt: string | null }
): boolean {
  // why: BOTH branches read `completedAt`, never the status, so the pills can
  // never disagree with the rows. `displayAssets` classifies an unscanned asset
  // as PENDING exactly when `completedAt` is null, so gating the pill on
  // status PENDING/ACTIVE hid it on an archived-cancelled audit that was still
  // showing "Not scanned" rows under All. Archiving a completed audit has the
  // mirror problem: the status changes but those assets are still missing.
  const isCompleted = isAuditCompleted(audit);
  return value === "MISSING"
    ? isCompleted
    : value === "PENDING"
    ? !isCompleted
    : true;
}

// ── Combined asset type for display ─────────────────────

type DisplayAsset = {
  id: string; // assetId or auditAssetId
  /**
   * The live asset this row opens. Null for a deleted asset: the scan still
   * lists it, but there is no asset detail left to navigate to.
   */
  assetId: string | null;
  name: string;
  mainImage: string | null;
  status: AuditAssetStatus;
  scannedAt: string | null;
  /**
   * The code that was scanned. Kept for rows whose asset has been deleted:
   * with the asset gone this and the snapshotted title are all that survive,
   * and the code is what matches a physical label. Null for ordinary rows.
   */
  scannedCode: string | null;
  /**
   * Context the field worker needs DURING the audit. All nullable —
   * server may omit when unknown (e.g. asset has no location set, asset
   * isn't in custody, older mobile client without these fields).
   */
  locationName: string | null;
  categoryName: string | null;
  custodianName: string | null;
  /**
   * The audit-asset row id, which keys this asset's evidence in the
   * `byAuditAsset` payload.
   *
   * Carried for every EXPECTED asset, scanned or not — evidence can be
   * attached without a scan. Null only for an unexpected asset the payload has
   * no expected row for.
   */
  auditAssetId: string | null;
  /** Counts from the detail payload — what the row advertises before any fetch. */
  notesCount: number;
  imagesCount: number;
  /**
   * What the row's meta line names first: "Archived" for an archived asset,
   * "Out of service" for one that is out of service, null otherwise
   * (`auditRowStateWord`). The row keeps its audit outcome as its badge.
   */
  stateWord: string | null;
  /** Units on a quantity-tracked row ("8 of 14 pcs"); null otherwise. */
  countLabel: string | null;
  /**
   * What the row's badge says: its status, or for a located pool, Counted
   * short or Not counted by its unit counts (`auditRowResultKey`). The filters
   * keep reading `status`, so "Found" still lists every located row, as the
   * web's "Found (any count)" does.
   */
  resultKey: AuditRowResultKey;
};

const auditAssetKeyExtractor = (item: DisplayAsset) => item.id;

/**
 * The audit detail route.
 *
 * A link or navigate to another audit while this one is on top of the stack
 * reuses this route with a new `id`. Keying the screen by `id` gives every
 * audit its own instance (error boundary included), so no data, filter or
 * reply still in flight from the previous audit carries over.
 */
export default function AuditDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return (
    <ErrorBoundary key={id} screenName="Audit Details">
      <AuditDetailContent id={id} />
    </ErrorBoundary>
  );
}

/**
 * The audit's progress, its expected assets with their scan state and
 * evidence, and the scan and complete actions.
 *
 * @param props.id - the audit to show
 */
function AuditDetailContent({ id }: { id: string }) {
  const router = useRouter();
  const { currentOrg } = useOrg();
  const { colors, auditStatusBadge, auditAssetStatusBadge } = useTheme();
  const { formatDateTime } = useDateFormatter();

  // ── Evidence (notes + photos recorded on this audit) ──
  //
  // why a separate fetch: this is the heavy half (image URLs, note bodies,
  // authors) and is only wanted once someone opens a row, so the detail
  // payload stays cheap.
  //
  // Re-fetched on every open, NOT cached for the life of the screen. The
  // first version cached it on the reasoning that "a completed audit's
  // evidence cannot change" — true of a completed one, but this screen also
  // serves ACTIVE audits, where the same person adds a photo and reopens the
  // sheet seconds later. They would have been shown the set from before their
  // own upload, with the row's count already disagreeing with it.
  //
  // Stale-while-revalidate: whatever was loaded stays on screen during the
  // refetch, so reopening a sheet never flashes empty.
  const [evidence, setEvidence] = useState<AuditEvidenceResponse | null>(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [openEvidence, setOpenEvidence] = useState<{
    auditAssetId: string | null;
    name: string;
  } | null>(null);

  /**
   * Which audit, in which workspace, the loaded evidence belongs to.
   *
   * why this is not optional: evidence is workspace data. Without it, cached
   * notes and photos survive a switch to another audit or another
   * organization and are shown under the new one — and a request started
   * before the switch can land after it and overwrite the new context with
   * the old one's rows. Both are cross-workspace disclosure, not just a
   * stale-cache annoyance.
   */
  const evidenceContext =
    currentOrg?.id && id ? `${currentOrg.id}:${id}` : null;

  /**
   * The evidence requests currently in the air, one entry per target.
   *
   * Does three jobs, which is why it is a map and not a flag:
   *
   * - **Dedupe.** A target already present is not fetched again.
   * - **Staleness.** A reply is applied only if its own controller is still
   *   the one registered for its target. Changing audit or workspace clears
   *   the map, so every reply in the air at that moment is discarded.
   * - **Cancellation.** Changing context or leaving the screen aborts the
   *   requests themselves, not merely their results — this screen survives a
   *   trip to the scanner, so an abandoned socket would otherwise stay open.
   *
   * Keyed by TARGET, never a single slot: concurrent fetches for different
   * rows are deliberate, and a shared key makes the older reply look stale, so
   * row A's evidence is thrown away whenever someone opens row B first.
   *
   * A ref, not state, so it cannot itself trigger a render or read stale
   * inside the callback.
   */
  const evidenceAborts = useRef(new Map<string, AbortController>());

  // Drop everything the moment the context changes, before any render can
  // show it. Clearing on arrival would be too late: the sheet would paint the
  // previous workspace's rows for a frame first.
  useEffect(() => {
    setEvidence(null);
    setEvidenceError(null);
    setEvidenceLoading(false);
    evidenceAborts.current.forEach((controller) => controller.abort());
    evidenceAborts.current.clear();
  }, [evidenceContext]);

  // Nothing in flight should outlive the screen.
  useEffect(() => {
    const inFlight = evidenceAborts.current;
    return () => {
      inFlight.forEach((controller) => controller.abort());
      inFlight.clear();
    };
  }, []);

  /**
   * Loads the evidence for ONE target: a single audited asset, or the audit
   * itself when `auditAssetId` is null.
   *
   * Scoped rather than audit-wide because the sheet shows one target at a
   * time. An audit-wide fetch returns every note and photo in the audit, so a
   * large audit would move thousands of rows on each open, over whatever
   * connection a stockroom has.
   *
   * Results merge into what is already held rather than replacing it, so
   * reopening a row keeps the rest of what has been loaded.
   */
  const loadEvidence = useCallback(
    async (auditAssetId: string | null) => {
      if (!currentOrg?.id || !id || !evidenceContext) return;
      // One fetch per target at a time; a fetch for a DIFFERENT target is
      // never blocked, nor discarded, by an older one still in flight.
      const requestFor = `${evidenceContext}:${auditAssetId ?? "general"}`;
      if (evidenceAborts.current.has(requestFor)) return;
      const controller = new AbortController();
      evidenceAborts.current.set(requestFor, controller);
      // Only show the spinner when there is nothing to show yet — on a refetch
      // the previous evidence stays put underneath.
      setEvidence((current) => {
        if (!current) setEvidenceLoading(true);
        return current;
      });
      setEvidenceError(null);
      const { data, error } = await api.auditEvidence(
        id,
        currentOrg.id,
        controller.signal,
        auditAssetId
      );
      // Still ours? Only a context change clears the map, so this is the
      // staleness test. Read it BEFORE releasing the entry, and release
      // unconditionally — a reply that returns early still has to drop its
      // controller or the map grows by one per superseded request.
      const isCurrent = evidenceAborts.current.get(requestFor) === controller;
      if (isCurrent) evidenceAborts.current.delete(requestFor);
      if (!isCurrent) return;
      if (error) setEvidenceError(error);
      else if (data) {
        setEvidence((current) => ({
          general:
            auditAssetId === null
              ? data.general
              : current?.general ?? { notes: [], images: [] },
          byAuditAsset: {
            ...(current?.byAuditAsset ?? {}),
            ...data.byAuditAsset,
          },
        }));
      }
      // Only when nothing else is still loading, or a fast reply for one row
      // would clear the spinner another row is still waiting behind.
      if (evidenceAborts.current.size === 0) setEvidenceLoading(false);
    },
    [currentOrg?.id, id, evidenceContext]
  );

  /** Opens the viewer for one asset, or for the audit itself (`null`). */
  const onEvidencePress = useCallback(
    (target: { auditAssetId: string | null; name: string }) => {
      setOpenEvidence(target);
      void loadEvidence(target.auditAssetId);
    },
    [loadEvidence]
  );

  const openEvidenceBucket: {
    notes: AuditEvidenceNote[];
    images: AuditEvidenceImage[];
  } = (() => {
    if (!evidence || !openEvidence) return { notes: [], images: [] };
    if (openEvidence.auditAssetId === null) return evidence.general;
    return (
      evidence.byAuditAsset[openEvidence.auditAssetId] ?? {
        notes: [],
        images: [],
      }
    );
  })();
  const styles = useStyles();

  // ── State ──────────────────────────────────────────────

  const [audit, setAudit] = useState<AuditDetailResponse["audit"] | null>(null);
  const [expectedAssets, setExpectedAssets] = useState<AuditExpectedAsset[]>(
    []
  );
  const [existingScans, setExistingScans] = useState<AuditScanData[]>([]);
  const [canScan, setCanScan] = useState(false);
  const [canComplete, setCanComplete] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isActioning, setIsActioning] = useState(false);
  const [showCompleteSheet, setShowCompleteSheet] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [assetFilter, setAssetFilter] = useState<AssetFilterValue>("ALL");

  // why: derive the *applied* filter rather than storing-then-resetting it.
  // The user's raw `assetFilter` selection can become invalid when the audit's
  // status changes while this screen is open — it completes (here, or via
  // another user + a focus refetch) or re-activates — and a pill vanishes
  // (PENDING drops on completion, MISSING on re-activation). Clamping to a
  // still-visible value at render keeps the applied filter and the pills in
  // lockstep with no effect at all — avoiding the state-syncing effect that
  // both depended on and wrote `assetFilter` (and re-ran on every refetch via
  // the `audit` object identity). When the filter becomes valid again the
  // selection naturally reapplies. (Codex + DonKoko review, PR #2583.)
  const effectiveFilter: AssetFilterValue =
    audit && isAssetFilterVisible(assetFilter, audit) ? assetFilter : "ALL";

  // Progress bar animation
  const reduceMotion = useReducedMotion();
  const progressAnim = useRef(new Animated.Value(0)).current;

  // Stale-while-revalidate — skip refetch if data is fresh (< 60s old)
  const hasFetched = useRef(false);
  const lastFetchedAt = useRef(0);
  // Set when a row opens its asset. The asset can be edited or deleted there,
  // so coming back refetches even inside the 60s window: otherwise the row
  // would show the details from before the fix the auditor just made.
  const returningFromAsset = useRef(false);
  // Scanning changes found counts and unit counts, so coming back from the
  // scanner always reloads, like coming back from an asset.
  const returningFromScanner = useRef(false);
  // Each fetch takes the next number, and only the newest one may write
  // state. A pull-to-refresh can still be in flight when a row opens its
  // asset; its answer must not overwrite the reload made on the way back.
  const latestRequestId = useRef(0);

  // ── Fetch ──────────────────────────────────────────────

  /**
   * Loads the audit and writes it into state.
   *
   * @returns true when this was the newest request, so the caller may record
   *   it as the latest load; false when it was cancelled or superseded
   */
  const fetchAudit = useCallback(async (): Promise<boolean> => {
    if (!id || !currentOrg) return false;
    const requestId = ++latestRequestId.current;
    const { data, error: fetchErr } = await api.audit(id, currentOrg.id);
    // A newer fetch started while this one was in flight: its answer wins.
    if (requestId !== latestRequestId.current) return false;
    // Request cancelled (navigation): ignore
    if (!data && !fetchErr) return false;
    if (fetchErr || !data) {
      setError(fetchErr || "Failed to load audit");
      return true;
    }
    setError(null);
    setAudit(data.audit);
    setExpectedAssets(data.expectedAssets);
    setExistingScans(data.existingScans);
    setCanScan(data.canScan);
    setCanComplete(data.canComplete);

    // Animate progress bar
    const summary = auditSummaryFigures(
      data.audit,
      auditRowsFromPayload(data.expectedAssets, data.existingScans)
    );
    const progress =
      summary.expected > 0 ? summary.located / summary.expected : 0;
    const progressTarget = Math.min(progress, 1);

    if (reduceMotion) {
      progressAnim.setValue(progressTarget);
    } else {
      Animated.timing(progressAnim, {
        toValue: progressTarget,
        duration: 600,
        useNativeDriver: false,
      }).start();
    }
    return true;
    // why: reduceMotion is captured by closure but only read on initial render path;
    // rebuilding fetchAudit when reduceMotion toggles would re-fire focus refetches
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, currentOrg, progressAnim]);

  useFocusEffect(
    useCallback(() => {
      if (!currentOrg) return;
      if (
        hasFetched.current &&
        !returningFromAsset.current &&
        !returningFromScanner.current &&
        Date.now() - lastFetchedAt.current < 60_000
      )
        return;
      returningFromAsset.current = false;
      returningFromScanner.current = false;
      if (!hasFetched.current) {
        setIsLoading(true);
      }
      fetchAudit()
        .then((isNewest) => {
          // A superseded fetch must not stamp the cache: the newer one owns it.
          if (!isNewest) return;
          lastFetchedAt.current = Date.now();
          hasFetched.current = true;
        })
        .finally(() => setIsLoading(false));
      // why: depend on org id (not full object) to avoid re-runs on identity-only changes
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentOrg?.id, fetchAudit])
  );

  const onRefresh = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setIsRefreshing(true);
    await fetchAudit();
    setIsRefreshing(false);
    announce("Content refreshed");
  };

  // ── Actions ────────────────────────────────────────────

  const handleStartScanning = () => {
    if (!id) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    returningFromScanner.current = true;
    router.push({
      pathname: "/(tabs)/audits/scan",
      params: { auditId: id },
    });
  };

  const handleCompleteAudit = () => {
    if (!audit || !currentOrg) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setShowCompleteSheet(true);
  };

  /**
   * Finish the audit, carrying the closing note when one was written.
   *
   * The sheet's own button is the confirmation and states the consequence for
   * unscanned assets, so nothing is stacked on top of this.
   */
  const performCompleteAudit = async (completionNote?: string) => {
    if (!audit || !currentOrg) return;
    setIsActioning(true);
    const timeZone = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      } catch {
        return "UTC";
      }
    })();

    const { error: err } = await api.completeAudit(currentOrg.id, {
      sessionId: audit.id,
      timeZone,
      completionNote,
    });
    setIsActioning(false);

    if (err) {
      Alert.alert("Error", err);
      return;
    }

    setShowCompleteSheet(false);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    // Refresh here, never from the alert: an alert raised while the sheet is
    // animating out can be dismissed with it, and the screen would keep
    // offering Complete on an audit that is already finished.
    void fetchAudit();
    Alert.alert("Audit Complete", `"${audit.name}" has been completed.`);
  };

  // ── Build display assets list ─────────────────────────

  // Memoised rather than a callback: both the list and the header count read
  // this every render, so a function would rebuild the whole expected+scan
  // merge twice per keystroke, filter tap and refresh tick.
  const displayAssets = useMemo((): DisplayAsset[] => {
    if (!audit) return [];

    // Build a map of scanned assets by assetId
    const scanMap = new Map<string, AuditScanData>();
    for (const scan of existingScans) {
      scanMap.set(scan.assetId, scan);
    }

    // why: an expected asset that hasn't been scanned is "Not scanned" while the
    // audit is still active (the field worker may yet find it) but becomes
    // "Missing" once the audit is completed (it's a real discrepancy). This
    // mirrors the unified web + companion vocabulary (@shelf/labels) — "Missing"
    // is reserved for completed audits, never shown mid-scan.
    // why: `completedAt`, not `status === "COMPLETED"` — archiving a completed
    // audit switches the status to ARCHIVED while keeping the completion
    // timestamp, and those assets are still genuinely missing.
    const notFoundStatus: AuditAssetStatus = isAuditCompleted(audit)
      ? "MISSING"
      : "PENDING";

    const items: DisplayAsset[] = [];

    // Expected assets
    for (const asset of expectedAssets) {
      const scan = scanMap.get(asset.id);
      items.push({
        id: asset.id,
        assetId: asset.id,
        name: asset.name,
        mainImage: asset.thumbnailImage || asset.mainImage,
        status: scan ? "FOUND" : notFoundStatus,
        scannedAt: scan?.scannedAt || null,
        scannedCode: null,
        locationName: asset.locationName ?? null,
        categoryName: asset.categoryName ?? null,
        custodianName: asset.custodianName ?? null,
        // Read the EXPECTED asset first, the scan only as a fallback. Evidence
        // does not require a scan — an auditor can photograph an empty shelf
        // from the web — so sourcing these from the scan alone left a row with
        // notes or photos looking empty and refusing to open. Both come from
        // the same `AuditAsset._count`, so a scanned row is unchanged.
        auditAssetId: asset.auditAssetId ?? scan?.auditAssetId ?? null,
        notesCount: asset.auditNotesCount ?? scan?.auditNotesCount ?? 0,
        imagesCount: asset.auditImagesCount ?? scan?.auditImagesCount ?? 0,
        stateWord: auditRowStateWord(asset),
        countLabel: auditCountLabel(
          {
            status: scan ? "FOUND" : notFoundStatus,
            expectedQuantity: asset.expectedQuantity,
            foundQuantity: asset.foundQuantity,
          },
          asset.unitOfMeasure
        ),
        resultKey: auditRowResultKey({
          status: scan ? "FOUND" : notFoundStatus,
          expectedQuantity: asset.expectedQuantity,
          foundQuantity: asset.foundQuantity,
        }),
      });
    }

    // Unexpected scans (not in expected assets)
    const expectedIds = new Set(expectedAssets.map((a) => a.id));
    for (const scan of existingScans) {
      if (!expectedIds.has(scan.assetId)) {
        /**
         * A scan with no matching expected row: either an asset that is not
         * part of the audit, or one that has since been DELETED.
         *
         * Deleting an asset cascades away its AuditAsset row and SetNulls the
         * scan's asset, so the scan survives pointing at nothing and can never
         * match the expected list. `assetDeleted` is what tells the two apart —
         * an empty title cannot, because a scan recorded before the title was
         * captured by value looks the same. Older servers omit the flag, so an
         * empty `assetId` stands in for it.
         */
        const isDeletedAsset = scan.assetDeleted || !scan.assetId;
        const snapshotTitle = scan.assetTitle?.trim();
        items.push({
          // A deleted asset's `assetId` is empty, so every such row would share
          // one key and collide in the list's keyExtractor. The scan ROW id is
          // the identity that survives the asset; `code` is nullable and
          // non-unique and `scannedAt` can collide, so they are a last resort
          // for servers that do not send the id. `||`, not `??`: the server
          // flattens a null code to "", which is not nullish and would swallow
          // the remaining fallback.
          id: isDeletedAsset
            ? `deleted:${scan.id || scan.code || scan.scannedAt}`
            : scan.assetId,
          assetId: isDeletedAsset ? null : scan.assetId,
          name: isDeletedAsset
            ? auditDeletedAssetLabel(snapshotTitle)
            : snapshotTitle || "Untitled asset",
          mainImage: null,
          // Expectedness comes from the server, never from membership of the
          // expected list: a deleted asset always lands in this branch, and the
          // server restores whether it belonged to the audit from the scan's
          // own snapshot. Deciding it here would report every deleted asset as
          // unexpected, contradicting the activity feed.
          status: scan.isExpected ? "FOUND" : "UNEXPECTED",
          scannedAt: scan.scannedAt,
          scannedCode: isDeletedAsset ? scan.code || null : null,
          // why: the scan payload carries the asset's location
          // (getAuditScans selects asset.location.name). Category and
          // custody are not fetched for scan records, so they stay null —
          // honest, and the UI omits only those two meta rows.
          locationName: scan.assetLocationName,
          categoryName: null,
          custodianName: null,
          auditAssetId: scan.auditAssetId,
          notesCount: scan.auditNotesCount,
          imagesCount: scan.auditImagesCount,
          stateWord: auditRowStateWord(scan),
          countLabel: auditCountLabel(
            {
              status: scan.isExpected ? "FOUND" : "UNEXPECTED",
              expectedQuantity: scan.expectedQuantity,
              foundQuantity: scan.foundQuantity,
            },
            scan.unitOfMeasure
          ),
          resultKey: auditRowResultKey({
            status: scan.isExpected ? "FOUND" : "UNEXPECTED",
            expectedQuantity: scan.expectedQuantity,
            foundQuantity: scan.foundQuantity,
          }),
        });
      }
    }

    return items;
  }, [audit, expectedAssets, existingScans]);

  const filteredAssets = useMemo((): DisplayAsset[] => {
    if (effectiveFilter === "ALL") return displayAssets;
    // Status encodes the audit state (PENDING while active, MISSING once
    // completed), so a direct match is unambiguous.
    return displayAssets.filter((a) => a.status === effectiveFilter);
  }, [displayAssets, effectiveFilter]);

  // Pushes the asset detail onto THIS stack (the Audits-mounted copy of the
  // Assets tab's screen), so the header back button, the iOS swipe and the
  // Android back button all pop straight back to this audit, with its filter
  // and scroll intact. The Assets tab's route would switch tabs instead, and
  // back would land on the Assets list. See lib/asset-routes.ts.
  const openAsset = useCallback(
    (assetId: string) => {
      returningFromAsset.current = true;
      router.push(assetDetailHref("audits", assetId));
    },
    [router]
  );

  // ── Render functions ──────────────────────────────────

  const renderAsset = useCallback(
    ({ item }: { item: DisplayAsset }) => {
      const badge = auditAssetStatusBadge[item.resultKey] ?? {
        bg: colors.backgroundTertiary,
        text: colors.muted,
      };

      // The key already encodes the audit state (PENDING while active, MISSING
      // once completed) and how a located pool reads, so its label is direct.
      const statusLabel = auditRowResultLabel(item.resultKey);

      // why: surfacing location / category / custodian inline removes
      // the field worker's reason to navigate away from the audit. Each
      // row tells them WHERE to look + WHAT KIND + WHO HAS IT without
      // a tap into the asset detail. Falls back gracefully when the
      // server omits a field (older mobile API responses).
      const metaParts: {
        icon: React.ComponentProps<typeof Ionicons>["name"];
        text: string;
      }[] = [];
      // The audit outcome keeps the badge; that the asset is archived or out
      // of service leads the meta line, so it is read before where it should
      // be.
      if (item.stateWord) {
        metaParts.push({
          icon:
            item.stateWord === ASSET_DISPLAY_STATE_LABELS.ARCHIVED
              ? "archive-outline"
              : "construct-outline",
          text: item.stateWord,
        });
      }
      if (item.countLabel) {
        // Not repeated when it says what the badge says ("Not counted").
        const countText = countLabelBeside(statusLabel, item.countLabel);
        if (countText) {
          metaParts.push({ icon: "layers-outline", text: countText });
        }
      }
      if (item.locationName) {
        metaParts.push({ icon: "location-outline", text: item.locationName });
      }
      if (item.categoryName) {
        metaParts.push({ icon: "pricetag-outline", text: item.categoryName });
      }
      if (item.custodianName) {
        metaParts.push({
          icon: "person-outline",
          text: `with ${item.custodianName}`,
        });
      }
      // why: a deleted asset has no location, category or custodian left. The
      // scanned code is what matches a physical label or finds the row in the
      // activity feed, so it takes the meta line those would have used.
      if (item.scannedCode) {
        metaParts.push({ icon: "qr-code-outline", text: item.scannedCode });
      }

      // why two numbers and not their sum: see scanned-items-list.tsx. The
      // sum changes for identical evidence depending on whether the auditor
      // typed a caption, so it cannot be compared between rows.
      const noteCount = item.notesCount;
      const photoCount = item.imagesCount;
      const hasEvidence =
        (noteCount > 0 || photoCount > 0) && item.auditAssetId !== null;
      const evidenceLabel = [
        noteCount > 0
          ? `${noteCount} ${noteCount === 1 ? "note" : "notes"}`
          : null,
        photoCount > 0
          ? `${photoCount} ${photoCount === 1 ? "photo" : "photos"}`
          : null,
      ]
        .filter(Boolean)
        .join(", ");
      // The card opens the asset, matching the web audit row where the title
      // links to the asset page: a field worker who finds a missing or
      // unexpected asset updates it from here. A deleted asset has no detail
      // left to open, so that row stays an inert summary and only its
      // evidence chip (below) is tappable.
      const assetId = item.assetId;
      const opensAsset = assetId !== null;
      const Card = opensAsset ? TouchableOpacity : View;
      const openEvidence = () =>
        onEvidencePress({
          auditAssetId: item.auditAssetId as string,
          name: item.name,
        });

      return (
        <Card
          style={styles.assetCard}
          {...(opensAsset
            ? {
                onPress: () => openAsset(assetId),
                activeOpacity: 0.7,
                accessibilityRole: "button" as const,
              }
            : { accessibilityRole: "summary" as const })}
          // why: React Native 0.81 treats a plain View as a container,
          // so VoiceOver/TalkBack would announce each child Text node
          // separately. `accessible` collapses the subtree into one
          // element with the composed label below — same UX a tapable
          // TouchableOpacity gives by default.
          accessible
          accessibilityLabel={[
            item.name,
            statusLabel,
            ...metaParts.map((p) => p.text),
            hasEvidence ? evidenceLabel : null,
            opensAsset ? "tap to open asset" : null,
          ]
            .filter(Boolean)
            .join(", ")}
          // `accessible` folds the chip into the card for a screen reader, so
          // the evidence viewer is also exposed as a custom action (VoiceOver
          // rotor / TalkBack actions menu) on every row that has evidence.
          {...(hasEvidence
            ? {
                accessibilityActions: [
                  { name: "viewEvidence", label: "View evidence" },
                ],
                onAccessibilityAction: (event: AccessibilityActionEvent) => {
                  if (event.nativeEvent.actionName === "viewEvidence") {
                    openEvidence();
                  }
                },
              }
            : {})}
        >
          {item.mainImage ? (
            <Image
              source={{ uri: item.mainImage }}
              style={styles.assetImage}
              contentFit="cover"
            />
          ) : (
            <View style={[styles.assetImage, styles.assetImagePlaceholder]}>
              <Ionicons name="cube-outline" size={18} color={colors.gray300} />
            </View>
          )}

          <View style={styles.assetInfo}>
            <Text style={styles.assetTitle} numberOfLines={1}>
              {item.name}
            </Text>
            {metaParts.length > 0 && (
              <View style={styles.assetMetaList}>
                {metaParts.map((p) => (
                  <View key={p.icon + p.text} style={styles.assetMetaRow}>
                    <Ionicons
                      name={p.icon}
                      size={12}
                      color={colors.mutedLight}
                    />
                    <Text style={styles.assetMeta} numberOfLines={1}>
                      {p.text}
                    </Text>
                  </View>
                ))}
              </View>
            )}
            {item.scannedAt && (
              <Text style={styles.assetMeta} numberOfLines={1}>
                Scanned {formatDateTime(item.scannedAt)}
              </Text>
            )}
          </View>

          <View style={styles.assetRight}>
            <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
              <View
                style={[styles.statusDot, { backgroundColor: badge.text }]}
              />
              <Text style={[styles.statusText, { color: badge.text }]}>
                {statusLabel}
              </Text>
            </View>
            {hasEvidence ? (
              <TouchableOpacity
                style={styles.evidenceChip}
                onPress={openEvidence}
                activeOpacity={0.7}
                // The chip is small; slop keeps it easy to hit without
                // growing it visually or stealing the card's tap.
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                accessibilityRole="button"
                accessibilityLabel={`${evidenceLabel}, tap to view`}
              >
                {noteCount > 0 ? (
                  <>
                    <Ionicons
                      name="chatbubble-outline"
                      size={12}
                      color={colors.primaryText}
                    />
                    <Text style={styles.evidenceChipText}>{noteCount}</Text>
                  </>
                ) : null}
                {photoCount > 0 ? (
                  <>
                    <Ionicons
                      name="image-outline"
                      size={12}
                      color={colors.primaryText}
                    />
                    <Text style={styles.evidenceChipText}>{photoCount}</Text>
                  </>
                ) : null}
              </TouchableOpacity>
            ) : null}
          </View>
        </Card>
      );
    },
    [
      colors,
      auditAssetStatusBadge,
      styles,
      formatDateTime,
      onEvidencePress,
      openAsset,
    ]
  );

  // ── Loading / Error states ────────────────────────────

  if (isLoading) {
    return <AuditDetailSkeleton />;
  }

  if (error || !audit) {
    return (
      <View style={styles.centered}>
        <Ionicons name="alert-circle-outline" size={48} color={colors.error} />
        <Text style={styles.emptyText}>{error || "Audit not found"}</Text>
        <TouchableOpacity
          style={styles.retryButton}
          onPress={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            onRefresh();
          }}
          accessibilityLabel="Retry loading audit"
          accessibilityRole="button"
        >
          <Text style={styles.retryText}>Retry</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ── Computed values ───────────────────────────────────

  const badge = auditStatusBadge[audit.status] ?? {
    bg: colors.backgroundTertiary,
    text: colors.muted,
  };

  const isActive = audit.status === "PENDING" || audit.status === "ACTIVE";
  // Completion provenance survives archiving; the status does not. See
  // `notFoundStatus` above.
  const isCompleted = isAuditCompleted(audit);
  // The summary's figures, all from one read (the server's `result` when it
  // sends one, see `auditSummaryFigures`).
  const figures = auditSummaryFigures(
    audit,
    auditRowsFromPayload(expectedAssets, existingScans)
  );
  // Never 100 while a line is still to scan (`scannedPercent`).
  const progressPercent = scannedPercent(figures.located, figures.expected);
  // Expected assets not yet accounted for: "pending" mid-audit, "missing"
  // once completed (label switches with the audit state, see hero below).
  const notFoundCount = figures.missing;

  // Context-aware asset filters: a live audit has Pending items (not yet
  // Missing); a completed one has Missing items (no longer Pending). Showing
  // both at once was the source of two filters resolving to the same rows.
  // Shares `isAssetFilterVisible` with the derived `effectiveFilter` above so
  // the visible pills and the applied selection can never disagree.
  const visibleFilters = ASSET_FILTERS.filter((f) =>
    isAssetFilterVisible(f.value, audit)
  );

  const isOverdue =
    isActive && audit.dueDate && new Date(audit.dueDate) < new Date();

  const creatorName = [audit.createdBy?.firstName, audit.createdBy?.lastName]
    .filter(Boolean)
    .join(" ");

  // why: read from the shared map rather than a chain that fell through to
  // "Cancelled" — an ARCHIVED audit was labelled Cancelled on this screen.
  const statusLabel =
    AUDIT_STATUS_LABELS[audit.status as keyof typeof AUDIT_STATUS_LABELS] ??
    audit.status;

  const assets = filteredAssets;

  // ── Render ────────────────────────────────────────────

  return (
    <View style={styles.container}>
      <CompleteAuditSheet
        key={audit.id}
        visible={showCompleteSheet}
        auditName={audit.name}
        pendingCount={figures.missing}
        countedShort={figures.countedShort}
        notCounted={figures.notCounted}
        isSubmitting={isActioning}
        onClose={() => setShowCompleteSheet(false)}
        onConfirm={(note) => void performCompleteAudit(note)}
      />

      {isActioning && (
        <View style={styles.overlay}>
          <ActivityIndicator size="large" color="#fff" />
        </View>
      )}

      <FlatList
        data={assets}
        renderItem={renderAsset}
        keyExtractor={auditAssetKeyExtractor}
        contentContainerStyle={styles.list}
        removeClippedSubviews
        maxToRenderPerBatch={10}
        windowSize={5}
        initialNumToRender={15}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={onRefresh}
            tintColor={colors.muted}
            accessibilityLabel="Pull to refresh"
          />
        }
        ListHeaderComponent={
          <View style={styles.header}>
            {/* Info card */}
            <View style={styles.infoCard}>
              <View style={styles.infoHeader}>
                <Text style={styles.auditName}>{audit.name}</Text>
                <View
                  style={[styles.statusBadgeLg, { backgroundColor: badge.bg }]}
                >
                  <View
                    style={[styles.statusDot, { backgroundColor: badge.text }]}
                  />
                  <Text style={[styles.statusTextLg, { color: badge.text }]}>
                    {statusLabel}
                  </Text>
                </View>
              </View>

              {audit.description ? (
                <LinkedParagraph
                  key={audit.id}
                  text={audit.description}
                  expandable={{ label: "description", numberOfLines: 3 }}
                  style={styles.description}
                  testID="audit-description"
                />
              ) : null}

              <View style={styles.infoRows}>
                {creatorName ? (
                  <View style={styles.infoRow}>
                    <Ionicons
                      name="person-outline"
                      size={15}
                      color={colors.muted}
                    />
                    <Text style={styles.infoLabel}>Created by</Text>
                    <Text style={styles.infoValue}>{creatorName}</Text>
                  </View>
                ) : null}

                {audit.dueDate && (
                  <View style={styles.infoRow}>
                    <Ionicons
                      name="time-outline"
                      size={15}
                      color={isOverdue ? colors.error : colors.muted}
                    />
                    <Text
                      style={[
                        styles.infoLabel,
                        isOverdue && { color: colors.error },
                      ]}
                    >
                      {isOverdue ? "Overdue" : "Due"}
                    </Text>
                    <Text
                      style={[
                        styles.infoValue,
                        isOverdue && {
                          color: colors.error,
                          fontWeight: "600",
                        },
                      ]}
                    >
                      {formatDateTime(audit.dueDate)}
                    </Text>
                  </View>
                )}

                {/*
                  Ownership is always shown — including the unassigned case.
                  An audit with no assignees is open for anyone to pick up;
                  rendering nothing (the old behaviour) made that state
                  invisible, which is exactly the confusion this redesign
                  set out to fix.
                */}
                <View style={styles.infoRow}>
                  <Ionicons
                    name={
                      audit.assignments.length > 0
                        ? "people-outline"
                        : "scan-circle-outline"
                    }
                    size={15}
                    color={
                      audit.assignments.length > 0
                        ? colors.muted
                        : colors.primary
                    }
                  />
                  <Text style={styles.infoLabel}>
                    {audit.assignments.length > 0 ? "Assigned" : "Open"}
                  </Text>
                  {audit.assignments.length > 0 ? (
                    <Text style={styles.infoValue} numberOfLines={1}>
                      {audit.assignments
                        .map(
                          (a) =>
                            [a.firstName, a.lastName]
                              .filter(Boolean)
                              .join(" ") || "Unknown"
                        )
                        .join(", ")}
                    </Text>
                  ) : (
                    <Text
                      style={[
                        styles.infoValue,
                        // why: deeper `primaryText` for legibility — brand
                        // `primary` orange fails WCAG on body text (3.1:1).
                        // The leading icon keeps the brighter `primary`.
                        { color: colors.primaryText, fontWeight: "600" },
                      ]}
                      // why: the ownership line is the one place that states
                      // WHO may act on an unassigned audit, so let it wrap
                      // rather than truncate — it names both permitted roles
                      // (see AUDIT_UNASSIGNED_LABELS) and that does not fit on
                      // one line on a narrow device.
                      numberOfLines={2}
                    >
                      {AUDIT_UNASSIGNED_LABELS.SHORT}
                    </Text>
                  )}
                </View>

                {audit.startedAt && (
                  <View style={styles.infoRow}>
                    <Ionicons
                      name="play-outline"
                      size={15}
                      color={colors.muted}
                    />
                    <Text style={styles.infoLabel}>Started</Text>
                    <Text style={styles.infoValue}>
                      {formatDateTime(audit.startedAt)}
                    </Text>
                  </View>
                )}

                {audit.completedAt && (
                  <View style={styles.infoRow}>
                    <Ionicons
                      name="checkmark-done-outline"
                      size={15}
                      color={colors.muted}
                    />
                    <Text style={styles.infoLabel}>Completed</Text>
                    <Text style={styles.infoValue}>
                      {formatDateTime(audit.completedAt)}
                    </Text>
                  </View>
                )}

                {/*
                  why: the completion note and any photos attached when the
                  audit closed are about the audit as a whole, so they belong
                  with its details rather than on any one asset row. Shown
                  once completed — before that there is nothing to read.
                */}
                {isCompleted && (
                  <TouchableOpacity
                    style={styles.auditEvidenceRow}
                    onPress={() =>
                      onEvidencePress({
                        auditAssetId: null,
                        name: "Completion notes and photos",
                      })
                    }
                    accessibilityRole="button"
                    accessibilityLabel="View the completion notes and photos for this audit"
                  >
                    <Ionicons
                      name="document-attach-outline"
                      size={15}
                      color={colors.primaryText}
                    />
                    <Text style={styles.auditEvidenceText}>
                      Completion notes and photos
                    </Text>
                    <Ionicons
                      name="chevron-forward"
                      size={15}
                      color={colors.muted}
                    />
                  </TouchableOpacity>
                )}
              </View>
            </View>

            {/*
              Progress hero — one number, one bar, one breakdown. Replaces
              the old four stat boxes + separate progress card: every figure
              that mattered (expected, found, pending/missing, unexpected) is
              still here, but read in a single glance as "X of Y found".
            */}
            <View style={styles.heroCard}>
              <View style={styles.heroHeadRow}>
                <Text style={styles.heroCount}>
                  {figures.found}
                  <Text style={styles.heroCountMuted}>
                    {" "}
                    of {figures.expected} found
                  </Text>
                </Text>
                {/* The bar and this figure measure scanning, every expected
                    line located at any count, so a pool counted short fills
                    them while the count beside them leaves it out. */}
                <Text
                  style={[
                    styles.heroPercent,
                    progressPercent === 100 && { color: colors.success },
                  ]}
                  accessibilityLabel={`${progressPercent}% scanned`}
                >
                  {progressPercent}% scanned
                </Text>
              </View>

              <View style={styles.progressTrack}>
                <Animated.View
                  style={[
                    styles.progressFill,
                    {
                      width: progressAnim.interpolate({
                        inputRange: [0, 1],
                        outputRange: ["0%", "100%"],
                      }),
                      backgroundColor:
                        progressPercent === 100
                          ? colors.success
                          : colors.progressBar,
                    },
                  ]}
                />
              </View>

              <View style={styles.heroBreakdown}>
                <View style={styles.heroStat}>
                  <View
                    style={[
                      styles.heroDot,
                      {
                        backgroundColor: isCompleted
                          ? colors.error
                          : colors.mutedLight,
                      },
                    ]}
                  />
                  <Text style={styles.heroStatText}>
                    {notFoundCount}{" "}
                    {auditAssetStatusLabel(
                      "PENDING",
                      isCompleted
                    ).toLowerCase()}
                  </Text>
                </View>
                {figures.countedShort > 0 ? (
                  <View style={styles.heroStat}>
                    <View
                      style={[
                        styles.heroDot,
                        { backgroundColor: colors.warning },
                      ]}
                    />
                    <Text style={styles.heroStatText}>
                      {figures.countedShort}{" "}
                      {AUDIT_RESULT_LABELS.countedShort.toLowerCase()}
                    </Text>
                  </View>
                ) : null}
                {figures.notCounted > 0 ? (
                  <View style={styles.heroStat}>
                    <View
                      style={[
                        styles.heroDot,
                        { backgroundColor: colors.mutedLight },
                      ]}
                    />
                    <Text style={styles.heroStatText}>
                      {figures.notCounted}{" "}
                      {AUDIT_RESULT_LABELS.notCounted.toLowerCase()}
                    </Text>
                  </View>
                ) : null}
                {figures.unexpected > 0 ? (
                  <View style={styles.heroStat}>
                    <View
                      style={[
                        styles.heroDot,
                        { backgroundColor: colors.warning },
                      ]}
                    />
                    <Text style={styles.heroStatText}>
                      {figures.unexpected} unexpected
                    </Text>
                  </View>
                ) : null}
              </View>
            </View>

            {/* Action buttons */}
            {isActive && canScan && (
              <TouchableOpacity
                style={styles.actionButton}
                onPress={handleStartScanning}
                accessibilityLabel={
                  audit.status === "PENDING"
                    ? "Start scanning assets"
                    : "Continue scanning assets"
                }
                accessibilityRole="button"
              >
                <Ionicons
                  name="scan-outline"
                  size={18}
                  color={colors.primaryForeground}
                />
                <Text style={styles.actionButtonText}>
                  {audit.status === "PENDING"
                    ? "Start Scanning"
                    : "Continue Scanning"}
                </Text>
              </TouchableOpacity>
            )}

            {/*
              `canComplete` is now authoritative: the detail endpoint returns
              true only when the audit is PENDING/ACTIVE *and* the caller is
              eligible to complete it (an assignee, or an admin/owner when the
              audit is unassigned) — matching requireAuditAssignee in
              audits.complete.ts. So this both fixes the original "hidden on a
              fresh PENDING audit" bug and avoids showing a CTA that 403s on
              someone else's audit in the all-workspace list.
            */}
            {isActive && canComplete && (
              <TouchableOpacity
                style={styles.actionButtonOutline}
                onPress={handleCompleteAudit}
                accessibilityLabel="Complete this audit"
                accessibilityRole="button"
              >
                <Ionicons
                  name="checkmark-done-outline"
                  size={18}
                  color={colors.buttonSecondaryText}
                />
                <Text style={styles.actionButtonOutlineText}>
                  Complete Audit
                </Text>
              </TouchableOpacity>
            )}

            {/* Asset filter pills */}
            <View style={styles.assetFilterSection}>
              <Text style={styles.sectionTitle}>
                Assets ({displayAssets.length})
              </Text>
              <View style={styles.filterRow} accessibilityRole="tablist">
                {visibleFilters.map((f) => (
                  <TouchableOpacity
                    key={f.value}
                    style={[
                      styles.filterPill,
                      effectiveFilter === f.value && styles.filterPillActive,
                    ]}
                    onPress={() => {
                      Haptics.selectionAsync();
                      setAssetFilter(f.value);
                    }}
                    accessibilityLabel={`Filter: ${f.label}`}
                    accessibilityRole="tab"
                    accessibilityState={{
                      selected: effectiveFilter === f.value,
                    }}
                  >
                    <Text
                      style={[
                        styles.filterPillText,
                        effectiveFilter === f.value &&
                          styles.filterPillTextActive,
                      ]}
                    >
                      {f.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          </View>
        }
        ListEmptyComponent={
          <View style={styles.emptyList}>
            <Ionicons
              name="clipboard-outline"
              size={36}
              color={colors.border}
            />
            <Text style={styles.emptyListText}>
              {ASSET_FILTER_EMPTY_TEXT[effectiveFilter]}
            </Text>
          </View>
        }
      />

      <EvidenceViewer
        visible={openEvidence !== null}
        onClose={() => setOpenEvidence(null)}
        title={openEvidence?.name ?? ""}
        notes={openEvidenceBucket.notes}
        images={openEvidenceBucket.images}
        isLoading={evidenceLoading}
        error={evidenceError}
        onRetry={() => {
          setEvidenceError(null);
          void loadEvidence(openEvidence?.auditAssetId ?? null);
        }}
      />
    </View>
  );
}

// ── Styles ──────────────────────────────────────────────

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
  },
  centered: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.md,
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: colors.overlayDark,
    justifyContent: "center",
    alignItems: "center",
    zIndex: 100,
  },

  // List
  list: {
    paddingHorizontal: spacing.lg,
    paddingBottom: 100,
  },

  // Header
  header: {
    gap: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
  },

  // Info card
  infoCard: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.md,
  },
  infoHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: spacing.sm,
  },
  auditName: {
    flex: 1,
    fontSize: fontSize.xl,
    fontWeight: "700",
    color: colors.foreground,
  },
  description: {
    fontSize: fontSize.base,
    color: colors.muted,
    lineHeight: 20,
  },
  infoRows: {
    gap: spacing.sm,
  },
  infoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  infoLabel: {
    fontSize: fontSize.sm,
    color: colors.muted,
    width: 75,
  },
  infoValue: {
    flex: 1,
    fontSize: fontSize.sm,
    color: colors.foreground,
    fontWeight: "500",
  },

  // Status badges
  statusBadgeLg: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: borderRadius.pill,
    gap: 5,
  },
  statusTextLg: {
    fontSize: fontSize.sm,
    fontWeight: "600",
  },
  assetRight: {
    alignItems: "flex-end",
    gap: 4,
  },
  auditEvidenceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingTop: spacing.sm,
    marginTop: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.borderLight,
  },
  auditEvidenceText: {
    flex: 1,
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.primaryText,
  },
  statusBadge: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: borderRadius.pill,
    gap: 4,
  },
  evidenceChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: borderRadius.pill,
    backgroundColor: colors.primaryBg,
  },
  evidenceChipText: {
    fontSize: fontSize.xs,
    fontWeight: "600",
    // why: `primaryText`, not `primary` — the brand orange is ~3.1:1 on
    // white and fails the 4.5:1 text bar; `primaryText` is its accessible
    // twin, the same pairing the rest of the app uses for orange labels.
    color: colors.primaryText,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusText: {
    fontSize: fontSize.xs,
    fontWeight: "500",
  },

  // Progress hero — single card replacing the old 4 stat boxes + bar
  heroCard: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.lg,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.md,
  },
  heroHeadRow: {
    flexDirection: "row",
    // The count and "N% scanned": on a small phone or with large text the
    // percentage wraps below the count instead of running off the edge.
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "baseline",
    columnGap: spacing.sm,
  },
  heroCount: {
    fontSize: fontSize.xxxl,
    fontWeight: "700",
    color: colors.foreground,
  },
  heroCountMuted: {
    fontSize: fontSize.md,
    fontWeight: "500",
    color: colors.muted,
  },
  heroPercent: {
    fontSize: fontSize.lg,
    fontWeight: "700",
    color: colors.progressBar,
  },
  progressTrack: {
    height: 8,
    backgroundColor: colors.borderLight,
    borderRadius: 4,
    overflow: "hidden",
  },
  progressFill: {
    height: 8,
    borderRadius: 4,
  },
  heroBreakdown: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.lg,
  },
  heroStat: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  heroDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  heroStatText: {
    fontSize: fontSize.sm,
    color: colors.foregroundSecondary,
    fontWeight: "500",
  },

  // Action buttons
  actionButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: borderRadius.lg,
    gap: spacing.sm,
    ...shadows.sm,
  },
  actionButtonText: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: colors.primaryForeground,
  },
  actionButtonOutline: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.white,
    paddingVertical: 12,
    borderRadius: borderRadius.lg,
    borderWidth: 1,
    borderColor: colors.buttonSecondaryBorder,
    gap: spacing.sm,
  },
  actionButtonOutlineText: {
    fontSize: fontSize.md,
    fontWeight: "600",
    color: colors.buttonSecondaryText,
  },

  // Asset filter
  assetFilterSection: {
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  sectionTitle: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  filterRow: {
    flexDirection: "row",
    gap: spacing.xs,
    flexWrap: "wrap",
  },
  filterPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: borderRadius.pill,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.border,
  },
  filterPillActive: {
    backgroundColor: colors.filterPillActiveBg,
    borderColor: colors.filterPillActiveBg,
  },
  filterPillText: {
    fontSize: fontSize.xs,
    fontWeight: "500",
    color: colors.muted,
  },
  filterPillTextActive: {
    color: colors.filterPillActiveText,
  },

  // Asset cards
  assetCard: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.white,
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginBottom: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.sm,
  },
  assetImage: {
    width: 36,
    height: 36,
    borderRadius: borderRadius.sm,
  },
  assetImagePlaceholder: {
    backgroundColor: colors.backgroundTertiary,
    justifyContent: "center",
    alignItems: "center",
  },
  assetInfo: {
    flex: 1,
    gap: 2,
  },
  assetTitle: {
    fontSize: fontSize.base,
    fontWeight: "600",
    color: colors.foreground,
  },
  assetMeta: {
    fontSize: fontSize.xs,
    color: colors.muted,
    flexShrink: 1,
  },
  assetMetaList: {
    gap: 2,
    marginTop: 2,
  },
  assetMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },

  // Empty states
  emptyText: {
    fontSize: fontSize.base,
    color: colors.muted,
    textAlign: "center",
    paddingHorizontal: spacing.xxxl,
  },
  emptyList: {
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.xxxl,
  },
  emptyListText: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  retryButton: {
    backgroundColor: colors.primary,
    paddingHorizontal: spacing.xxl,
    paddingVertical: 10,
    borderRadius: borderRadius.md,
    marginTop: spacing.sm,
  },
  retryText: {
    color: colors.primaryForeground,
    fontWeight: "600",
    fontSize: fontSize.base,
  },
}));
