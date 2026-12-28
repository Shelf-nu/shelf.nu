/**
 * Tests for reading the answer to an audit scan removal.
 *
 * @see {@link file://./audit-remove-scan.ts}
 */
import { describe, expect, it } from "vitest";
import type { ScanListItem } from "~/atoms/qr-scanner";
import {
  refusedRemovalMessage,
  reloadWouldLoseWork,
} from "./audit-remove-scan";

describe("refusedRemovalMessage", () => {
  it("gives the server's message when the removal was refused", () => {
    expect(
      refusedRemovalMessage({
        error: { message: "This audit is no longer active." },
      })
    ).toBe("This audit is no longer active.");
  });

  it("treats a server failure as refused: the removal rolled back", () => {
    expect(
      refusedRemovalMessage({
        error: { message: "Something went wrong" },
        scanSubmitFailure: { kind: "server", status: 500 },
      })
    ).toBe("Something went wrong");
  });

  it("falls back to a message of its own when the error has none", () => {
    expect(refusedRemovalMessage({ error: {} })).toBe(
      "The server did not remove it."
    );
  });

  it("is null for a removal that went through", () => {
    expect(refusedRemovalMessage({ success: true, error: null })).toBe(null);
    expect(refusedRemovalMessage({ success: true })).toBe(null);
    expect(refusedRemovalMessage(undefined)).toBe(null);
  });
});

describe("reloadWouldLoseWork", () => {
  const camera = {
    data: { id: "asset-1", title: "Camera", type: "INDIVIDUAL" },
    type: "asset",
    codeType: "qr",
  } as unknown as ScanListItem;
  const listed = new Set(["asset-1"]);

  it("lets a reload through when everything is saved", () => {
    expect(
      reloadWouldLoseWork({
        pendingScanCount: 0,
        items: { "qr-1": camera },
        auditCounts: {},
        listedAssetIds: listed,
      })
    ).toBe(false);
  });

  it("holds it while a scan is still saving", () => {
    expect(
      reloadWouldLoseWork({
        pendingScanCount: 1,
        items: { "qr-1": camera },
        auditCounts: {},
        listedAssetIds: listed,
      })
    ).toBe(true);
  });

  it("holds it while a count is entered and not saved", () => {
    expect(
      reloadWouldLoseWork({
        pendingScanCount: 0,
        items: { "qr-1": camera },
        auditCounts: {
          "asset-1": {
            expectedQuantity: 3,
            foundQuantity: 5,
            unitOfMeasure: null,
            unsaved: true,
          },
        },
        listedAssetIds: listed,
      })
    ).toBe(true);
  });

  it("holds it while a scanned code is still being looked up", () => {
    const resolving = { codeType: "qr" } as unknown as ScanListItem;
    expect(
      reloadWouldLoseWork({
        pendingScanCount: 0,
        items: { "qr-1": camera, "qr-2": resolving },
        auditCounts: {},
        listedAssetIds: listed,
      })
    ).toBe(true);
  });

  it("does not wait on a code whose lookup failed", () => {
    const failed = {
      codeType: "qr",
      error: "Not found",
    } as unknown as ScanListItem;
    expect(
      reloadWouldLoseWork({
        pendingScanCount: 0,
        items: { "qr-1": camera, "qr-2": failed },
        auditCounts: {},
        listedAssetIds: listed,
      })
    ).toBe(false);
  });

  const pool = {
    data: { id: "pool-1", title: "Sandbags", type: "QUANTITY_TRACKED" },
    type: "asset",
    codeType: "qr",
  } as unknown as ScanListItem;
  const noCount = {
    "pool-1": {
      expectedQuantity: 14,
      foundQuantity: null,
      unitOfMeasure: null,
    },
  };

  it("holds it while a pool scanned here waits for its count", () => {
    expect(
      reloadWouldLoseWork({
        pendingScanCount: 0,
        items: { "qr-1": pool },
        auditCounts: noCount,
        listedAssetIds: new Set(["pool-1"]),
        isScanSaved: () => false,
      })
    ).toBe(true);
  });

  it("lets a reload through for a pool the audit holds without a count", () => {
    expect(
      reloadWouldLoseWork({
        pendingScanCount: 0,
        items: { "qr-1": pool },
        auditCounts: noCount,
        listedAssetIds: new Set(["pool-1"]),
        isScanSaved: (assetId) => assetId === "pool-1",
      })
    ).toBe(false);
  });
});
