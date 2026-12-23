/**
 * Behavior tests for {@link useAuditScanPersistence}'s non-asset guard.
 *
 * Audits only track assets — kits have no `AuditAsset` record, so
 * submitting a kit's id as `assetId` to `/api/audits/record-scan` would
 * fail server-side and (since the hook retries the first un-persisted
 * item on every effect run) hang the "Saving scans" indicator forever.
 * The normal path already keeps kits out of `scannedItems` with `data`
 * populated (see the `rejectItemType` guard in `generic-item-row.tsx`),
 * but this hook defends independently: it must never submit an item
 * whose `type` isn't `"asset"`, regardless of how it entered the map.
 *
 * Also covers quantity-tracked scans: one is held back until the count dialog
 * has given it a count, then sent with `foundQuantity`.
 *
 * @see {@link file://./use-audit-scan-persistence.ts}
 * @see {@link file://../components/scanner/drawer/generic-item-row.tsx}
 */
import { act, renderHook } from "@testing-library/react";
import type { FetcherWithComponents } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { AuditSessionInfo, ScanListItems } from "~/atoms/qr-scanner";
import {
  completeAuditDisabledReason,
  countScansToSave,
  failingScanNames,
} from "~/components/audit/audit-count-flow";
import type {
  AssetFromQr,
  KitFromQr,
} from "~/routes/api+/get-scanned-item.$qrId";
import { useAuditScanPersistence } from "./use-audit-scan-persistence";

const auditSession: Exclude<AuditSessionInfo, null> = {
  id: "audit-1",
  name: "Test Audit",
  expectedAssetCount: 1,
  foundAssetCount: 0,
  missingAssetCount: 1,
  unexpectedAssetCount: 0,
};

// why: a real `useFetcher()` fetcher requires a full react-router data
// router context. The hook only reads `.state`/`.data` and calls
// `.submit()`, so a minimal object satisfying that shape is enough to
// observe whether persistence attempted a submit.
function makeFetcher(
  overrides: Partial<FetcherWithComponents<unknown>> = {}
): FetcherWithComponents<unknown> {
  return {
    state: "idle",
    data: undefined,
    submit: vi.fn(),
    ...overrides,
  } as unknown as FetcherWithComponents<unknown>;
}

function makeRefs() {
  return {
    persistedItemsRef: { current: new Set<string>() },
    pendingPersistsRef: { current: new Map<string, string>() },
    isRestoringRef: { current: false },
    auditCounts: {},
    // why: the route owns what these callbacks do; spies let a test see
    // whether the hook called them, without the drawer's atoms.
    onCountRequired: vi.fn(),
    onCountSaved: vi.fn(),
  };
}

