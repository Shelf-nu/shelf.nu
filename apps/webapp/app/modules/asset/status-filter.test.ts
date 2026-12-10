/**
 * The status filter values and the display-rule count partition.
 *
 * @see {@link file://./status-filter.ts}
 */
import { AssetStatus } from "@prisma/client";
import { assetDisplayState } from "@shelf/labels";
import { describe, expect, it } from "vitest";
import {
  ASSET_STATUS_FILTER_ITEMS,
  parseAssetStatusFilterValue,
  partitionAssetStatusCounts,
} from "./status-filter";

describe("parseAssetStatusFilterValue", () => {
  it.each([
    ["AVAILABLE", "AVAILABLE"],
    ["IN_CUSTODY", "IN_CUSTODY"],
    ["CHECKED_OUT", "CHECKED_OUT"],
    ["OUT_OF_SERVICE", "OUT_OF_SERVICE"],
  ])("reads %s", (raw, expected) => {
    expect(parseAssetStatusFilterValue(raw)).toBe(expected);
  });

  it.each([
    "ALL",
    "",
    "is:OUT_OF_SERVICE",
    "ARCHIVED",
    "out_of_service",
    null,
    undefined,
  ])("narrows nothing for %s", (raw) => {
    expect(parseAssetStatusFilterValue(raw)).toBeNull();
  });
});

describe("ASSET_STATUS_FILTER_ITEMS", () => {
  it("offers the three statuses and Out of service, in that order", () => {
    expect(Object.values(ASSET_STATUS_FILTER_ITEMS)).toEqual([
      "AVAILABLE",
      "IN_CUSTODY",
      "CHECKED_OUT",
      "OUT_OF_SERVICE",
    ]);
  });
});

describe("partitionAssetStatusCounts", () => {
  it("takes out-of-service AVAILABLE assets out of Available and keeps held ones in their status", () => {
    const counts = partitionAssetStatusCounts({
      inService: [
        { status: AssetStatus.AVAILABLE, count: 10 },
        { status: AssetStatus.IN_CUSTODY, count: 4 },
        { status: AssetStatus.CHECKED_OUT, count: 2 },
      ],
      outOfService: [
        { status: AssetStatus.AVAILABLE, count: 3 },
        { status: AssetStatus.IN_CUSTODY, count: 1 },
        { status: AssetStatus.CHECKED_OUT, count: 5 },
      ],
    });

    expect(counts).toEqual({
      AVAILABLE: 10,
      IN_CUSTODY: 5,
      CHECKED_OUT: 7,
      OUT_OF_SERVICE: 3,
    });
    // A partition: the buckets sum to every asset counted on both sides.
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    expect(total).toBe(25);
  });

  it("answers zero for a status no asset has", () => {
    expect(
      partitionAssetStatusCounts({
        inService: [{ status: AssetStatus.IN_CUSTODY, count: 2 }],
        outOfService: [],
      })
    ).toEqual({
      AVAILABLE: 0,
      IN_CUSTODY: 2,
      CHECKED_OUT: 0,
      OUT_OF_SERVICE: 0,
    });
  });

  it.each(Object.values(AssetStatus))(
    "puts an out-of-service %s asset in the bucket its badge names",
    (status) => {
      const counts = partitionAssetStatusCounts({
        inService: [],
        outOfService: [{ status, count: 1 }],
      });
      const { state } = assetDisplayState({
        status,
        outOfServiceAt: "2026-12-01T09:00:00.000Z",
      });

      expect(counts[state as keyof typeof counts]).toBe(1);
    }
  );
});
