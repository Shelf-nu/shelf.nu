/**
 * Registry test: every scanner route that saves through its own action keeps
 * its page when that save gets no answer.
 *
 * A scanner's list lives in the page, so a save request that fails in transit
 * (a gateway timeout, a dropped connection) must not replace the page with the
 * error boundary. A route opts in by exporting
 * `keepScanListOnSubmitFailure` as its `clientAction`. Forgetting the export
 * breaks nothing a test or a reviewer would see: the scanner works until the
 * day a save times out. This test reads the route files so a new scanner
 * route fails here instead.
 *
 * @see {@link file://./../../app/utils/scan-submit-failure.ts}
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROUTES_DIR = path.resolve(__dirname, "../../app/routes/_layout+");

/** Route files that mount the code scanner and save through their own action. */
const scannerRoutesWithAction = readdirSync(ROUTES_DIR)
  .filter((file) => file.endsWith(".tsx"))
  .filter((file) => {
    const source = readFileSync(path.join(ROUTES_DIR, file), "utf8");
    return (
      source.includes("<CodeScanner") &&
      /export (async )?function action\b/.test(source)
    );
  })
  .sort();

describe("scanner routes keep their list when a save gets no answer", () => {
  /**
   * Pinned so a route cannot leave the set unnoticed, for example by a rename
   * of the scanner component that makes the filter above match nothing.
   */
  it("covers the known scanner routes", () => {
    expect(scannerRoutesWithAction).toEqual([
      "audits.$auditId.scan.tsx",
      "bookings.$bookingId.overview.checkin-assets.tsx",
      "bookings.$bookingId.overview.checkout-assets.tsx",
      "bookings.$bookingId.overview.fulfil-and-checkout.tsx",
      "bookings.$bookingId.overview.scan-assets.tsx",
      "kits.$kitId.scan-assets.tsx",
      "locations.$locationId.scan-assets-kits.tsx",
    ]);
  });

  /**
   * Either the helper is the client action, or the route's own client action
   * hands over to it (the audit route does, for its completion only).
   */
  it.each(scannerRoutesWithAction)("%s keeps its page", (file) => {
    const source = readFileSync(path.join(ROUTES_DIR, file), "utf8");

    expect(source).toMatch(
      /export const clientAction = keepScanListOnSubmitFailure;|export async function clientAction\b[\s\S]*keepScanListOnSubmitFailure\(/
    );
  });

  /**
   * The browser cannot read the status of an action answer, so a 5xx the app
   * answers after a save committed would read as a refusal and take the
   * "may have gone through" mark off. `scanSaveError` marks it in the body.
   */
  it.each(scannerRoutesWithAction)(
    "%s marks a 5xx answer as unconfirmed",
    (file) => {
      const source = readFileSync(path.join(ROUTES_DIR, file), "utf8");

      expect(source).toMatch(
        /return scanSaveError\(reason(, \{ partlySaved: \w+ \})?\);/
      );
    }
  );
});

/**
 * Every scanner whose list lives only in the page keeps a draft of it, so a
 * reload, a closed tab or an error page brings the list back. The audit
 * scanner is absent on purpose: it stores each scan on the server as it
 * happens. The hook tests cover what a draft does; this pins that each route
 * is wired to one, under its own scope, so two scanners never share a list.
 */
describe("scanner routes keep a draft of their list", () => {
  const read = (relativePath: string) =>
    readFileSync(path.resolve(ROUTES_DIR, relativePath), "utf8");

  it.each([
    [
      "bookings.$bookingId.overview.scan-assets.tsx",
      /useBookingAssignSessionInitialization\(/,
    ],
    [
      "bookings.$bookingId.overview.fulfil-and-checkout.tsx",
      /useBookingFulfilSessionInitialization\(/,
    ],
    [
      "bookings.$bookingId.overview.checkout-assets.tsx",
      /draftScope: "checkout"/,
    ],
    [
      "bookings.$bookingId.overview.checkin-assets.tsx",
      /draftScope: "checkin"/,
    ],
    ["kits.$kitId.scan-assets.tsx", /useScanDraftOnEntry\(\{ scope: "kit"/],
    [
      "locations.$locationId.scan-assets-kits.tsx",
      /useScanDraftOnEntry\(\{ scope: "location"/,
    ],
    ["scanner.tsx", /useScanDraftOnEntry\(\{\s*scope: "bulk"/],
  ])("%s", (file, wiring) => {
    expect(read(file)).toMatch(wiring);
  });

  /**
   * The bulk scanner has no record to key its draft by. Without the workspace
   * in the key, a list parked in one workspace would be offered in another.
   */
  it("keys the bulk scanner's draft by workspace", () => {
    expect(read("scanner.tsx")).toMatch(
      /targetId: `\$\{BULK_SCAN_DRAFT_TARGET\}:\$\{organizationId\}`/
    );
  });

  /**
   * The page opens on "View asset", which shows no list. A restored bulk list
   * must switch the page back to the action it was parked under, or it comes
   * back out of sight. The decision itself is tested in
   * restore-scanner-action.test.ts; this pins that the route acts on it.
   */
  it("returns a restored bulk list to the action it was parked under", () => {
    expect(read("scanner.tsx")).toMatch(
      /onRestore: \(parkedAction\) => \{\s*const restored = scannerActionToRestore\(parkedAction, availableActions\);\s*if \(restored\) \{\s*setAction\(restored\);/
    );
  });

  /**
   * The bulk actions save in place and keep the list on screen under their
   * result dialog. What the list and its draft keep once a save answers, or
   * when the dialog is closed, is decided by `useBulkSaveSettle` (tested in
   * use-bulk-save-settle.test.tsx). The drawers are impractical to mount, so
   * this pins by source that each one hands its save to it.
   */
  const BULK_DRAWERS = [
    "../../components/scanner/drawer/uses/assign-custody-drawer.tsx",
    "../../components/scanner/drawer/uses/release-custody-drawer.tsx",
    "../../components/scanner/drawer/uses/update-location-drawer.tsx",
  ];

  it.each(BULK_DRAWERS)(
    "%s settles its save through the shared hook",
    (file) => {
      const source = read(file);
      expect(source).toMatch(/const bulkSave = useBulkSaveSettle\(\{/);
      // The list is marked as it is sent, and each save is told apart so a late
      // answer cannot set the result of the next one.
      expect(source).toMatch(/const attempt = bulkSave\.begin\(\{/);
      expect(source).toMatch(/if \(attempt\.isCurrent\(\)\) \{/);
      // Closing the dialog empties the list only when all of it saved.
      expect(source).toMatch(
        /function cleanupState\(\) \{[\s\S]*?bulkSave\.dismiss\(\);/
      );
    }
  );

  it.each([
    "../../components/scanner/drawer/uses/assign-custody-drawer.tsx",
    "../../components/scanner/drawer/uses/release-custody-drawer.tsx",
  ])("%s marks a request that got no answer", (file) => {
    const source = read(file);
    expect(source).toMatch(/const markUnconfirmed = attempt\.markUnanswered;/);
    const marks = source.match(
      /\.catch\(\(error\) => \{\s*markUnconfirmed\(\);/g
    );
    // One for the assets request, one for the kits request.
    expect(marks).toHaveLength(2);
  });

  it("update location marks a save that got no answer", () => {
    expect(
      read("../../components/scanner/drawer/uses/update-location-drawer.tsx")
    ).toMatch(/\} catch \(error\) \{[\s\S]*?attempt\.markUnanswered\(\);/);
  });

  /**
   * The bulk drawers read each answer through `readBulkSaveAnswer`, so a
   * gateway's page (JSON or not) counts as no answer, never as a save.
   */
  it.each([
    ["../../components/scanner/drawer/uses/assign-custody-drawer.tsx", 2],
    ["../../components/scanner/drawer/uses/release-custody-drawer.tsx", 2],
    // One `sendPart` reads both the assets and the kits answer.
    ["../../components/scanner/drawer/uses/update-location-drawer.tsx", 1],
  ])("%s reads only the app's own answer", (file, requests) => {
    const source = read(file);
    expect(source.match(/readBulkSaveAnswer</g)).toHaveLength(requests);
    expect(source).not.toMatch(/response\.json\(\)|Response\.json\(\)/);
  });

  /**
   * A save with no answer may have gone through, so the result dialog says to
   * check first, never only "try again". One message, shared with every drawer.
   */
  it.each(BULK_DRAWERS)(
    "%s tells a save with no answer to check first",
    (file) => {
      const source = read(file);
      expect(source).toMatch(/BULK_SAVE_NO_ANSWER_MESSAGE/);
      expect(source).not.toMatch(/Please try again/);
    }
  );

  it.each([
    ["../../hooks/use-booking-assign-session-initialization.ts", '"assign"'],
    ["../../hooks/use-booking-fulfil-session-initialization.ts", '"fulfil"'],
  ])("%s keeps its own scope", (file, scope) => {
    expect(read(file)).toContain(`scope: ${scope}`);
  });
});

/**
 * The location scanner saves its assets and its kits in two calls. A kits
 * step refused after the assets saved must keep the "may have gone through"
 * mark, so the action tells `scanSaveError` the assets already saved.
 */
it("the location scanner marks a kits failure after its assets saved", () => {
  const source = readFileSync(
    path.join(ROUTES_DIR, "locations.$locationId.scan-assets-kits.tsx"),
    "utf8"
  );
  expect(source).toMatch(
    /await updateLocationAssets\(\{[\s\S]*?\}\);\s*assetsSaved = true;/
  );
  expect(source).toMatch(
    /return scanSaveError\(reason, \{ partlySaved: assetsSaved \}\);/
  );
});

/**
 * Removing an audit scan is sent in the background after the row is gone. When
 * the server refuses the removal, the drawer reports it, says the list may be
 * out of date, and offers a reload. The decision is tested in
 * audit-remove-scan.test.ts; this pins that the drawer reads the removal's
 * answer and shows the notice.
 */
it("the audit scanner says when a removal was refused", () => {
  const drawer = readFileSync(
    path.resolve(__dirname, "../../app/components/audit/audit-drawer.tsx"),
    "utf8"
  );
  expect(drawer).toMatch(/refusedRemovalMessage\(removeAnswer\)/);
  // Completing waits for a reload: the list may be out of date. The refusal
  // feeds the reason that holds Complete Audit (see
  // `completeAuditDisabledReason` in audit-count-flow.test.ts).
  expect(drawer).toMatch(
    /completeAuditDisabledReason\(\{\s*removeRefusal,[\s\S]*?failingScanNames,\s*failingRecountNames,\s*isRefreshingResult,\s*otherWorkAtRisk:/
  );
  // A failing recount's reason says to reload outright only when
  // reloadWouldLoseWork, with the recounts left out, finds nothing else
  // (tested in audit-count-flow.test.ts).
  expect(drawer).toMatch(
    /otherWorkAtRisk:\s*removeScanFetcher\.state !== "idle" \|\|\s*reloadWouldLoseWork\(\{\s*pendingScanCount: pendingScanCountBesideRecounts \?\? pendingScanCount,[\s\S]*?exceptAssetIds: failingRecounts,\s*\}\)/
  );
  // The drawer counts only the scans the audit holds or is saving.
  expect(drawer).toMatch(/useMemo\(\(\) => scansOnList\(items\), \[items\]\)/);
  expect(drawer).toMatch(/waitReason !== null;/);
  expect(drawer).toMatch(/disabledReason=\{waitReason\}/);
  // The saved result is not re-read after each scan: the drawer refreshes it
  // for the Complete Audit dialog through useCompletionResultRefresh (tested
  // in use-completion-result-refresh.test.ts) and holds completion meanwhile.
  expect(drawer).toMatch(/useCompletionResultRefresh\(\{\s*pendingScanCount,/);
  expect(drawer).toMatch(
    /onDialogOpenChange=\{handleCompleteDialogOpenChange\}/
  );
  expect(drawer).toMatch(/isRefreshingResult,\n\s*otherWorkAtRisk:/);
  // Shown only on the audit whose removal was refused, read once, and
  // cleared when the audit changes.
  expect(drawer).toMatch(
    /if \(message && removalAuditIdRef\.current === auditSession\?\.id\)/
  );
  expect(drawer).toMatch(/removalAuditIdRef\.current = auditSession\.id;/);
  // Reload warns about unsaved work instead of being disabled.
  expect(drawer).toMatch(
    /unsavedWork=\{\s*removeScanFetcher\.state !== "idle" \|\|\s*reloadWouldLoseWork\(\{/
  );
});

/**
 * A scan or recount the server refuses for good: the route turns the scan's
 * row into an error row and puts back a refused recount's stored count. The
 * state changes and decisions are tested in audit-count-flow.test.ts; the
 * route cannot be mounted here, so this pins only that it calls them.
 */
it("the audit scanner applies a refused scan or recount to its rows", () => {
  const route = readFileSync(
    path.resolve(
      __dirname,
      "../../app/routes/_layout+/audits.$auditId.scan.tsx"
    ),
    "utf8"
  );
  expect(route).toMatch(
    /markScansRefused\(store\.get\(scannedItemsAtom\), assetIds, message\)/
  );
  expect(route).toMatch(
    /countsAfterRefusal\(store\.get\(auditCountsAtom\), assetIds, storedCounts\)/
  );
  // A refused first scan's count was never saved, so it is cleared.
  expect(route).toMatch(
    /countsAfterScanRefusal\(store\.get\(auditCountsAtom\), assetIds\)/
  );
  expect(route).toMatch(/onScanRefused: handleScanRefused/);
  // A refused scan stops counting as saving, a failing one is named in the
  // reason that holds Complete Audit, and a scan of a listed code follows
  // duplicateScanAction (all tested in audit-count-flow.test.ts).
  expect(route).toMatch(
    /countScansToSave\(\s*scannedItems,\s*auditCounts,\s*persistedItemsRef\.current,\s*refusedScans\s*\)/
  );
  expect(route).toMatch(
    /failingScanNames=\{failingScanNames\(scannedItems, failingAssetIds\)\}/
  );
  expect(route).toMatch(/const action = duplicateScanAction\(\{/);
  // The reason that holds Complete Audit counts what saves beside failing
  // recounts (tested in audit-count-flow.test.ts), so other work outranks
  // their reload advice.
  expect(route).toMatch(
    /countScansToSave\(\s*scannedItems,\s*auditCounts,\s*persistedItemsRef\.current,\s*refusedScans,\s*new Set\(failingRecountAssetIds\)\s*\)/
  );
  expect(route).toMatch(
    /pendingScanCountBesideRecounts=\{pendingScanCountBesideRecounts\}\s*failingRecountAssetIds=\{failingRecountAssetIds\}/
  );
  // A failing recount gets its own reason, which never offers removal.
  expect(route).toMatch(
    /failingRecountNames=\{failingScanNames\(\s*scannedItems,\s*failingRecountAssetIds/
  );
  // Saving a count follows countSavePlan (tested in audit-count-flow.test.ts:
  // a refused scan keeps no count, a recount carries the count held before).
  expect(route).toMatch(/const plan = countSavePlan\(\{/);
  expect(route).toMatch(/if \(plan\.kind === "refused"\) \{/);
  expect(route).toMatch(/resendSaved\(prompt\.assetId, plan\.heldCount\)/);
});

/**
 * A row can't be removed while its own save request is on its way: a removal
 * sent then could reach the server first, find nothing, and leave the scan
 * saved. When a save is on its way is tested in
 * use-audit-scan-persistence.test.ts, the click-time refusal in
 * audit-count-flow.test.ts (`scanRemovalPlan`), the reason in
 * audit-item-row.test.ts and the disabled button in generic-item-row.test.tsx.
 * The drawer cannot be mounted here, so this pins only the calls in between.
 */
it("the audit scanner keeps a row whose save is on its way from being removed", () => {
  const read = (relativePath: string) =>
    readFileSync(path.resolve(__dirname, relativePath), "utf8");
  const drawer = read("../../app/components/audit/audit-drawer.tsx");
  const rows = read("../../app/components/audit/audit-item-row.tsx");
  const route = read("../../app/routes/_layout+/audits.$auditId.scan.tsx");

  // The decisions are scanRemovalPlan (audit-count-flow.test.ts) and
  // removeDisabledReasonFor (audit-item-row.test.ts); these pin the calls.
  expect(drawer).toMatch(
    /const plan = scanRemovalPlan\(\{\s*item: scannedItem,\s*qrId,\s*inAuditSession: Boolean\(auditSession\),\s*isSavingScan,\s*isScanConfirmed,\s*\}\);\s*if \(plan\.kind === "wait"\) return;/
  );
  expect(drawer).toMatch(/onEditCount: handleEditCount,\s*isSavingScan,/);
  expect(rows).toMatch(
    /removeDisabledReason=\{removeDisabledReasonFor\(item, isSavingScan\)\}/
  );
  expect(rows).toMatch(/removeDisabledReason=\{removeDisabledReason\}/);
  expect(route).toMatch(/isSavingScan=\{isSavingScan\}/);
});

/**
 * Without quantity-tracked rows the overview's filter offers plain Found and
 * its list reads "Found Assets" (`auditStatusFilterOptions` and
 * `getAuditFilterMetadata`, tested in audit-filter-utils.test.ts). Both
 * default to an audit with quantities, so this pins that the overview passes
 * what its result says.
 */
it("the audit overview words Found by whether the audit has quantities", () => {
  const overview = readFileSync(
    path.resolve(
      __dirname,
      "../../app/routes/_layout+/audits.$auditId.overview.tsx"
    ),
    "utf8"
  );
  expect(overview).toMatch(/const hasQuantities = result\.units !== null;/);
  expect(overview).toMatch(
    /getAuditFilterMetadata\(\s*currentFilter,\s*auditIsCompleted,\s*hasQuantities\s*\)/
  );
  expect(overview).toMatch(
    /auditStatusFilterOptions\(auditIsCompleted, \{\s*hasQuantities,\s*currentFilter,\s*\}\)/
  );
});

/**
 * The overview labels its statistics with the state of the read its figures
 * come from (`AuditResult.isAuditCompleted`, carried by `summarizeAudit`).
 */
it("the audit overview labels its result by the result's own read", () => {
  const overview = readFileSync(
    path.resolve(
      __dirname,
      "../../app/routes/_layout+/audits.$auditId.overview.tsx"
    ),
    "utf8"
  );
  expect(overview).toMatch(
    /<AuditStatistics\s+result=\{result\}[\s\S]*?isAuditCompleted=\{result\.isAuditCompleted\}/
  );
});

/**
 * A removal of a scan this page never saw saved is sent `unconfirmed`, and
 * the scan route asks the server to remove only the caller's own scan. The
 * mark is tested in audit-count-flow.test.ts (`scanRemovalPlan`), the action
 * in audits.$auditId.scan.remove-scan.test.ts, `isScanConfirmed` in
 * use-audit-scan-persistence.test.ts and `onlyOwnScan` in
 * remove-scan.server.test.ts. The drawer and route cannot be mounted here, so
 * this pins only that the drawer sends the plan's form and the route hands
 * the drawer `isScanConfirmed`.
 */
it("the audit scanner removes an unconfirmed scan only if it is the caller's", () => {
  const read = (relativePath: string) =>
    readFileSync(path.resolve(__dirname, relativePath), "utf8");
  const drawer = read("../../app/components/audit/audit-drawer.tsx");
  const route = read("../../app/routes/_layout+/audits.$auditId.scan.tsx");
  expect(drawer).toMatch(/const formData = plan\.form;/);
  expect(route).toMatch(/isScanConfirmed=\{isScanConfirmed\}/);
});
