import { describe, expect, it, vi } from "vitest";

import type { BookingExpectedAsset, ScanListItems } from "~/atoms/qr-scanner";
import { QUICK_CHECKIN_QR_PREFIX } from "~/atoms/qr-scanner";
import {
  activateCheckinQtySlices,
  buildCheckinQtyBlockers,
  bareQtyScansWithNothingOut,
  canCheckInSlice,
  checkinAssetIdsToSubmit,
  pinAssetScanSlices,
} from "./checkin-qty-slices";

type QtySlice = Extract<BookingExpectedAsset, { kind: "QUANTITY_TRACKED" }>;

/** A quantity-tracked slice of the expected list, as the check-in loader sends it. */
function slice(
  bookingAssetId: string,
  {
    id = "pencils",
    kitId = null,
    remaining,
    unitsOut = remaining,
  }: {
    id?: string;
    kitId?: string | null;
    remaining: number;
    unitsOut?: number;
  }
): QtySlice {
  return {
    kind: "QUANTITY_TRACKED",
    id,
    bookingAssetId,
    title: id,
    kitId,
    kitName: kitId,
    booked: remaining,
    logged: 0,
    remaining,
    unitsOut,
    breakdown: { returned: 0, consumed: 0, lost: 0, damaged: 0 },
    consumptionType: "TWO_WAY",
  };
}

/** The loader's per-slice figures, built from the expected list. */
function infoOf(slices: QtySlice[]) {
  return Object.fromEntries(
    slices.map((s) => [
      s.bookingAssetId,
      {
        booked: s.booked,
        logged: s.logged,
        remaining: s.remaining,
        unitsOut: s.unitsOut,
        consumptionType: s.consumptionType,
      },
    ])
  );
}

/** A resolved scan of an asset (no slice of its own). */
function assetScan(assetId: string): NonNullable<ScanListItems[string]> {
  return {
    type: "asset",
    codeType: "qr",
    data: { id: assetId } as never,
  };
}

/** A resolved scan of a kit. */
function kitScan(kitId: string): NonNullable<ScanListItems[string]> {
  return {
    type: "kit",
    codeType: "qr",
    data: { id: kitId, assetKits: [] } as never,
  };
}

const EMPTY = { primary: "", returned: "", lost: "", damaged: "" };

describe("canCheckInSlice", () => {
  it("is false for a slice whose remaining units never left", () => {
    expect(canCheckInSlice({ remaining: 4, unitsOut: 0 })).toBe(false);
  });

  it("is true for a slice with units out", () => {
    expect(canCheckInSlice({ remaining: 4, unitsOut: 1 })).toBe(true);
  });

  it("is false for a missing or fully reconciled slice", () => {
    expect(canCheckInSlice(undefined)).toBe(false);
    expect(canCheckInSlice({ remaining: 0, unitsOut: 3 })).toBe(false);
  });

  it("reads remaining alone for a list without units out", () => {
    expect(canCheckInSlice({ remaining: 2 })).toBe(true);
  });
});

describe("activateCheckinQtySlices", () => {
  it("a kit scan activates only the member slice with units out", () => {
    const expected = [
      slice("ba-out", { id: "pencils", kitId: "kit-a", remaining: 3 }),
      slice("ba-never-left", {
        id: "markers",
        kitId: "kit-a",
        remaining: 5,
        unitsOut: 0,
      }),
    ];
    const items: ScanListItems = { "qr-kit": kitScan("kit-a") };

    const { activated, qrIdByBookingAssetId } = activateCheckinQtySlices({
      items,
      expectedAssets: expected,
      sliceIdByScanKey: {},
      qtyInfoByBookingAssetId: infoOf(expected),
    });

    expect([...activated]).toEqual(["ba-out"]);
    expect(qrIdByBookingAssetId.get("ba-out")).toBe("qr-kit");
  });

  it("activates the slice an asset scan is pinned to", () => {
    const expected = [slice("ba-own", { remaining: 2 })];

    const { activated } = activateCheckinQtySlices({
      items: { "qr-1": assetScan("pencils") },
      expectedAssets: expected,
      sliceIdByScanKey: { "qr-1": "ba-own" },
      qtyInfoByBookingAssetId: infoOf(expected),
    });

    expect([...activated]).toEqual(["ba-own"]);
  });

  it("does not activate a ticked slice whose units never left", () => {
    const expected = [slice("ba-own", { remaining: 2, unitsOut: 0 })];
    const key = `${QUICK_CHECKIN_QR_PREFIX}ba-own`;

    const { activated } = activateCheckinQtySlices({
      items: { [key]: assetScan("pencils") },
      expectedAssets: expected,
      sliceIdByScanKey: { [key]: "ba-own" },
      qtyInfoByBookingAssetId: infoOf(expected),
    });

    expect(activated.size).toBe(0);
  });
});