describe("useAuditScanPersistence", () => {
  it("does not submit a kit's id as assetId", () => {
    const fetcher = makeFetcher();
    const refs = makeRefs();
    const scannedItems: ScanListItems = {
      "qr-kit": {
        data: { id: "kit-1", name: "Kit A" } as unknown as KitFromQr,
        type: "kit",
      },
    };

    renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );

    expect(fetcher.submit).not.toHaveBeenCalled();
  });

  it("still submits a scanned asset's id as assetId (regression guard)", () => {
    const fetcher = makeFetcher();
    const refs = makeRefs();
    const scannedItems: ScanListItems = {
      "qr-asset": {
        data: { id: "asset-1", title: "Asset A" } as unknown as AssetFromQr,
        type: "asset",
      },
    };

    renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );

    expect(fetcher.submit).toHaveBeenCalledTimes(1);
    const [formData] = (fetcher.submit as ReturnType<typeof vi.fn>).mock
      .calls[0] as [FormData, unknown];
    expect(formData.get("assetId")).toBe("asset-1");
  });

  it("skips a kit but still submits a co-scanned asset in the same batch", () => {
    const fetcher = makeFetcher();
    const refs = makeRefs();
    const scannedItems: ScanListItems = {
      "qr-kit": {
        data: { id: "kit-1", name: "Kit A" } as unknown as KitFromQr,
        type: "kit",
      },
      "qr-asset": {
        data: { id: "asset-1", title: "Asset A" } as unknown as AssetFromQr,
        type: "asset",
      },
    };

    renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );

    expect(fetcher.submit).toHaveBeenCalledTimes(1);
    const [formData] = (fetcher.submit as ReturnType<typeof vi.fn>).mock
      .calls[0] as [FormData, unknown];
    expect(formData.get("assetId")).toBe("asset-1");
  });

  it("holds a quantity-tracked scan back until it has a count", () => {
    const fetcher = makeFetcher();
    const refs = makeRefs();
    const scannedItems: ScanListItems = {
      "qr-pool": {
        data: {
          id: "pool-1",
          title: "Sandbag",
          type: "QUANTITY_TRACKED",
          quantity: 14,
        } as unknown as AssetFromQr,
        type: "asset",
      },
    };

    renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );

    expect(fetcher.submit).not.toHaveBeenCalled();
  });

  it("sends the count with a counted quantity-tracked scan", () => {
    const fetcher = makeFetcher();
    const refs = makeRefs();
    // A restored row carries no asset type; its count entry marks it.
    const scannedItems: ScanListItems = {
      "qr-pool": {
        data: { id: "pool-1", title: "Sandbag" } as unknown as AssetFromQr,
        type: "asset",
      },
    };

    renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: {
          "pool-1": {
            expectedQuantity: 14,
            foundQuantity: 0,
            unitOfMeasure: "pcs",
          },
        },
      })
    );

    expect(fetcher.submit).toHaveBeenCalledTimes(1);
    const [formData] = (fetcher.submit as ReturnType<typeof vi.fn>).mock
      .calls[0] as [FormData, unknown];
    // Zero is a count, not a missing one.
    expect(formData.get("foundQuantity")).toBe("0");
  });

  it("does not send a count for an individual asset", () => {
    const fetcher = makeFetcher();
    const refs = makeRefs();
    const scannedItems: ScanListItems = {
      "qr-asset": {
        data: {
          id: "asset-1",
          title: "Camera",
          type: "INDIVIDUAL",
        } as unknown as AssetFromQr,
        type: "asset",
      },
    };

    renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );

    const [formData] = (fetcher.submit as ReturnType<typeof vi.fn>).mock
      .calls[0] as [FormData, unknown];
    expect(formData.has("foundQuantity")).toBe(false);
  });

  it("hands a count-required answer to the caller and frees the scan to retry", () => {
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onCountRequired = vi.fn();
    const refs = makeRefs();
    refs.pendingPersistsRef.current.set("pool-1", "qr-pool");
    const answer = {
      success: false,
      status: "count-required",
      assetId: "pool-1",
      assetTitle: "Sandbag",
      expectedQuantity: 14,
      foundQuantity: null,
      unitOfMeasure: "pcs",
    };
    const fetcher = makeFetcher({ data: answer });

    renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: {},
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        onCountRequired,
      })
    );

    expect(onCountRequired).toHaveBeenCalledWith(answer);
    expect(refs.pendingPersistsRef.current.size).toBe(0);
    expect(refs.persistedItemsRef.current.has("pool-1")).toBe(false);
  });

  it("marks every request as coming from a scanner that asks for counts", () => {
    const fetcher = makeFetcher();
    const refs = makeRefs();

    renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: {
          "qr-asset": {
            data: { id: "asset-1", title: "Camera" } as unknown as AssetFromQr,
            type: "asset",
          },
        },
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );

    const [formData] = (fetcher.submit as ReturnType<typeof vi.fn>).mock
      .calls[0] as [FormData, unknown];
    // why: the server records count-less scans uncounted only for pages that
    // lack this marker (loaded before audits counted units).
    expect(formData.get("countAware")).toBe("1");
  });

  it("sends a recount again when it was saved while the first count was in flight", () => {
    const refs = makeRefs();
    const pool = {
      "qr-pool": {
        data: { id: "pool-1", title: "Sandbag" } as unknown as AssetFromQr,
        type: "asset" as const,
      },
    };
    let fetcher = makeFetcher();
    let counts = {
      "pool-1": {
        expectedQuantity: 14,
        foundQuantity: 8,
        unitOfMeasure: "pcs",
      },
    };

    const { rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: pool,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: counts,
      })
    );
    expect(refs.pendingPersistsRef.current.has("pool-1")).toBe(true);

    // The auditor recounts to 6 while the request carrying 8 is in flight,
    // then the server answers that 8 was saved.
    counts = {
      "pool-1": {
        expectedQuantity: 14,
        foundQuantity: 6,
        unitOfMeasure: "pcs",
      },
    };
    fetcher = makeFetcher({
      state: "idle",
      data: { success: true, foundQuantity: 8 },
    });
    rerender();

    expect(refs.persistedItemsRef.current.has("pool-1")).toBe(false);
    const lastSubmit = (
      fetcher.submit as ReturnType<typeof vi.fn>
    ).mock.calls.at(-1) as [FormData, unknown] | undefined;
    expect(lastSubmit?.[0].get("foundQuantity")).toBe("6");
  });

  it("reports a refused first scan with a count as a refused scan, with its message", () => {
    const refs = makeRefs();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onCountFailed = vi.fn();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onScanRefused = vi.fn();
    const counts = {
      "pool-1": {
        expectedQuantity: 14,
        foundQuantity: 9,
        unitOfMeasure: "pcs",
        unsaved: true,
      },
    };
    let fetcher = makeFetcher();
    const pool = {
      "qr-pool": {
        data: { id: "pool-1", title: "Sandbag" } as unknown as AssetFromQr,
        type: "asset" as const,
      },
    };

    const { rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: pool,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: counts,
        onCountFailed,
        onScanRefused,
      })
    );
    fetcher = makeFetcher({
      state: "idle",
      data: { error: { message: "This audit is archived." }, refused: true },
    });
    rerender();

    // Never saved, so it is a refused scan (an error row), not a refused
    // recount: the row must not keep reading as located.
    expect(onScanRefused).toHaveBeenCalledWith(
      ["pool-1"],
      "This audit is archived."
    );
    expect(onCountFailed).not.toHaveBeenCalled();
  });

  it("keeps a count pending through a transient server failure", () => {
    const refs = makeRefs();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onCountFailed = vi.fn();
    const counts = {
      "pool-1": {
        expectedQuantity: 14,
        foundQuantity: 9,
        unitOfMeasure: "pcs",
        unsaved: true,
      },
    };
    let fetcher = makeFetcher();
    const pool = {
      "qr-pool": {
        data: { id: "pool-1", title: "Sandbag" } as unknown as AssetFromQr,
        type: "asset" as const,
      },
    };

    const { rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: pool,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: counts,
        onCountFailed,
      })
    );
    fetcher = makeFetcher({
      state: "idle",
      data: {
        error: { message: "Failed to record audit scan" },
        refused: false,
      },
    });
    rerender();

    expect(onCountFailed).not.toHaveBeenCalled();
  });

  it("reports the count the server kept when it differs from the one sent", () => {
    const refs = makeRefs();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onCountSaved = vi.fn();
    refs.pendingPersistsRef.current.set("pool-1", "qr-pool");
    const counts = {
      "pool-1": {
        expectedQuantity: 14,
        foundQuantity: 9,
        unitOfMeasure: "pcs",
      },
    };
    // The first render sends 9; the server answers it kept 6 (audit finished).
    let fetcher = makeFetcher();
    const pool = {
      "qr-pool": {
        data: { id: "pool-1", title: "Sandbag" } as unknown as AssetFromQr,
        type: "asset" as const,
      },
    };
    refs.pendingPersistsRef.current.clear();

    const { rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: pool,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: counts,
        onCountSaved,
      })
    );
    fetcher = makeFetcher({
      state: "idle",
      data: { success: true, foundQuantity: 6 },
    });
    rerender();

    expect(onCountSaved).toHaveBeenCalledWith("pool-1", 6, true);
    expect(refs.persistedItemsRef.current.has("pool-1")).toBe(true);
  });
});

