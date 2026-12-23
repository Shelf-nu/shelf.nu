/**
 * Unit tests for the web audit scanner's count decisions.
 *
 * The scan route and the drawer call these to decide which scan asks for a
 * count, which scans are still saving, what a recount opens and whether
 * "Complete audit" waits. Rows here are shaped like the scanned list the
 * scanner builds and the counts the loader seeds.
 *
 * @see {@link file://./audit-count-flow.ts}
 */

import { describe, expect, it } from "vitest";

import type {
  AuditCount,
  ScanListItem,
  ScanListItems,
} from "~/atoms/qr-scanner";
import {
  cancelDiscardsScan,
  completeAuditDisabledReason,
  countExpectation,
  countSavePlan,
  countScansToSave,
  countsAfterRefusal,
  countsAfterScanRefusal,
  duplicateScanAction,
  duplicateScanNotice,
  failingScanNames,
  hasUnsavedCounts,
  isWaitingForCount,
  markScansRefused,
  nextFirstCountPrompt,
  recountPromptFor,
  refusedRecountMessage,
  RESULT_UPDATING_REASON,
  scanRemovalPlan,
  scansOnList,
} from "./audit-count-flow";
import { reloadWouldLoseWork } from "./audit-remove-scan";

/** A resolved asset scan as the scanner lists it. */
function scan(
  id: string,
  overrides: Record<string, unknown> = {}
): NonNullable<ScanListItems[string]> {
  return {
    type: "asset",
    codeType: "qr",
    data: { id, title: id, type: "INDIVIDUAL", ...overrides } as never,
  };
}

const POOL_COUNT: AuditCount = {
  expectedQuantity: 14,
  foundQuantity: null,
  unitOfMeasure: "pcs",
};

describe("isWaitingForCount", () => {
  it("holds a listed pool with no count", () => {
    expect(isWaitingForCount(scan("pool-1"), { "pool-1": POOL_COUNT })).toBe(
      true
    );
  });

  it("holds an unlisted pool, known only by its asset type", () => {
    expect(
      isWaitingForCount(scan("pool-2", { type: "QUANTITY_TRACKED" }), {})
    ).toBe(true);
  });

  it("releases a pool once it is counted, zero included", () => {
    expect(
      isWaitingForCount(scan("pool-1"), {
        "pool-1": { ...POOL_COUNT, foundQuantity: 0 },
      })
    ).toBe(false);
  });

  it("never holds an individual asset or a failed scan", () => {
    expect(isWaitingForCount(scan("camera-1"), {})).toBe(false);
    expect(isWaitingForCount({ error: "Not found" }, {})).toBe(false);
  });
});

describe("countScansToSave", () => {
  it("counts unsaved scans except those waiting for a count", () => {
    const items: ScanListItems = {
      "qr-camera": scan("camera-1"),
      "qr-pool": scan("pool-1"),
      "qr-saved": scan("camera-2"),
    };
    expect(
      countScansToSave(items, { "pool-1": POOL_COUNT }, new Set(["camera-2"]))
    ).toBe(1);
  });
});

describe("nextFirstCountPrompt", () => {
  it("asks a listed pool against its snapshot, with All here", () => {
    expect(
      nextFirstCountPrompt({
        scannedItems: { "qr-pool": scan("pool-1", { quantity: 20 }) },
        auditCounts: { "pool-1": POOL_COUNT },
        savedAssetIds: new Set(),
        expectedAssetIds: new Set(["pool-1"]),
      })
    ).toEqual({
      assetId: "pool-1",
      qrId: "qr-pool",
      assetTitle: "pool-1",
      expectedQuantity: 14,
      foundQuantity: null,
      unitOfMeasure: "pcs",
      isExpected: true,
      mode: "first",
    });
  });

  it("marks an unlisted pool as not expected", () => {
    const prompt = nextFirstCountPrompt({
      scannedItems: {
        "qr-pool": scan("pool-2", { type: "QUANTITY_TRACKED", quantity: 50 }),
      },
      auditCounts: {},
      savedAssetIds: new Set(),
      expectedAssetIds: new Set(["pool-1"]),
    });
    expect(prompt).toMatchObject({ assetId: "pool-2", isExpected: false });
  });

  it("skips saved, counted and individual scans", () => {
    expect(
      nextFirstCountPrompt({
        scannedItems: {
          "qr-camera": scan("camera-1"),
          "qr-counted": scan("pool-1"),
          "qr-saved": scan("pool-3", { type: "QUANTITY_TRACKED" }),
        },
        auditCounts: { "pool-1": { ...POOL_COUNT, foundQuantity: 8 } },
        savedAssetIds: new Set(["pool-3"]),
        expectedAssetIds: new Set(["pool-1"]),
      })
    ).toBeNull();
  });
});

