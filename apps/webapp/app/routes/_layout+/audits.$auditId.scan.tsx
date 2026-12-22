import { useCallback, useEffect, useMemo, useRef } from "react";
import { isAuditCompleted } from "@shelf/labels";
import { useSetAtom, useAtomValue, useStore } from "jotai";
import type {
  LoaderFunctionArgs,
  ActionFunctionArgs,
  MetaFunction,
  LinksFunction,
  ShouldRevalidateFunctionArgs,
  ClientActionFunctionArgs,
} from "react-router";
import {
  data,
  redirect,
  useFetcher,
  useLoaderData,
  useRouteLoaderData,
} from "react-router";
import { z } from "zod";

import { showNotificationAtom } from "~/atoms/notifications";
import {
  addScannedItemAtom,
  auditCountPromptAtom,
  auditCountsAtom,
  auditSessionAtom,
  lastDuplicateScanAtom,
  mergeAuditCountsAtom,
  removeScannedItemAtom,
  type AuditScannedItem,
  type DuplicateScanInfo,
} from "~/atoms/qr-scanner";
import { scannedItemsAtom } from "~/atoms/qr-scanner";
import { AuditCountDialog } from "~/components/audit/audit-count-dialog";
import {
  cancelDiscardsScan,
  countScansToSave,
  countsAfterRefusal,
  countsAfterScanRefusal,
  duplicateScanAction,
  failingScanNames,
  markScansRefused,
  nextFirstCountPrompt,
  refusedRecountMessage,
} from "~/components/audit/audit-count-flow";
import AuditDrawer from "~/components/audit/audit-drawer";
import { AUDIT_SCAN_REMOVAL_FETCHER_KEY } from "~/components/audit/audit-remove-scan";
import { ErrorContent } from "~/components/errors";
import ContextualSidebar from "~/components/layout/contextual-sidebar";
import Header from "~/components/layout/header";
import type { HeaderData } from "~/components/layout/header/types";
import { CodeScanner } from "~/components/scanner/code-scanner";
import type { OnCodeDetectionSuccessProps } from "~/components/scanner/code-scanner";
import { db } from "~/database/db.server";
import { useAuditScanPersistence } from "~/hooks/use-audit-scan-persistence";
import { useAuditSessionInitialization } from "~/hooks/use-audit-session-initialization";
import { useFillViewportHeight } from "~/hooks/use-fill-viewport-height";
import { completeAuditWithImages } from "~/modules/audit/complete-audit-with-images.server";
import {
  getAuditSessionDetails,
  getAuditScans,
  requireAuditAssignee,
  requireAuditAssigneeForScopedViewer,
  removeAuditScan,
} from "~/modules/audit/service.server";
import type { loader as auditLayoutLoader } from "~/routes/_layout+/audits.$auditId";
import scannerCss from "~/styles/scanner.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { makeShelfError, ShelfError } from "~/utils/error";
import { error, getParams, payload } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import { scanSaveError } from "~/utils/scan-save-error.server";
import { keepScanListOnSubmitFailure } from "~/utils/scan-submit-failure";

export const links: LinksFunction = () => [
  { rel: "stylesheet", href: scannerCss },
];

/**
 * Keeps the scanner on screen when completing the audit gets no answer (a
 * gateway timeout, an unreachable server, a dropped connection), so the
 * completion note and photos in the dialog are not lost. The dialog then tells
 * the operator to check before confirming again, because a request cut off in
 * transit may still have been saved.
 *
 * Only the completion is covered. Removing a scan is submitted in the
 * background, so a remove request that gets no answer keeps reaching the error
 * boundary: turning it into action data would hide a removal the server may
 * never have made. A removal the server refuses comes back as fetcher data,
 * and the audit drawer reports it, says the list may be out of date, and
 * offers a reload (`refusedRemovalMessage`).
 */