describe("a scan the server refuses for good", () => {
  const camera: ScanListItems = {
    "qr-camera": {
      data: { id: "camera-1", title: "Camera" } as unknown as AssetFromQr,
      type: "asset",
    },
  };

  /** What "Complete audit" says after the hook answered. */
  function completionHold(
    scannedItems: ScanListItems,
    refs: ReturnType<typeof makeRefs>,
    refusedAssetIds: ReadonlyMap<string, string>
  ) {
    const pendingScanCount = countScansToSave(
      scannedItems,
      {},
      refs.persistedItemsRef.current,
      refusedAssetIds
    );
    return {
      pendingScanCount,
      reason: completeAuditDisabledReason({
        removeRefusal: null,
        pendingScanCount,
        isRemovingScan: false,
        hasUnsavedCount: false,
      }),
    };
  }

  it("stops holding Complete audit, says why, and is not sent again", () => {
    const refs = makeRefs();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onScanRefused = vi.fn();
    let fetcher = makeFetcher();
    let scannedItems = camera;

    const { result, rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        onScanRefused,
      })
    );
    expect(fetcher.submit).toHaveBeenCalledTimes(1);
    // While it is on its way, the button is held and says so.
    expect(completionHold(camera, refs, result.current.refusedScans)).toEqual({
      pendingScanCount: 1,
      reason: "Saving 1 scan. You can complete the audit once it is saved.",
    });

    fetcher = makeFetcher({
      state: "idle",
      data: { error: { message: "Asset not found" }, refused: true },
    });
    rerender();

    expect(onScanRefused).toHaveBeenCalledWith(["camera-1"], "Asset not found");
    expect(completionHold(camera, refs, result.current.refusedScans)).toEqual({
      pendingScanCount: 0,
      reason: null,
    });

    // The next idle render does not send it again.
    fetcher = makeFetcher();
    rerender();
    expect(fetcher.submit).not.toHaveBeenCalled();

    // Removing the row and scanning the code again sends it again.
    scannedItems = {};
    rerender();
    scannedItems = camera;
    fetcher = makeFetcher();
    rerender();
    expect(fetcher.submit).toHaveBeenCalledTimes(1);
  });

  it("is not taken for the refused one when its row is removed and scanned again mid-request", () => {
    const refs = makeRefs();
    let fetcher = makeFetcher();
    let scannedItems = camera;

    const { rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );
    fetcher = makeFetcher({
      state: "idle",
      data: { error: { message: "Asset not found" }, refused: true },
    });
    rerender();

    // Another request is in flight while the row goes and comes back.
    fetcher = makeFetcher({ state: "submitting" });
    scannedItems = {};
    rerender();
    scannedItems = camera;
    rerender();
    expect(fetcher.submit).not.toHaveBeenCalled();

    fetcher = makeFetcher();
    rerender();
    expect(fetcher.submit).toHaveBeenCalledTimes(1);
  });

  it("treats an answer of no known shape as transient and sends the scan again after a pause", () => {
    // why: the retry waits on a timer; fake timers let the test step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();

      const { rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      expect(fetcher.submit).toHaveBeenCalledTimes(1);

      fetcher = makeFetcher({ state: "idle", data: {} });
      rerender();

      // Nothing is left pending for the old request, and nothing is sent yet.
      expect(refs.pendingPersistsRef.current.size).toBe(0);
      expect(fetcher.submit).not.toHaveBeenCalled();

      // After the pause the scan is sent again.
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
      expect(refs.persistedItemsRef.current.has("camera-1")).toBe(false);
      expect(refs.pendingPersistsRef.current.get("camera-1")).toBe("qr-camera");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the scan again when the retry timer fires a moment before the clock reaches the deadline", () => {
    // why: the retry waits on a timer; fake timers let the test step past it
    // and set the clock apart from it, as a browser timer that fires early.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();

      const { rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      fetcher = makeFetcher({ state: "idle", data: {} });
      rerender();
      expect(fetcher.submit).not.toHaveBeenCalled();

      // The clock runs 1 ms behind the timer: when the timer fires, the
      // deadline has not quite been reached.
      vi.setSystemTime(Date.now() - 1);
      act(() => {
        vi.advanceTimersByTime(1_000);
      });

      expect(fetcher.submit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps holding Complete audit through transient failures, retrying after a pause that doubles", () => {
    // why: the retry waits on a timer; fake timers let the test step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      // why: the drawer owns what a callback does with the answer; a spy
      // records which callback the hook chose and with what.
      const onScanRefused = vi.fn();
      let fetcher = makeFetcher();
      const failure = () =>
        makeFetcher({
          state: "idle",
          data: {
            error: { message: "Failed to record audit scan" },
            refused: false,
          },
        });

      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
          onScanRefused,
        })
      );
      fetcher = failure();
      rerender();

      expect(onScanRefused).not.toHaveBeenCalled();
      // Not sent again at once, and still holding Complete audit.
      expect(fetcher.submit).not.toHaveBeenCalled();
      expect(
        completionHold(camera, refs, result.current.refusedScans)
          .pendingScanCount
      ).toBe(1);
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(fetcher.submit).toHaveBeenCalledTimes(1);

      // A second failure in a row waits twice as long.
      fetcher = failure();
      rerender();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(fetcher.submit).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an answer applies only to the scan it belongs to", () => {
  const twoScans: ScanListItems = {
    "qr-a": {
      data: { id: "asset-a", title: "Camera A" } as unknown as AssetFromQr,
      type: "asset",
    },
    "qr-b": {
      data: { id: "asset-b", title: "Camera B" } as unknown as AssetFromQr,
      type: "asset",
    },
  };

  /** The asset ids each submit of this fetcher sent, in order. */
  function sentAssetIds(fetcher: FetcherWithComponents<unknown>) {
    return (fetcher.submit as ReturnType<typeof vi.fn>).mock.calls.map(
      ([form]) => (form as FormData).get("assetId")
    );
  }

  it("refuses only the scan whose request was refused; the next stays pending", () => {
    const refs = makeRefs();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onScanRefused = vi.fn();
    let fetcher = makeFetcher();

    const { result, rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: twoScans,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        onScanRefused,
      })
    );
    expect(sentAssetIds(fetcher)).toEqual(["asset-a"]);

    // A's answer: refused. B is sent only after it is handled.
    fetcher = makeFetcher({
      state: "idle",
      data: { error: { message: "Asset not found" }, refused: true },
    });
    rerender();

    expect(onScanRefused).toHaveBeenCalledTimes(1);
    expect(onScanRefused).toHaveBeenCalledWith(["asset-a"], "Asset not found");
    expect(result.current.refusedScans.has("asset-b")).toBe(false);
    expect(sentAssetIds(fetcher)).toEqual(["asset-b"]);
    expect(refs.pendingPersistsRef.current.has("asset-b")).toBe(true);
    // B is still on its way, so it still holds Complete audit.
    expect(
      countScansToSave(
        twoScans,
        {},
        refs.persistedItemsRef.current,
        result.current.refusedScans
      )
    ).toBe(1);
  });

  it("marks only the answered scan saved", () => {
    const refs = makeRefs();
    let fetcher = makeFetcher();

    const { rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: twoScans,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );
    fetcher = makeFetcher({ state: "idle", data: { success: true } });
    rerender();

    expect([...refs.persistedItemsRef.current]).toEqual(["asset-a"]);
    expect(sentAssetIds(fetcher)).toEqual(["asset-b"]);
  });
});