describe("recountPromptFor", () => {
  it("reopens a counted pool with its count", () => {
    expect(
      recountPromptFor({
        assetId: "pool-1",
        qrId: "qr-pool",
        assetTitle: "Sandbag",
        auditCounts: { "pool-1": { ...POOL_COUNT, foundQuantity: 8 } },
        expectedAssetIds: new Set(["pool-1"]),
      })
    ).toMatchObject({
      mode: "recount",
      foundQuantity: 8,
      expectedQuantity: 14,
      isExpected: true,
    });
  });

  it("returns null for an asset without a count, so it stays a duplicate", () => {
    expect(
      recountPromptFor({
        assetId: "camera-1",
        qrId: "qr-camera",
        assetTitle: "Camera",
        auditCounts: {},
        expectedAssetIds: new Set(["camera-1"]),
      })
    ).toBeNull();
  });
});

describe("cancelDiscardsScan", () => {
  it("drops a scan whose first count is cancelled and keeps a recounted one", () => {
    const prompt = recountPromptFor({
      assetId: "pool-1",
      qrId: "qr-pool",
      assetTitle: "Sandbag",
      auditCounts: { "pool-1": POOL_COUNT },
      expectedAssetIds: new Set(),
    });
    expect(prompt && cancelDiscardsScan(prompt)).toBe(false);
    expect(cancelDiscardsScan({ ...prompt!, mode: "first" })).toBe(true);
  });
});

describe("hasUnsavedCounts", () => {
  const listed = new Set(["pool-1"]);

  it("holds completion only while a count is unsaved", () => {
    expect(hasUnsavedCounts({ "pool-1": POOL_COUNT }, listed)).toBe(false);
    expect(
      hasUnsavedCounts(
        { "pool-1": { ...POOL_COUNT, foundQuantity: 9, unsaved: true } },
        listed
      )
    ).toBe(true);
  });

  it("ignores an unsaved count whose scan left the list", () => {
    expect(
      hasUnsavedCounts(
        { "pool-1": { ...POOL_COUNT, foundQuantity: 9, unsaved: true } },
        new Set()
      )
    ).toBe(false);
  });
});

describe("countExpectation", () => {
  it("offers the expectation of a listed asset with units expected", () => {
    expect(countExpectation({ isExpected: true, expectedQuantity: 14 })).toBe(
      "expected"
    );
  });

  it("has nothing to confirm when a listed asset expects no units", () => {
    // A pool added to a location audit with no units placed there.
    expect(countExpectation({ isExpected: true, expectedQuantity: 0 })).toBe(
      "none-expected"
    );
  });

  it("has nothing to confirm for an asset not on the list", () => {
    expect(countExpectation({ isExpected: false, expectedQuantity: 50 })).toBe(
      "unlisted"
    );
  });
});