describe("buildCheckinQtyBlockers", () => {
  const EXPECTED_IDS = [
    "qty-no-quantity-entered",
    "qty-exceeds-units-out",
    "qty-nothing-out-on-trip",
  ];

  const build = (
    activated: string[],
    dispositions: Record<string, typeof EMPTY>,
    info: ReturnType<typeof infoOf>
  ) =>
    buildCheckinQtyBlockers({
      activatedQtyBookingAssetIds: new Set(activated),
      qrIdByBookingAssetId: new Map(activated.map((id) => [id, `qr-${id}`])),
      dispositions,
      qtyInfoByBookingAssetId: info,
      nothingOutScanQrIds: [],
      removeItemsFromList: vi.fn(),
    });

  const raised = (built: ReturnType<typeof build>) =>
    built.blockerConfigs.filter((b) => b.condition).map((b) => b.id);

  it("pins the blocker ids", () => {
    const built = build([], {}, {});
    expect(built.blockerConfigs.map((b) => b.id)).toEqual(EXPECTED_IDS);
  });

  it("a kit scan with one never-left member and one out member raises no blocker", () => {
    const expected = [
      slice("ba-out", { id: "pencils", kitId: "kit-a", remaining: 3 }),
      slice("ba-never-left", {
        id: "markers",
        kitId: "kit-a",
        remaining: 5,
        unitsOut: 0,
      }),
    ];
    const info = infoOf(expected);
    const { activated, qrIdByBookingAssetId } = activateCheckinQtySlices({
      items: { "qr-kit": kitScan("kit-a") },
      expectedAssets: expected,
      sliceIdByScanKey: {},
      qtyInfoByBookingAssetId: info,
    });

    const built = buildCheckinQtyBlockers({
      activatedQtyBookingAssetIds: activated,
      qrIdByBookingAssetId,
      // The drawer seeds each activated slice with its returnable units.
      dispositions: { "ba-out": { ...EMPTY, primary: "3" } },
      qtyInfoByBookingAssetId: info,
      nothingOutScanQrIds: [],
      removeItemsFromList: vi.fn(),
    });

    expect(raised(built)).toEqual([]);
  });

  it("raises qty-no-quantity-entered for an activated slice with nothing entered", () => {
    const info = infoOf([slice("ba-1", { remaining: 3 })]);
    const removeItemsFromList = vi.fn();
    const built = buildCheckinQtyBlockers({
      activatedQtyBookingAssetIds: new Set(["ba-1"]),
      qrIdByBookingAssetId: new Map([["ba-1", "qr-1"]]),
      dispositions: { "ba-1": EMPTY },
      qtyInfoByBookingAssetId: info,
      nothingOutScanQrIds: [],
      removeItemsFromList,
    });

    expect(raised(built)).toEqual(["qty-no-quantity-entered"]);
    built.blockerConfigs[0].onResolve();
    expect(removeItemsFromList).toHaveBeenCalledWith(["qr-1"]);
  });

  it("raises qty-exceeds-units-out when the entry passes the units out, not the remaining", () => {
    const info = infoOf([slice("ba-1", { remaining: 5, unitsOut: 2 })]);

    expect(
      raised(build(["ba-1"], { "ba-1": { ...EMPTY, primary: "3" } }, info))
    ).toEqual(["qty-exceeds-units-out"]);
  });

  it("raises nothing for an entry within the units out", () => {
    const info = infoOf([slice("ba-1", { remaining: 5, unitsOut: 2 })]);

    expect(
      raised(build(["ba-1"], { "ba-1": { ...EMPTY, primary: "2" } }, info))
    ).toEqual([]);
  });
});