describe("a refused recount of a saved scan", () => {
  it("keeps the scan saved and reports only the count as refused", () => {
    const refs = makeRefs();
    refs.persistedItemsRef.current.add("pool-1");
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onCountFailed = vi.fn();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onScanRefused = vi.fn();
    const pool: ScanListItems = {
      "qr-pool": {
        data: { id: "pool-1", title: "Sandbag" } as unknown as AssetFromQr,
        type: "asset",
      },
    };
    const counts = {
      "pool-1": {
        expectedQuantity: 14,
        foundQuantity: 5,
        unitOfMeasure: "pcs",
        unsaved: true,
      },
    };
    let fetcher = makeFetcher();

    const { result, rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: pool,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: counts,
        onCountFailed,
        onScanRefused,
      })
    );
    act(() => result.current.resendSaved("pool-1", 8));
    expect(fetcher.submit).toHaveBeenCalledTimes(1);

    fetcher = makeFetcher({
      state: "idle",
      data: {
        error: { message: "Archived audits are read-only." },
        refused: true,
      },
    });
    rerender();

    // The count the audit holds comes back with the refusal.
    expect(onCountFailed).toHaveBeenCalledWith(
      ["pool-1"],
      "Archived audits are read-only.",
      new Map([["pool-1", 8]])
    );
    expect(onScanRefused).not.toHaveBeenCalled();
    expect(result.current.refusedScans.has("pool-1")).toBe(false);
    expect(refs.persistedItemsRef.current.has("pool-1")).toBe(true);
  });
});