describe("completeAuditDisabledReason", () => {
  it("holds completion while the result is read again", () => {
    expect(
      completeAuditDisabledReason({
        removeRefusal: null,
        pendingScanCount: 0,
        isRemovingScan: false,
        hasUnsavedCount: false,
        isRefreshingResult: true,
      })
    ).toBe(RESULT_UPDATING_REASON);
  });

  const idle = {
    removeRefusal: null,
    pendingScanCount: 0,
    isRemovingScan: false,
    hasUnsavedCount: false,
  };

  it("holds nothing when nothing is on its way", () => {
    expect(completeAuditDisabledReason(idle)).toBeNull();
  });

  it("names a refused removal first: it needs a reload, not a wait", () => {
    expect(
      completeAuditDisabledReason({
        ...idle,
        removeRefusal: "This audit is no longer live.",
        pendingScanCount: 2,
      })
    ).toBe(
      "The server refused to remove a scan: This audit is no longer live. Reload to see the audit as it is before you complete it."
    );
  });

  it("says how many scans are still saving", () => {
    expect(completeAuditDisabledReason({ ...idle, pendingScanCount: 1 })).toBe(
      "Saving 1 scan. You can complete the audit once it is saved."
    );
    expect(completeAuditDisabledReason({ ...idle, pendingScanCount: 3 })).toBe(
      "Saving 3 scans. You can complete the audit once they are saved."
    );
  });

  it("waits while the dialog reads the saved result fresh", () => {
    expect(
      completeAuditDisabledReason({ ...idle, isRefreshingResult: true })
    ).toBe("Updating the audit's figures. You can complete it in a moment.");
  });

  it("waits for a removal or a count in flight", () => {
    expect(completeAuditDisabledReason({ ...idle, isRemovingScan: true })).toBe(
      "Removing a scan. You can complete the audit once it is removed."
    );
    expect(
      completeAuditDisabledReason({ ...idle, hasUnsavedCount: true })
    ).toBe("Saving a count. You can complete the audit once it is saved.");
  });
});

describe("refusedRecountMessage", () => {
  it("tells the auditor how to retry a refused scan's recount", () => {
    expect(
      refusedRecountMessage(
        "pool-1",
        new Map([["pool-1", "Archived audits are read-only."]])
      )
    ).toBe(
      "Archived audits are read-only. This scan was not saved, so its count cannot be. Remove the row and scan the code again to retry."
    );
  });

  it("lets a recount through when the scan was not refused", () => {
    expect(refusedRecountMessage("pool-1", new Map())).toBeNull();
  });
});

describe("scansOnList", () => {
  it("leaves out a refused scan's error row, kits and unresolved codes", () => {
    const items = {
      "qr-saved": {
        data: { id: "asset-1", title: "Camera" },
        type: "asset",
      },
      "qr-refused": {
        data: { id: "asset-2", title: "Drill" },
        type: "asset",
        error: "Not saved: Asset not found",
      },
      "qr-deleted": {
        data: { id: "asset-3", title: "Laptop", assetDeleted: true },
        type: "asset",
      },
      "qr-kit": { data: { id: "kit-1", name: "Kit" }, type: "kit" },
      "qr-pending": { codeType: "qr" },
    } as unknown as ScanListItems;

    expect(scansOnList(items)).toEqual([
      { assetId: "asset-1", assetDeleted: undefined },
      { assetId: "asset-3", assetDeleted: true },
    ]);
  });
});

describe("markScansRefused", () => {
  it("turns only the refused scans' rows into error rows, keeping the asset", () => {
    const items = {
      "qr-a": { data: { id: "asset-a" }, type: "asset" },
      "qr-b": { data: { id: "asset-b" }, type: "asset" },
    } as unknown as ScanListItems;

    expect(markScansRefused(items, ["asset-a"], "Asset not found")).toEqual({
      "qr-a": {
        data: { id: "asset-a" },
        type: "asset",
        error: "Not saved: Asset not found",
      },
      "qr-b": { data: { id: "asset-b" }, type: "asset" },
    });
  });
});

describe("countsAfterRefusal", () => {
  const entered = {
    expectedQuantity: 14,
    foundQuantity: 5,
    unitOfMeasure: "pcs",
    unsaved: true,
  };

  it("puts back a saved scan's stored count", () => {
    expect(
      countsAfterRefusal(
        { "pool-1": entered },
        ["pool-1"],
        new Map([["pool-1", 8]])
      )
    ).toEqual({ "pool-1": { ...entered, foundQuantity: 8, unsaved: false } });
  });

  it("keeps an unsaved first count but stops it holding completion", () => {
    expect(
      countsAfterRefusal({ "pool-1": entered }, ["pool-1"], new Map())
    ).toEqual({
      "pool-1": { ...entered, unsaved: false },
    });
  });
});

