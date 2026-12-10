/**
 * Which state badge a scanned asset row in the audit drawer shows, read from
 * the scanned-asset payload: archived wins over out of service, as on every
 * badge.
 *
 * @see {@link file://./audit-item-row.tsx}
 */
import { describe, expect, it } from "vitest";
import { scannedAssetServiceBadges } from "./audit-item-row";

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