export async function clientAction(args: ClientActionFunctionArgs) {
  // Read from the URL, not the body: the completion form is multipart and
  // carries photos, which would be parsed in full just to read one field.
  // `CompleteAuditDialog` puts the intent in its form's action URL.
  const intent = new URL(args.request.url).searchParams.get("intent");
  if (intent !== "complete-audit") {
    return args.serverAction();
  }
  return keepScanListOnSubmitFailure(args);
}

export const meta: MetaFunction<typeof loader> = ({ loaderData }) => [
  { title: loaderData ? appendToMetaTitle(loaderData.header.title) : "" },
];

export const handle = {
  breadcrumb: () => "Scan QR codes",
  name: "audit.scan",
};

/**
 * Prevent revalidation for certain actions that should not trigger a full scan route reload.
 * Specifically, quick image uploads from AuditAssetActions should not revalidate the scan route.
 */
export function shouldRevalidate({
  formAction,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  // Don't revalidate when quick image upload is triggered
  if (formAction?.includes("/upload-image")) {
    return false;
  }

  // Default revalidation for all other actions
  return defaultShouldRevalidate;
}

export async function action({ context, request, params }: ActionFunctionArgs) {
  const { userId } = context.getSession();
  const { auditId } = getParams(params, z.object({ auditId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, access } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.audit,
      action: PermissionAction.update,
    });

    const auditSession = await db.auditSession.findFirst({
      where: { id: auditId, organizationId },
      select: { status: true },
    });

    if (!auditSession) {
      throw new ShelfError({
        cause: null,
        message: "Audit session not found",
        additionalData: { auditId, organizationId },
        label: "Audit",
        status: 404,
      });
    }

    if (auditSession.status === "CANCELLED") {
      throw new ShelfError({
        cause: null,
        message: "This audit has been cancelled and can no longer be modified.",
        additionalData: { auditId },
        label: "Audit",
        status: 400,
      });
    }

    // Assignee-gated: callers who see every audit may act on any audit,
    // everyone else only when assigned.
    await requireAuditAssignee({
      auditSessionId: auditId,
      organizationId,
      userId,
      assignedOnly: !access.audits.seeAll,
    });

    const formData = await request.clone().formData();
    const intent = formData.get("intent");

    if (intent === "complete-audit") {
      await completeAuditWithImages({
        request,
        auditSessionId: auditId,
        organizationId,
        userId,
      });

      return redirect(`/audits/${auditId}/overview`);
    }

    if (intent === "remove-scan") {
      const assetId = formData.get("assetId");

      if (!assetId || typeof assetId !== "string") {
        throw new ShelfError({
          cause: null,
          message: "Asset ID is required",
          additionalData: { auditId },
          label: "Audit",
          status: 400,
        });
      }

      await removeAuditScan({
        auditSessionId: auditId,
        assetId,
        organizationId,
        userId,
      });

      return payload({ success: true });
    }

    throw new ShelfError({
      cause: null,
      message: "Invalid action intent",
      additionalData: { intent },
      label: "Audit",
      status: 400,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, auditId });
    return scanSaveError(reason);
  }
}

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const { userId } = context.getSession();
  const { auditId } = getParams(params, z.object({ auditId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const permissionResult = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.audit,
      action: PermissionAction.update,
    });

    const { organizationId, userOrganizations, access } = permissionResult;

    const { session, expectedAssets } = await getAuditSessionDetails({
      // The scan drawer renders the expected-asset photos.
      refreshExpectedAssetImages: true,
      id: auditId,
      organizationId,
      userOrganizations,
      request,
    });

    if (session.status === "CANCELLED") {
      return redirect(`/audits/${auditId}/overview`);
    }

    // Scan access: callers who see every audit can scan any audit, everyone
    // else only when assigned.
    requireAuditAssigneeForScopedViewer({
      audit: session,
      userId,
      assignedOnly: !access.audits.seeAll,
      auditId,
    });

    // Fetch existing scans to restore state
    const existingScans = await getAuditScans({
      auditSessionId: auditId,
      organizationId,
    });

    const title = `Scan assets for audit | ${session.name}`;
    const header: HeaderData = {
      title,
    };

    return data(
      payload({ title, header, session, expectedAssets, existingScans })
    );
  } catch (cause) {
    const reason = makeShelfError(cause);
    throw data(error(reason), { status: reason.status });
  }
}