describe("a recount whose row was removed and scanned again", () => {
  it("takes the new scan's refusal for a refused scan, not a recount", () => {
    const refs = makeRefs();
    refs.persistedItemsRef.current.add("pool-1");
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onCountFailed = vi.fn();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onScanRefused = vi.fn();
    const pool: ScanListItems = {
      "qr-pool": {
        data: { id: "pool-1", title: "Sandbag" } as unknown as AssetFromQr,
        type: "asset",
      },
    };
    const counts = {
      "pool-1": {
        expectedQuantity: 14,
        foundQuantity: 5,
        unitOfMeasure: "pcs",
        unsaved: true,
      },
    };
    let fetcher = makeFetcher();
    let scannedItems: ScanListItems = pool;

    const { result, rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: counts,
        onCountFailed,
        onScanRefused,
      })
    );
    act(() => result.current.resendSaved("pool-1", 8));

    // The row is removed (the drawer forgets it) while the recount is on its
    // way, then the code is scanned again.
    fetcher = makeFetcher({ state: "submitting" });
    refs.pendingPersistsRef.current.delete("pool-1");
    refs.persistedItemsRef.current.delete("pool-1");
    scannedItems = {};
    rerender();
    scannedItems = pool;
    rerender();

    // The recount's own answer arrives, then the new scan is sent.
    fetcher = makeFetcher({ state: "idle", data: { success: true } });
    rerender();
    expect(refs.pendingPersistsRef.current.has("pool-1")).toBe(true);

    // The new scan is refused for good.
    fetcher = makeFetcher({
      state: "idle",
      data: {
        error: { message: "Archived audits are read-only." },
        refused: true,
      },
    });
    rerender();

    expect(onScanRefused).toHaveBeenCalledWith(
      ["pool-1"],
      "Archived audits are read-only."
    );
    expect(onCountFailed).not.toHaveBeenCalled();
    expect(refs.persistedItemsRef.current.has("pool-1")).toBe(false);
  });
});

