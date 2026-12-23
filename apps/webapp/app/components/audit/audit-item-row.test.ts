/**
 * Which state badge a scanned asset row in the audit drawer shows, read from
 * the scanned-asset payload: archived wins over out of service, as on every
 * badge.
 *
 * @see {@link file://./audit-item-row.tsx}
 */
import { describe, expect, it } from "vitest";
import {
  refusedRowTitle,
  removeDisabledReasonFor,
  SAVING_SCAN_REMOVE_REASON,
  scannedAssetServiceBadges,
} from "./audit-item-row";

const BROKEN_SINCE = new Date("2026-11-30T09:00:00.000Z");

describe("scannedAssetServiceBadges", () => {
  it("shows Out of service for an out-of-service asset", () => {
    expect(
      scannedAssetServiceBadges({
        archivedAt: null,
        outOfServiceAt: BROKEN_SINCE,
      })
    ).toEqual({ archived: false, outOfService: true });
  });

  it("shows only Archived for an archived asset that is also out of service", () => {
    expect(
      scannedAssetServiceBadges({
        archivedAt: new Date("2026-11-01T09:00:00.000Z"),
        outOfServiceAt: BROKEN_SINCE,
      })
    ).toEqual({ archived: true, outOfService: false });
  });

  it("shows neither for an active, in-service asset", () => {
    expect(
      scannedAssetServiceBadges({ archivedAt: null, outOfServiceAt: null })
    ).toEqual({ archived: false, outOfService: false });
  });
});

describe("SAVING_SCAN_REMOVE_REASON", () => {
  it("says why the row can't be removed yet, and when it can", () => {
    expect(SAVING_SCAN_REMOVE_REASON).toBe(
      "Saving this scan. You can remove it once it is saved."
    );
  });
});

describe("removeDisabledReasonFor", () => {
  const row = (id: string) =>
    ({ type: "asset", codeType: "qr", data: { id } }) as never;
  const saving = (id: string) => id === "busy";

  it("gives the saving reason while the row's own save is on its way", () => {
    expect(removeDisabledReasonFor(row("busy"), saving)).toBe(
      SAVING_SCAN_REMOVE_REASON
    );
  });

  it("gives no reason once the row's save has answered", () => {
    expect(removeDisabledReasonFor(row("done"), saving)).toBeUndefined();
    expect(removeDisabledReasonFor(undefined, saving)).toBeUndefined();
  });
});

describe("refusedRowTitle", () => {
  const row = {
    type: "asset",
    codeType: "qr",
    data: { id: "a1", title: "ZZ Laptop" },
  } as never;

  it("names the asset of a row with an error", () => {
    expect(refusedRowTitle(row, "Not saved: gone")).toBe("ZZ Laptop");
  });

  it("names nothing while the row is fetched", () => {
    expect(refusedRowTitle(row, undefined)).toBeUndefined();
    expect(refusedRowTitle(undefined, "Not found")).toBeUndefined();
  });
});