describe("countsAfterScanRefusal", () => {
  it("clears a refused first scan's count, so scanning again asks for one", () => {
    const entered = {
      expectedQuantity: 14,
      foundQuantity: 5,
      unitOfMeasure: "pcs",
      unsaved: true,
    };
    expect(
      countsAfterScanRefusal({ "pool-1": entered }, ["pool-1", "cam-1"])
    ).toEqual({
      "pool-1": { ...entered, foundQuantity: null, unsaved: false },
    });
  });
});

describe("duplicateScanNotice", () => {
  it("tells the auditor to remove a refused row before scanning it again", () => {
    expect(
      duplicateScanNotice(
        {
          data: { id: "asset-1" },
          type: "asset",
          error: "Not saved: Archived audits are read-only.",
        } as unknown as ScanListItem,
        "Camera"
      )
    ).toEqual({
      title: "Scan not saved",
      message:
        'Asset "Camera" was not saved (Archived audits are read-only). Remove its row, then scan it again.',
      refused: true,
    });
  });

  it("says Already scanned for a row that was saved", () => {
    expect(
      duplicateScanNotice(
        { data: { id: "asset-1" }, type: "asset" } as unknown as ScanListItem,
        "Camera"
      )
    ).toEqual({
      title: "Already scanned",
      message: 'Asset "Camera" has already been scanned',
      refused: false,
    });
  });
});

describe("duplicateScanAction", () => {
  const pool = {
    data: { id: "pool-1", title: "Sandbag" },
    type: "asset",
  } as unknown as ScanListItem;
  const counted = {
    "pool-1": { expectedQuantity: 14, foundQuantity: 6, unitOfMeasure: "pcs" },
  };
  const base = {
    qrId: "qr-pool",
    assetTitle: "Sandbag",
    expectedAssetIds: new Set(["pool-1"]),
    isCountPromptOpen: false,
  };

  it("says to remove a refused row and opens no recount, though its count entry is kept", () => {
    const action = duplicateScanAction({
      ...base,
      listed: { ...pool, error: "Not saved: Asset not found" } as ScanListItem,
      auditCounts: {
        "pool-1": {
          expectedQuantity: 14,
          foundQuantity: null,
          unitOfMeasure: "pcs",
        },
      },
    });
    expect(action).toEqual({
      kind: "refused",
      title: "Scan not saved",
      message:
        'Asset "Sandbag" was not saved (Asset not found). Remove its row, then scan it again.',
    });
  });

  it("opens the count of a counted pool to correct it", () => {
    const action = duplicateScanAction({
      ...base,
      listed: pool,
      auditCounts: counted,
    });
    expect(action.kind).toBe("recount");
  });

  it("says Already scanned when no recount applies", () => {
    expect(
      duplicateScanAction({ ...base, listed: pool, auditCounts: {} })
    ).toEqual({
      kind: "alreadyScanned",
      title: "Already scanned",
      message: 'Asset "Sandbag" has already been scanned',
    });
    // Or when a count prompt is already open.
    expect(
      duplicateScanAction({
        ...base,
        listed: pool,
        auditCounts: counted,
        isCountPromptOpen: true,
      }).kind
    ).toBe("alreadyScanned");
  });
});

describe("the reason a failing scan holds Complete Audit", () => {
  const items = {
    "qr-a": { data: { id: "asset-a", title: "Camera A" }, type: "asset" },
    "qr-b": { data: { id: "asset-b", title: "Camera B" }, type: "asset" },
  } as unknown as ScanListItems;
  const idle = {
    removeRefusal: null,
    pendingScanCount: 1,
    isRemovingScan: false,
    hasUnsavedCount: false,
  };

  it("names one failing scan and the way out", () => {
    expect(
      completeAuditDisabledReason({
        ...idle,
        failingScanNames: failingScanNames(items, ["asset-a"]),
      })
    ).toBe(
      '"Camera A" could not be saved and is being retried. Remove its row to complete the audit without it.'
    );
  });

  it("counts several failing scans", () => {
    expect(
      completeAuditDisabledReason({
        ...idle,
        pendingScanCount: 2,
        failingScanNames: failingScanNames(items, ["asset-a", "asset-b"]),
      })
    ).toBe(
      "2 scans could not be saved and are being retried. Remove their rows to complete the audit without them."
    );
  });
});