describe("pinAssetScanSlices", () => {
  it("keeps a scan on the slice it first resolved to when a sibling later goes out", () => {
    const first = [
      slice("ba-a", { remaining: 2, unitsOut: 0 }),
      slice("ba-b", { kitId: "kit-b", remaining: 3 }),
    ];
    const items: ScanListItems = { "qr-1": assetScan("pencils") };

    const pinned = pinAssetScanSlices({
      items,
      expectedAssets: first,
      previousPins: {},
    });
    expect(pinned["qr-1"]).toBe("ba-b");

    // The loader refreshes: the standalone slice now has 2 units out.
    const reseeded = [
      slice("ba-a", { remaining: 2, unitsOut: 2 }),
      slice("ba-b", { kitId: "kit-b", remaining: 3 }),
    ];
    const afterRefresh = pinAssetScanSlices({
      items,
      expectedAssets: reseeded,
      previousPins: pinned,
    });
    expect(afterRefresh["qr-1"]).toBe("ba-b");

    // B's kit is scanned: its scan covers B, so the pin is dropped.
    const afterKitScan = pinAssetScanSlices({
      items: { ...items, "qr-kit": kitScan("kit-b") },
      expectedAssets: reseeded,
      previousPins: afterRefresh,
    });
    expect(afterKitScan["qr-1"]).toBe("ba-a");
  });

  it("re-resolves when the pinned slice is gone or has nothing out", () => {
    const items: ScanListItems = { "qr-1": assetScan("pencils") };

    expect(
      pinAssetScanSlices({
        items,
        expectedAssets: [slice("ba-a", { remaining: 2 })],
        previousPins: { "qr-1": "ba-gone" },
      })["qr-1"]
    ).toBe("ba-a");

    expect(
      pinAssetScanSlices({
        items,
        expectedAssets: [
          slice("ba-b", { kitId: "kit-b", remaining: 3, unitsOut: 0 }),
          slice("ba-a", { remaining: 2 }),
        ],
        previousPins: { "qr-1": "ba-b" },
      })["qr-1"]
    ).toBe("ba-a");
  });

  it("drops the pin of a removed scan", () => {
    expect(
      pinAssetScanSlices({
        items: {},
        expectedAssets: [slice("ba-a", { remaining: 2 })],
        previousPins: { "qr-1": "ba-a" },
      })
    ).toEqual({});
  });

  it("maps a ticked row to the slice its key names", () => {
    const key = `${QUICK_CHECKIN_QR_PREFIX}ba-b`;

    expect(
      pinAssetScanSlices({
        items: { [key]: assetScan("pencils") },
        expectedAssets: [
          slice("ba-a", { remaining: 2 }),
          slice("ba-b", { kitId: "kit-b", remaining: 3 }),
        ],
        previousPins: {},
      })[key]
    ).toBe("ba-b");
  });

  it("leaves an individual asset scan unmapped", () => {
    expect(
      pinAssetScanSlices({
        items: { "qr-1": assetScan("camera") },
        expectedAssets: [
          {
            kind: "INDIVIDUAL",
            id: "camera",
            bookingAssetId: "ba-cam",
            title: "Camera",
            alreadyCheckedIn: false,
          },
        ],
        previousPins: {},
      })
    ).toEqual({});
  });
});

describe("bareQtyScansWithNothingOut", () => {
  it("reports a bare pool scan whose slices all have nothing out", () => {
    const expected = [
      slice("ba-a", { remaining: 2, unitsOut: 0 }),
      slice("ba-b", { kitId: "kit-b", remaining: 3, unitsOut: 0 }),
    ];
    const items: ScanListItems = {
      "qr-1": assetScan("pencils"),
      "qr-kit": kitScan("kit-b"),
    };
    const sliceIdByScanKey = pinAssetScanSlices({
      items,
      expectedAssets: expected,
      previousPins: {},
    });

    expect(
      bareQtyScansWithNothingOut({
        items,
        expectedAssets: expected,
        sliceIdByScanKey,
      })
    ).toEqual({ qrIds: ["qr-1"], assetIds: ["pencils"] });
  });

  it("leaves a scan that resolves to a slice", () => {
    const expected = [
      slice("ba-a", { remaining: 2, unitsOut: 0 }),
      slice("ba-b", { kitId: "kit-b", remaining: 3 }),
    ];
    const items: ScanListItems = { "qr-1": assetScan("pencils") };
    const sliceIdByScanKey = pinAssetScanSlices({
      items,
      expectedAssets: expected,
      previousPins: {},
    });

    expect(
      bareQtyScansWithNothingOut({
        items,
        expectedAssets: expected,
        sliceIdByScanKey,
      })
    ).toEqual({ qrIds: [], assetIds: [] });
  });

  it("leaves individual assets, fully reconciled pools and ticked rows", () => {
    const tickedKey = `${QUICK_CHECKIN_QR_PREFIX}ba-tick`;
    const expected: BookingExpectedAsset[] = [
      {
        kind: "INDIVIDUAL",
        id: "camera",
        bookingAssetId: "ba-cam",
        title: "Camera",
        alreadyCheckedIn: false,
      },
      slice("ba-done", { id: "tape", remaining: 0, unitsOut: 0 }),
      slice("ba-tick", { id: "rope", remaining: 2, unitsOut: 0 }),
    ];
    const items: ScanListItems = {
      "qr-cam": assetScan("camera"),
      "qr-tape": assetScan("tape"),
      [tickedKey]: assetScan("rope"),
    };

    expect(
      bareQtyScansWithNothingOut({
        items,
        expectedAssets: expected,
        sliceIdByScanKey: pinAssetScanSlices({
          items,
          expectedAssets: expected,
          previousPins: {},
        }),
      })
    ).toEqual({ qrIds: [], assetIds: [] });
  });
});