describe("a count edited while its save is on its way", () => {
  const pool: ScanListItems = {
    "qr-pool": {
      data: { id: "pool-1", title: "Sandbag" } as unknown as AssetFromQr,
      type: "asset",
    },
  };
  const count = (foundQuantity: number) => ({
    "pool-1": {
      expectedQuantity: 14,
      foundQuantity,
      unitOfMeasure: "pcs",
      unsaved: true,
    },
  });
  const archived = {
    error: { message: "Archived audits are read-only." },
    refused: true,
  };

  it("treats a refused resend of an accepted first count as a refused recount", () => {
    const refs = makeRefs();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onCountFailed = vi.fn();
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onScanRefused = vi.fn();
    let counts = count(6);
    let fetcher = makeFetcher();

    const { result, rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: pool,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: counts,
        onCountFailed,
        onScanRefused,
      })
    );
    // The first count (6) is on its way; the auditor changes it to 9.
    counts = count(9);
    fetcher = makeFetcher({ state: "submitting" });
    rerender();

    // The server saves 6; the hook sends 9 again.
    fetcher = makeFetcher({
      state: "idle",
      data: { success: true, foundQuantity: 6 },
    });
    rerender();
    expect(refs.pendingPersistsRef.current.has("pool-1")).toBe(true);

    // The resend is refused: the audit still holds the scan with 6.
    fetcher = makeFetcher({ state: "idle", data: archived });
    rerender();

    expect(onCountFailed).toHaveBeenCalledWith(
      ["pool-1"],
      "Archived audits are read-only.",
      new Map([["pool-1", 6]])
    );
    expect(onScanRefused).not.toHaveBeenCalled();
    expect(result.current.refusedScans.has("pool-1")).toBe(false);
    expect(refs.persistedItemsRef.current.has("pool-1")).toBe(true);
  });

  it("puts back the count a first recount saved when a second one is refused", () => {
    const refs = makeRefs();
    refs.persistedItemsRef.current.add("pool-1");
    // why: the drawer owns what a callback does with the answer; a spy
    // records which callback the hook chose and with what.
    const onCountFailed = vi.fn();
    let counts = count(3);
    let fetcher = makeFetcher();

    const { result, rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: pool,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
        auditCounts: counts,
        onCountFailed,
      })
    );
    // Saved at 5; recount to 3 is sent.
    act(() => result.current.resendSaved("pool-1", 5));
    // A second recount (7) while the first is on its way.
    counts = count(7);
    fetcher = makeFetcher({ state: "submitting" });
    rerender();

    // The server saves 3; the hook sends 7.
    fetcher = makeFetcher({
      state: "idle",
      data: { success: true, foundQuantity: 3 },
    });
    rerender();

    // 7 is refused: the audit holds 3, not the 5 from before.
    fetcher = makeFetcher({ state: "idle", data: archived });
    rerender();

    expect(onCountFailed).toHaveBeenCalledWith(
      ["pool-1"],
      "Archived audits are read-only.",
      new Map([["pool-1", 3]])
    );
  });
});