describe("scanRemovalPlan", () => {
  const saving = (id: string) => id === "busy";
  const confirmed = (id: string) => id === "saved";

  it("sends nothing while the row's own save is on its way", () => {
    expect(
      scanRemovalPlan({
        item: scan("busy"),
        qrId: "qr-busy",
        inAuditSession: true,
        isSavingScan: saving,
        isScanConfirmed: confirmed,
      })
    ).toEqual({ kind: "wait" });
  });

  it("marks the removal of a scan this page never saw saved as unconfirmed", () => {
    const plan = scanRemovalPlan({
      item: scan("failing"),
      qrId: "qr-failing",
      inAuditSession: true,
      isSavingScan: saving,
      isScanConfirmed: confirmed,
    });
    expect(plan.kind).toBe("send");
    if (plan.kind !== "send") return;
    expect(plan.assetId).toBe("failing");
    expect(Object.fromEntries(plan.form.entries())).toEqual({
      intent: "remove-scan",
      assetId: "failing",
      qrId: "qr-failing",
      unconfirmed: "true",
    });
  });

  it("sends a confirmed scan's removal without the unconfirmed mark", () => {
    const plan = scanRemovalPlan({
      item: scan("saved"),
      qrId: "qr-saved",
      inAuditSession: true,
      isSavingScan: saving,
      isScanConfirmed: confirmed,
    });
    expect(plan.kind).toBe("send");
    if (plan.kind !== "send") return;
    expect(plan.form.has("unconfirmed")).toBe(false);
    expect(plan.form.get("intent")).toBe("remove-scan");
  });

  it("only clears the list for a row with an error, which was never saved", () => {
    expect(
      scanRemovalPlan({
        item: { ...scan("refused"), error: "Not saved: gone" },
        qrId: "qr-refused",
        inAuditSession: true,
        isSavingScan: saving,
        isScanConfirmed: confirmed,
      })
    ).toEqual({ kind: "listOnly" });
  });

  it("only clears the list outside an audit, or for a row that is not an asset", () => {
    expect(
      scanRemovalPlan({
        item: scan("saved"),
        qrId: "qr-saved",
        inAuditSession: false,
        isScanConfirmed: confirmed,
      })
    ).toEqual({ kind: "listOnly" });
    expect(
      scanRemovalPlan({
        item: { ...scan("kit-1"), type: "kit" } as never,
        qrId: "qr-kit",
        inAuditSession: true,
        isScanConfirmed: confirmed,
      })
    ).toEqual({ kind: "listOnly" });
  });
});

describe("countSavePlan", () => {
  const prompt = {
    assetId: "pool-1",
    expectedQuantity: 14,
    unitOfMeasure: "pcs",
  };
  const held = { "pool-1": { ...POOL_COUNT, foundQuantity: 9 } };

  it("keeps no count for a scan the server refused, and says how to retry", () => {
    const plan = countSavePlan({
      prompt,
      foundQuantity: 12,
      auditCounts: held,
      refusedScans: new Map([["pool-1", "The asset was deleted."]]),
      isSaved: true,
    });
    expect(plan.kind).toBe("refused");
    if (plan.kind !== "refused") return;
    expect(plan.message).toContain("Remove the row and scan the code again");
  });

  it("hands a recount the count the audit held before it", () => {
    expect(
      countSavePlan({
        prompt,
        foundQuantity: 12,
        auditCounts: held,
        refusedScans: new Map(),
        isSaved: true,
      })
    ).toEqual({
      kind: "save",
      count: {
        expectedQuantity: 14,
        foundQuantity: 12,
        unitOfMeasure: "pcs",
        unsaved: true,
      },
      heldCount: 9,
    });
  });

  it("holds null for a recount of a scan saved without a count", () => {
    const plan = countSavePlan({
      prompt,
      foundQuantity: 12,
      auditCounts: {},
      refusedScans: new Map(),
      isSaved: true,
    });
    expect(plan).toMatchObject({ kind: "save", heldCount: null });
  });

  it("sends a first count with nothing held", () => {
    const plan = countSavePlan({
      prompt,
      foundQuantity: 12,
      auditCounts: held,
      refusedScans: new Map(),
      isSaved: false,
    });
    expect(plan.kind).toBe("save");
    expect(plan).not.toHaveProperty("heldCount");
  });
});