describe("buildCheckinQtyBlockers: qty-nothing-out-on-trip", () => {
  it("raises for the bare scans given and its resolve removes only them", () => {
    const removeItemsFromList = vi.fn();
    const built = buildCheckinQtyBlockers({
      activatedQtyBookingAssetIds: new Set(),
      qrIdByBookingAssetId: new Map(),
      dispositions: {},
      qtyInfoByBookingAssetId: {},
      nothingOutScanQrIds: ["qr-1"],
      removeItemsFromList,
    });

    const blocker = built.blockerConfigs.find(
      (b) => b.id === "qty-nothing-out-on-trip"
    )!;
    expect(blocker.condition).toBe(true);
    expect(blocker.count).toBe(1);
    blocker.onResolve();
    expect(removeItemsFromList).toHaveBeenCalledWith(["qr-1"]);
  });

  it("does not raise when every pool scan resolves to a slice", () => {
    const built = buildCheckinQtyBlockers({
      activatedQtyBookingAssetIds: new Set(),
      qrIdByBookingAssetId: new Map(),
      dispositions: {},
      qtyInfoByBookingAssetId: {},
      nothingOutScanQrIds: [],
      removeItemsFromList: vi.fn(),
    });

    expect(
      built.blockerConfigs.find((b) => b.id === "qty-nothing-out-on-trip")
        ?.condition
    ).toBe(false);
  });
});

describe("checkinAssetIdsToSubmit", () => {
  it("drops a kit member whose slice has nothing out on this trip", () => {
    const expected = [
      slice("ba-a", { id: "tape", kitId: "kit-1", remaining: 3 }),
      slice("ba-b", { id: "rope", kitId: "kit-1", remaining: 2, unitsOut: 0 }),
    ];
    const items: ScanListItems = { "qr-kit": kitScan("kit-1") };
    const { activated } = activateCheckinQtySlices({
      items,
      expectedAssets: expected,
      sliceIdByScanKey: {},
      qtyInfoByBookingAssetId: infoOf(expected),
    });

    expect(
      checkinAssetIdsToSubmit({
        checkableAssetIds: ["tape", "rope"],
        activatedQtyBookingAssetIds: activated,
        expectedAssets: expected,
      })
    ).toEqual(["tape"]);
  });

  it("drops a bare pool scan with nothing out and keeps individual assets", () => {
    const expected: BookingExpectedAsset[] = [
      {
        kind: "INDIVIDUAL",
        id: "camera",
        bookingAssetId: "ba-cam",
        title: "Camera",
        alreadyCheckedIn: false,
      },
      slice("ba-p", { id: "pencils", remaining: 2, unitsOut: 0 }),
    ];

    expect(
      checkinAssetIdsToSubmit({
        checkableAssetIds: ["camera", "pencils"],
        activatedQtyBookingAssetIds: new Set(),
        expectedAssets: expected,
      })
    ).toEqual(["camera"]);
  });

  it("keeps a pool asset when any of its slices is activated", () => {
    const expected = [
      slice("ba-own", { id: "pencils", remaining: 2, unitsOut: 0 }),
      slice("ba-kit", { id: "pencils", kitId: "kit-1", remaining: 3 }),
    ];

    expect(
      checkinAssetIdsToSubmit({
        checkableAssetIds: ["pencils"],
        activatedQtyBookingAssetIds: new Set(["ba-kit"]),
        expectedAssets: expected,
      })
    ).toEqual(["pencils"]);
  });
});