describe("a scan that keeps failing", () => {
  const twoScans: ScanListItems = {
    "qr-a": {
      data: { id: "asset-a", title: "Camera A" } as unknown as AssetFromQr,
      type: "asset",
    },
    "qr-b": {
      data: { id: "asset-b", title: "Camera B" } as unknown as AssetFromQr,
      type: "asset",
    },
  };
  const serverError = () =>
    makeFetcher({
      state: "idle",
      data: {
        error: { message: "Failed to record audit scan" },
        refused: false,
      },
    });
  /** The asset ids each submit of this fetcher sent, in order. */
  const sentAssetIds = (fetcher: FetcherWithComponents<unknown>) =>
    (fetcher.submit as ReturnType<typeof vi.fn>).mock.calls.map(([form]) =>
      (form as FormData).get("assetId")
    );

  it("does not hold back the next scan while it waits out its pause", () => {
    // why: the pause waits on a timer; fake timers let the test step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();

      const { rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: twoScans,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      expect(sentAssetIds(fetcher)).toEqual(["asset-a"]);

      // A fails: B is sent at once, while A waits out its pause.
      fetcher = serverError();
      rerender();
      expect(sentAssetIds(fetcher)).toEqual(["asset-b"]);

      // B is saved; A is sent again once its own pause is over.
      fetcher = makeFetcher({ state: "idle", data: { success: true } });
      rerender();
      expect(refs.persistedItemsRef.current.has("asset-b")).toBe(true);
      expect(fetcher.submit).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(sentAssetIds(fetcher)).toEqual(["asset-a"]);

      // A keeps failing; it is never sent twice at once, and B stays saved.
      for (let attempt = 0; attempt < 11; attempt++) {
        fetcher = serverError();
        rerender();
        act(() => {
          vi.advanceTimersByTime(30_000);
        });
        expect(sentAssetIds(fetcher)).toEqual(["asset-a"]);
      }
      expect(refs.persistedItemsRef.current.has("asset-b")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names itself and the way out in the reason Complete Audit is held, and frees it when removed", () => {
    // why: the pause waits on a timer; fake timers keep it from firing.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();
      let scannedItems = twoScans;

      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      fetcher = serverError();
      rerender();
      fetcher = makeFetcher({ state: "idle", data: { success: true } });
      rerender();

      const hold = () =>
        completeAuditDisabledReason({
          removeRefusal: null,
          pendingScanCount: countScansToSave(
            scannedItems,
            {},
            refs.persistedItemsRef.current,
            result.current.refusedScans
          ),
          isRemovingScan: false,
          hasUnsavedCount: false,
          failingScanNames: failingScanNames(
            scannedItems,
            result.current.failingAssetIds
          ),
        });
      expect(hold()).toBe(
        '"Camera A" could not be saved and is being retried. Remove its row to complete the audit without it.'
      );

      // Removing the failing row ends its retries and frees Complete Audit.
      scannedItems = { "qr-b": twoScans["qr-b"] };
      rerender();
      expect(result.current.failingAssetIds).toEqual([]);
      expect(hold()).toBeNull();
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(fetcher.submit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the pause after a transient failure", () => {
  const camera: ScanListItems = {
    "qr-camera": {
      data: { id: "camera-1", title: "Camera" } as unknown as AssetFromQr,
      type: "asset",
    },
  };
  const serverError = () =>
    makeFetcher({
      state: "idle",
      data: {
        error: { message: "Failed to record audit scan" },
        refused: false,
      },
    });

  it("stops naming a scan as retrying once a retry is refused for good", () => {
    // why: the pause waits on a timer; fake timers let the test step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();
      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      fetcher = serverError();
      rerender();
      expect(result.current.failingAssetIds).toEqual(["camera-1"]);
      act(() => {
        vi.advanceTimersByTime(1_000);
      });

      fetcher = makeFetcher({
        state: "idle",
        data: { error: { message: "Asset not found" }, refused: true },
      });
      rerender();

      expect(result.current.failingAssetIds).toEqual([]);
      expect(result.current.refusedScans.has("camera-1")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops naming a scan as retrying once its retry asks for a count", () => {
    // why: the pause waits on a timer; fake timers let the test step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();
      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      fetcher = serverError();
      rerender();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });

      fetcher = makeFetcher({
        state: "idle",
        data: {
          success: false,
          status: "count-required",
          assetId: "camera-1",
          assetTitle: "Camera",
          expectedQuantity: 14,
          foundQuantity: null,
          unitOfMeasure: "pcs",
        },
      });
      rerender();

      expect(result.current.failingAssetIds).toEqual([]);
      expect(refs.onCountRequired).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts again at 1 s after a save that a queued recount follows", () => {
    // why: the pause waits on a timer; fake timers let the test step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      const count = (foundQuantity: number) => ({
        "camera-1": {
          expectedQuantity: 14,
          foundQuantity,
          unitOfMeasure: "pcs",
          unsaved: true,
        },
      });
      let counts = count(6);
      let fetcher = makeFetcher();
      const { rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
          auditCounts: counts,
        })
      );
      // A failure, then the resend goes out after its pause.
      fetcher = serverError();
      rerender();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      // A recount while that resend is on its way; the resend is saved, and
      // the recount is sent next.
      counts = count(9);
      fetcher = makeFetcher({ state: "submitting" });
      rerender();
      fetcher = makeFetcher({
        state: "idle",
        data: { success: true, foundQuantity: 6 },
      });
      rerender();
      expect(fetcher.submit).toHaveBeenCalledTimes(1);

      // The recount fails: its pause is 1 s again, not 2 s.
      fetcher = serverError();
      rerender();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops doubling at 30 s: the sixth pause in a row is 30 s, not 32 s", () => {
    // why: the pause waits on a timer; fake timers let the test step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();
      const { rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      // Five failures: pauses of 1, 2, 4, 8 and 16 s.
      for (const pause of [1_000, 2_000, 4_000, 8_000, 16_000]) {
        fetcher = serverError();
        rerender();
        act(() => {
          vi.advanceTimersByTime(pause);
        });
        expect(fetcher.submit).toHaveBeenCalledTimes(1);
      }
      // The sixth pause is capped.
      fetcher = serverError();
      rerender();
      act(() => {
        vi.advanceTimersByTime(29_999);
      });
      expect(fetcher.submit).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts again at 1 s after the scan is saved", () => {
    // why: the pause waits on a timer; fake timers let the test step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      const counts = {
        "camera-1": {
          expectedQuantity: 14,
          foundQuantity: 6,
          unitOfMeasure: "pcs",
          unsaved: true,
        },
      };
      let fetcher = makeFetcher();
      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
          auditCounts: counts,
        })
      );
      // A failure, then the resend is saved.
      fetcher = serverError();
      rerender();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      fetcher = makeFetcher({ state: "idle", data: { success: true } });
      rerender();
      expect(refs.persistedItemsRef.current.has("camera-1")).toBe(true);

      // A recount of the saved scan fails: its pause is 1 s again, not 2 s.
      act(() => result.current.resendSaved("camera-1", 6));
      fetcher = serverError();
      rerender();
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves no timer behind when the scanner closes during a pause", () => {
    // why: the pause waits on a timer; fake timers let the test count them.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();
      const { rerender, unmount } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      fetcher = serverError();
      rerender();
      expect(vi.getTimerCount()).toBe(1);

      unmount();
      expect(vi.getTimerCount()).toBe(0);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(fetcher.submit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a failing recount of a saved scan", () => {
  const camera: ScanListItems = {
    "qr-camera": {
      data: { id: "camera-1", title: "Camera" } as unknown as AssetFromQr,
      type: "asset",
    },
  };

  it("names a failing recount of a saved scan apart from a failing scan", () => {
    // why: the pause waits on a timer; fake timers keep it from firing.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      refs.persistedItemsRef.current.add("camera-1");
      const counts = {
        "camera-1": {
          expectedQuantity: 14,
          foundQuantity: 4,
          unitOfMeasure: "pcs",
          unsaved: true,
        },
      };
      let fetcher = makeFetcher();
      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
          auditCounts: counts,
        })
      );
      act(() => result.current.resendSaved("camera-1", 5));
      fetcher = makeFetcher({
        state: "idle",
        data: {
          error: { message: "Failed to record audit scan" },
          refused: false,
        },
      });
      rerender();

      // The audit holds this scan: it is a failing recount, never a scan
      // whose row should be removed.
      expect(result.current.failingRecountAssetIds).toEqual(["camera-1"]);
      expect(result.current.failingAssetIds).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a row whose save request is on its way", () => {
  const camera: ScanListItems = {
    "qr-a": {
      data: { id: "asset-a", title: "Camera A" } as unknown as AssetFromQr,
      type: "asset",
    },
  };
  const serverError = () =>
    makeFetcher({
      state: "idle",
      data: {
        error: { message: "Failed to record audit scan" },
        refused: false,
      },
    });

  it("can't be removed until the save answers saved, and holds Complete Audit meanwhile", () => {
    const refs = makeRefs();
    let fetcher = makeFetcher();
    const { result, rerender } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: camera,
        expectedAssets: [],
        scanPersistFetcher: fetcher,
        ...refs,
      })
    );
    expect(fetcher.submit).toHaveBeenCalledTimes(1);
    expect(result.current.isSavingScan("asset-a")).toBe(true);
    // The row stays on the list while it saves, so the pending rule holds
    // Complete Audit.
    expect(
      completeAuditDisabledReason({
        removeRefusal: null,
        pendingScanCount: countScansToSave(
          camera,
          {},
          refs.persistedItemsRef.current,
          result.current.refusedScans
        ),
        isRemovingScan: false,
        hasUnsavedCount: false,
      })
    ).toBe("Saving 1 scan. You can complete the audit once it is saved.");

    fetcher = makeFetcher({ state: "idle", data: { success: true } });
    rerender();
    expect(result.current.isSavingScan("asset-a")).toBe(false);
  });

  it("can be removed once the save fails and while it waits out its pause, and not while the retry is on its way", () => {
    // why: the pause waits on a timer; fake timers step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();
      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      fetcher = serverError();
      rerender();
      expect(result.current.isSavingScan("asset-a")).toBe(false);
      expect(result.current.failingAssetIds).toEqual(["asset-a"]);

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
      expect(result.current.isSavingScan("asset-a")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("can be removed after a failed recount of a saved scan, so the removal goes out", () => {
    // why: the pause waits on a timer; fake timers keep it from firing.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      refs.persistedItemsRef.current.add("asset-a");
      let fetcher = makeFetcher();
      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
          auditCounts: {
            "asset-a": {
              expectedQuantity: 14,
              foundQuantity: 4,
              unitOfMeasure: "pcs",
              unsaved: true,
            },
          },
        })
      );
      act(() => result.current.resendSaved("asset-a", 5));
      expect(fetcher.submit).toHaveBeenCalledTimes(1);
      expect(result.current.isSavingScan("asset-a")).toBe(true);

      fetcher = serverError();
      rerender();
      expect(result.current.isSavingScan("asset-a")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("whether this page saw a scan saved", () => {
  const camera: ScanListItems = {
    "qr-a": {
      data: { id: "asset-a", title: "Camera A" } as unknown as AssetFromQr,
      type: "asset",
    },
  };

  it("is not confirmed while failing, and is once saved", () => {
    // why: the pause after the failure waits on a timer; fake timers step past it.
    vi.useFakeTimers();
    try {
      const refs = makeRefs();
      let fetcher = makeFetcher();
      const { result, rerender } = renderHook(() =>
        useAuditScanPersistence({
          auditSession,
          scannedItems: camera,
          expectedAssets: [],
          scanPersistFetcher: fetcher,
          ...refs,
        })
      );
      expect(result.current.isScanConfirmed("asset-a")).toBe(false);

      fetcher = makeFetcher({
        state: "idle",
        data: { error: { message: "Failed" }, refused: false },
      });
      rerender();
      // Failing and retried: a removal now only removes the caller's own.
      expect(result.current.isScanConfirmed("asset-a")).toBe(false);

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      fetcher = makeFetcher({ state: "idle", data: { success: true } });
      rerender();
      expect(result.current.isScanConfirmed("asset-a")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is confirmed for a scan restored from the audit, and while its recount is sent again", () => {
    const refs = makeRefs();
    refs.persistedItemsRef.current.add("asset-a");
    const { result } = renderHook(() =>
      useAuditScanPersistence({
        auditSession,
        scannedItems: camera,
        expectedAssets: [],
        scanPersistFetcher: makeFetcher({ state: "submitting" }),
        ...refs,
      })
    );
    expect(result.current.isScanConfirmed("asset-a")).toBe(true);

    act(() => result.current.resendSaved("asset-a", 5));
    expect(refs.persistedItemsRef.current.has("asset-a")).toBe(false);
    expect(result.current.isScanConfirmed("asset-a")).toBe(true);
  });
});