describe("the reason a failing recount holds Complete Audit", () => {
  // A saved scan whose recount keeps failing: the hook takes it out of the
  // saved set to send it again (`resendSaved`), and its new count stays
  // unsaved until it lands.
  const recounted = "pool-a";
  const recountedRow = scan(recounted, { title: "Camera A" });
  const recountedCount: AuditCount = {
    ...POOL_COUNT,
    foundQuantity: 9,
    unsaved: true,
  };
  const BARE =
    'The new count for "Camera A" could not be saved and is being retried. Reload the page to keep the count the audit holds.';
  const SAFE =
    'The new count for "Camera A" could not be saved and is being retried. Finish or wait for your other scans and counts first, then reload the page to keep the count the audit holds.';

  /** The reason as the scanner computes it, through the same helpers. */
  function reasonFor({
    items,
    counts,
    saved = new Set<string>(),
    isRemovingScan = false,
    failingRecounts = [recounted],
  }: {
    items: ScanListItems;
    counts: Record<string, AuditCount>;
    saved?: Set<string>;
    isRemovingScan?: boolean;
    failingRecounts?: string[];
  }) {
    const except = new Set(failingRecounts);
    const listed = new Set(
      Object.values(items)
        .map((item) => item?.data?.id)
        .filter((id): id is string => Boolean(id))
    );
    return completeAuditDisabledReason({
      removeRefusal: null,
      pendingScanCount: countScansToSave(items, counts, saved),
      isRemovingScan,
      hasUnsavedCount: hasUnsavedCounts(counts, listed),
      failingRecountNames: failingScanNames(items, failingRecounts),
      otherWorkAtRisk:
        isRemovingScan ||
        reloadWouldLoseWork({
          pendingScanCount: countScansToSave(
            items,
            counts,
            saved,
            new Set(),
            except
          ),
          items,
          auditCounts: counts,
          listedAssetIds: listed,
          exceptAssetIds: except,
        }),
    });
  }

  it("says to reload outright when a reload would lose nothing else", () => {
    expect(
      reasonFor({
        items: { "qr-a": recountedRow },
        counts: { [recounted]: recountedCount },
      })
    ).toBe(BARE);
  });

  it.each([
    [
      "a code still being looked up",
      { "qr-x": {} } as unknown as ScanListItems,
      {},
      new Set<string>(),
      false,
    ],
    [
      "a pool waiting for its first count",
      { "qr-p": scan("pool-b") },
      { "pool-b": POOL_COUNT },
      new Set<string>(),
      false,
    ],
    [
      "another scan saving",
      { "qr-l": scan("laptop") },
      {},
      new Set<string>(),
      false,
    ],
    [
      "another count entered and not saved",
      { "qr-p": scan("pool-b") },
      { "pool-b": { ...POOL_COUNT, foundQuantity: 3, unsaved: true } },
      new Set(["pool-b"]),
      false,
    ],
    ["a removal on its way", {}, {}, new Set<string>(), true],
  ])(
    "says to finish or wait first beside %s",
    (_label, other, otherCounts, saved, isRemovingScan) => {
      expect(
        reasonFor({
          items: { "qr-a": recountedRow, ...other },
          counts: { [recounted]: recountedCount, ...otherCounts },
          saved,
          isRemovingScan,
        })
      ).toBe(SAFE);
    }
  );

  it("counts several failing recounts, with the same rule", () => {
    const items = {
      "qr-a": recountedRow,
      "qr-c": scan("pool-c", { title: "Camera C" }),
    };
    const counts = {
      [recounted]: recountedCount,
      "pool-c": { ...recountedCount },
    };
    expect(
      reasonFor({ items, counts, failingRecounts: [recounted, "pool-c"] })
    ).toBe(
      "2 new counts could not be saved and are being retried. Reload the page to keep the counts the audit holds."
    );
    expect(
      reasonFor({
        items: { ...items, "qr-l": scan("laptop") },
        counts,
        failingRecounts: [recounted, "pool-c"],
      })
    ).toBe(
      "2 new counts could not be saved and are being retried. Finish or wait for your other scans and counts first, then reload the page to keep the counts the audit holds."
    );
  });
});