export const ErrorBoundary = () => <ErrorContent />;

export default function AuditSessionRoute() {
  const { session, expectedAssets, existingScans } =
    useLoaderData<typeof loader>();
  // The audit's saved result, from the audit layout's loader, for the
  // drawer's Complete Audit dialog.
  const savedResult = useRouteLoaderData<typeof auditLayoutLoader>(
    "routes/_layout+/audits.$auditId"
  )?.auditResult;
  const scanPersistFetcher = useFetcher({ key: "audit-scan-persist" });

  const addItem = useSetAtom(addScannedItemAtom);
  const auditSession = useAtomValue(auditSessionAtom);
  const scannedItems = useAtomValue(scannedItemsAtom);
  const showNotification = useSetAtom(showNotificationAtom);
  const store = useStore();
  // Track the last handled duplicate timestamp so the handler only fires a toast
  // for each newly-detected duplicate (not for repeated reads of the same event).
  const lastHandledDuplicateTimestampRef = useRef<number | null>(null);
  const auditCounts = useAtomValue(auditCountsAtom);
  const countPrompt = useAtomValue(auditCountPromptAtom);
  const setCountPrompt = useSetAtom(auditCountPromptAtom);
  const mergeAuditCounts = useSetAtom(mergeAuditCountsAtom);
  const removeScannedItem = useSetAtom(removeScannedItemAtom);

  // Track which items have been persisted to avoid duplicate API calls
  const persistedItemsRef = useRef<Set<string>>(new Set());
  const isRestoringRef = useRef(true); // Start true, set false after initialization
  const pendingPersistsRef = useRef<Map<string, string>>(new Map()); // Maps assetId -> qrId

  // Fills the screen below wherever the layout's chrome ends, measured rather
  // than subtracted, so the page itself never scrolls behind the drawer.
  const { ref: scannerContainerRef, height } =
    useFillViewportHeight<HTMLDivElement>();

  // Assets on the audit's list: only they count against an expectation.
  const expectedAssetIds = useMemo(
    () => new Set(expectedAssets.map((asset) => asset.id)),
    [expectedAssets]
  );

  const expectedItems: AuditScannedItem[] = useMemo(
    () =>
      expectedAssets.map(
        (asset) =>
          ({
            id: asset.id,
            name: asset.name,
            type: "asset",
            auditStatus: "missing",
            auditAssetId: asset.auditAssetId,
            auditNotesCount: asset.auditNotesCount ?? 0,
            auditImagesCount: asset.auditImagesCount ?? 0,
            mainImage: asset.mainImage,
            thumbnailImage: asset.thumbnailImage,
            locationName: asset.locationName,
            expectedQuantity: asset.expectedQuantity,
            foundQuantity: asset.foundQuantity,
            unitOfMeasure: asset.unitOfMeasure,
            rowStatus: asset.status,
          }) as AuditScannedItem
      ),
    [expectedAssets]
  );

  // Initialize audit session and restore existing scans
  useAuditSessionInitialization({
    session,
    expectedItems,
    existingScans,
    persistedItemsRef,
  });

  // Set flag after initial restoration completes
  useEffect(() => {
    if (existingScans.length > 0) {
      // Give atoms time to settle after restoration
      const timer = setTimeout(() => {
        isRestoringRef.current = false;
      }, 100);
      return () => clearTimeout(timer);
    } else {
      isRestoringRef.current = false;
    }
  }, [existingScans.length]);

  /** A count was saved: show the stored count and stop preferring ours. */
  const handleCountSaved = useCallback(
    (assetId: string, foundQuantity: number | null, refused: boolean) => {
      const count = store.get(auditCountsAtom)[assetId];
      if (!count) return;
      mergeAuditCounts({
        [assetId]: { ...count, foundQuantity, unsaved: false },
      });
      // The count the auditor entered did not stick; the row has just
      // changed back, so say why.
      if (refused) {
        showNotification({
          title: "Count not saved",
          message:
            foundQuantity === null
              ? "This scan is no longer in the audit."
              : `The audit kept ${foundQuantity}.`,
          icon: { name: "x", variant: "error" },
          senderId: null,
        });
      }
    },
    [store, mergeAuditCounts, showNotification]
  );

  /**
   * The server refused to save these counts (no permission any more, or the
   * audit was archived): stop holding "Complete audit" for them and say why.
   */
  const handleCountFailed = useCallback(
    (
      assetIds: string[],
      message: string,
      storedCounts: ReadonlyMap<string, number | null>
    ) => {
      // A refused recount of a saved scan puts back the count the audit holds.
      mergeAuditCounts(
        countsAfterRefusal(store.get(auditCountsAtom), assetIds, storedCounts)
      );
      showNotification({
        title: "Count not saved",
        message,
        icon: { name: "x", variant: "error" },
        senderId: null,
      });
    },
    [store, mergeAuditCounts, showNotification]
  );

  /**
   * The server refused these scans for good (the asset is gone, no permission
   * any more, the audit archived): they stop holding "Complete audit", and the
   * auditor is told why. Each row turns into an error row with the reason,
   * so it no longer reads as a saved scan and can be removed.
   */
  const handleScanRefused = useCallback(
    (assetIds: string[], message: string) => {
      store.set(
        scannedItemsAtom,
        markScansRefused(store.get(scannedItemsAtom), assetIds, message)
      );
      // A count entered with a refused first scan was never saved.
      mergeAuditCounts(
        countsAfterScanRefusal(store.get(auditCountsAtom), assetIds)
      );
      showNotification({
        title: "Scan not saved",
        message,
        icon: { name: "x", variant: "error" },
        senderId: null,
      });
    },
    [store, showNotification, mergeAuditCounts]
  );

  /** The server refused a scan for want of a count: ask for one. */
  const handleCountRequired = useCallback(
    (request: {
      assetId: string;
      assetTitle: string;
      expectedQuantity: number;
      foundQuantity: number | null;
      unitOfMeasure: string | null;
    }) => {
      const qrId = Object.entries(store.get(scannedItemsAtom)).find(
        ([, item]) => item?.data?.id === request.assetId
      )?.[0];
      if (!qrId) return;
      mergeAuditCounts({
        [request.assetId]: {
          expectedQuantity: request.expectedQuantity,
          foundQuantity: null,
          unitOfMeasure: request.unitOfMeasure,
        },
      });
      setCountPrompt({
        assetId: request.assetId,
        qrId,
        assetTitle: request.assetTitle,
        expectedQuantity: request.expectedQuantity,
        foundQuantity: request.foundQuantity,
        unitOfMeasure: request.unitOfMeasure,
        isExpected: expectedAssetIds.has(request.assetId),
        mode: "first",
      });
    },
    [store, mergeAuditCounts, setCountPrompt, expectedAssetIds]
  );

  // A removal held while its row's save was on its way goes out once that
  // save has answered, through the drawer's removal fetcher (shared by key),
  // so it holds completion and reports a refusal like any removal.
  const removeScanFetcher = useFetcher({
    key: AUDIT_SCAN_REMOVAL_FETCHER_KEY,
  });
  const handleHeldRemovalReady = useCallback(
    (assetId: string, qrId: string) => {
      if (!auditSession) return;
      const formData = new FormData();
      formData.append("intent", "remove-scan");
      formData.append("assetId", assetId);
      formData.append("qrId", qrId);
      void removeScanFetcher.submit(formData, {
        method: "post",
        action: `/audits/${auditSession.id}/scan`,
      });
    },
    [auditSession, removeScanFetcher]
  );

  // Persist scans to database as they are resolved
  const {
    refusedScans,
    resendSaved,
    failingAssetIds,
    failingRecountAssetIds,
    holdRemovalWhileSaving,
  } = useAuditScanPersistence({
    auditSession,
    scannedItems,
    expectedAssets: expectedItems,
    scanPersistFetcher,
    persistedItemsRef,
    pendingPersistsRef,
    isRestoringRef,
    auditCounts,
    onCountRequired: handleCountRequired,
    onCountSaved: handleCountSaved,
    onCountFailed: handleCountFailed,
    onScanRefused: handleScanRefused,
    onHeldRemovalReady: handleHeldRemovalReady,
  });

  /**
   * Ask for a count as soon as a quantity-tracked scan resolves. One dialog at
   * a time: further scans wait their turn, unsaved.
   */
  useEffect(() => {
    if (countPrompt || !auditSession) return;
    const next = nextFirstCountPrompt({
      scannedItems,
      auditCounts,
      savedAssetIds: persistedItemsRef.current,
      expectedAssetIds,
    });
    if (next) setCountPrompt(next);
  }, [
    countPrompt,
    auditSession,
    scannedItems,
    auditCounts,
    expectedAssetIds,
    setCountPrompt,
  ]);

  /** Saves a count; the persistence hook sends it (again, for a recount). */
  const handleCountSave = useCallback(
    (foundQuantity: number) => {
      const prompt = store.get(auditCountPromptAtom);
      if (!prompt) return;
      // A refused scan is not sent again, so its count could never be saved.
      const refusal = refusedRecountMessage(prompt.assetId, refusedScans);
      if (refusal) {
        showNotification({
          title: "Count not saved",
          message: refusal,
          icon: { name: "x", variant: "error" },
          senderId: null,
        });
        setCountPrompt(null);
        return;
      }
      // A saved scan sent again with a count replaces its count. The count
      // the audit holds is read before the recount is written over it, so a
      // refused recount can put it back (the hook keeps it current).
      const isSaved = persistedItemsRef.current.has(prompt.assetId);
      const heldCount =
        store.get(auditCountsAtom)[prompt.assetId]?.foundQuantity ?? null;
      mergeAuditCounts({
        [prompt.assetId]: {
          expectedQuantity: prompt.expectedQuantity,
          foundQuantity,
          unitOfMeasure: prompt.unitOfMeasure,
          unsaved: true,
        },
      });
      if (isSaved) resendSaved(prompt.assetId, heldCount);
      setCountPrompt(null);
    },
    [
      store,
      mergeAuditCounts,
      setCountPrompt,
      refusedScans,
      showNotification,
      resendSaved,
    ]
  );

  /** Closing a first count discards the scan; a recount keeps the old count. */
  const handleCountCancel = useCallback(() => {
    const prompt = store.get(auditCountPromptAtom);
    if (prompt && cancelDiscardsScan(prompt)) {
      removeScannedItem(prompt.qrId);
    }
    setCountPrompt(null);
  }, [store, removeScannedItem, setCountPrompt]);

  // Resolved scans not saved yet. One waiting for its count, or refused for
  // good, is not "saving".
  const pendingScanCount = countScansToSave(
    scannedItems,
    auditCounts,
    persistedItemsRef.current,
    refusedScans
  );

  const scopeMeta =
    typeof session.scopeMeta === "object" && session.scopeMeta
      ? (session.scopeMeta as Record<string, unknown>)
      : null;

  const contextLabel =
    typeof scopeMeta?.contextType === "string"
      ? (scopeMeta.contextType as string)
      : "Selection";

  const contextName =
    typeof scopeMeta?.contextName === "string"
      ? (scopeMeta.contextName as string)
      : session.name;

  /**
   * Handles successful QR code/barcode detection from the scanner.
   *
   * Scans are persisted to the database via useAuditScanPersistence hook,
   * allowing audits to be resumed across sessions.
   *
   * @param props - Detection result containing scanned code value, error, and type
   * @param props.value - The scanned QR code, barcode, or SAM ID
   * @param props.error - Optional error message if the code couldn't be processed
   * @param props.type - The type of code that was scanned
   */
  function handleCodeDetectionSuccess({
    value: qrId,
    error,
    type,
  }: OnCodeDetectionSuccessProps) {
    addItem(qrId, error, type);

    // After adding, inspect the duplicate-scan atom directly, so the side
    // effect is triggered by user input.
    handleDuplicateScan(store.get(lastDuplicateScanAtom));
  }

  /**
   * Answers a duplicate scan once per event, as `duplicateScanAction`
   * decides: a row the server refused says to remove it first, a counted
   * quantity-tracked asset opens its count to correct it, anything else gets
   * an "Already scanned" toast. Same-code duplicates arrive from
   * `handleCodeDetectionSuccess`; a second code of an asset already listed (a
   * barcode after its QR) is only known once it resolves, and arrives through
   * the effect below.
   */
  function handleDuplicateScan(duplicate: DuplicateScanInfo | null) {
    if (
      !duplicate ||
      duplicate.timestamp === lastHandledDuplicateTimestampRef.current
    ) {
      return;
    }
    lastHandledDuplicateTimestampRef.current = duplicate.timestamp;

    const action = duplicateScanAction({
      listed: store.get(scannedItemsAtom)[duplicate.qrId],
      qrId: duplicate.qrId,
      assetTitle: duplicate.assetTitle,
      auditCounts: store.get(auditCountsAtom),
      expectedAssetIds,
      isCountPromptOpen: Boolean(store.get(auditCountPromptAtom)),
    });
    if (action.kind === "recount") {
      setCountPrompt(action.prompt);
      return;
    }
    showNotification({
      title: action.title,
      message: action.message,
      icon:
        action.kind === "refused"
          ? { name: "x", variant: "error" }
          : { name: "scan", variant: "gray" },
      senderId: null,
    });
  }

  // A second code of an asset already listed is detected only after it
  // resolves, so it is answered here rather than in the scan handler.
  // The atom outlives this page, so an event from before it opened is ignored.
  const latestDuplicate = useAtomValue(lastDuplicateScanAtom);
  const openedAtRef = useRef(Date.now());
  const handleDuplicateRef = useRef(handleDuplicateScan);
  handleDuplicateRef.current = handleDuplicateScan;
  useEffect(() => {
    if (latestDuplicate && latestDuplicate.timestamp < openedAtRef.current) {
      return;
    }
    handleDuplicateRef.current(latestDuplicate);
  }, [latestDuplicate]);

  return (
    <>
      <ContextualSidebar className="md:w-[45vw] md:max-w-[40vw]" />
      <Header hidePageDescription />

      <AuditCountDialog onSave={handleCountSave} onCancel={handleCountCancel} />

      <AuditDrawer
        contextLabel={contextLabel}
        contextName={contextName}
        expectedAssets={expectedItems}
        isAuditCompleted={isAuditCompleted(session)}
        savedResult={savedResult}
        pendingScanCount={pendingScanCount}
        failingScanNames={failingScanNames(scannedItems, failingAssetIds)}
        failingRecountNames={failingScanNames(
          scannedItems,
          failingRecountAssetIds
        )}
        portalContainer={
          typeof document !== "undefined" ? document.body : undefined
        }
        defaultExpanded
        holdRemovalWhileSaving={holdRemovalWhileSaving}
        onScanRemoved={(assetId) => {
          persistedItemsRef.current.delete(assetId);
          pendingPersistsRef.current.delete(assetId);
        }}
      />

      <div
        ref={scannerContainerRef}
        className="-mx-4 flex flex-col overflow-hidden"
        style={height === undefined ? undefined : { height: `${height}px` }}
      >
        <CodeScanner
          onCodeDetectionSuccess={handleCodeDetectionSuccess}
          backButtonText="Audit"
          allowNonShelfCodes
          paused={!auditSession}
          setPaused={() => {}}
        />
      </div>
    </>
  );
}
