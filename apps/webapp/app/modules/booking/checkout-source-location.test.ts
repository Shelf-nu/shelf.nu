import {
  AS_PLANNED_SOURCE,
  asPlannedSourceLabel,
} from "@shelf/quantity-control";
import { describe, expect, it } from "vitest";

import type {
  PoolSourceSnapshot,
  SliceSourceInput,
} from "./checkout-source-location";
import {
  unitsLeavingNow,
  UNPLACED_SOURCE_FORM_VALUE,
  ALLOCATION_SOURCE_FORM_VALUE,
  asPlannedLabel,
  checkinPlacementSources,
  checkinStockEvents,
  isManualSourceSlice,
  checkoutSourceOptions,
  plannedDispatchSummary,
  defaultSourceLocationId,
  parseSourceLocationsFromFormData,
  poolAsksForSource,
  resolveSliceSource,
  sliceForDisposition,
  sourceLocationFieldName,
  spreadUntaggedCheckin,
  placementSourcesForShares,
  sourceSubmissionFromRecord,
  submittedSourceForSlice,
} from "./checkout-source-location";

const cameraRoom = {
  locationId: "loc-camera",
  name: "Camera Room",
  placed: 60,
  inCustody: 0,
  onBooking: 0,
  left: 60,
};
const studio = {
  locationId: "loc-studio",
  name: "Studio",
  placed: 40,
  inCustody: 0,
  onBooking: 0,
  left: 40,
};

/** A pool's snapshot; the unplaced units have `unplacedLeft` left (all, by default). */
function snapshot(
  placements: PoolSourceSnapshot["placements"],
  unplaced = 0,
  unplacedLeft = unplaced
): PoolSourceSnapshot {
  return { placements, unplaced, unplacedLeft };
}

function input(overrides: Partial<SliceSourceInput> = {}): SliceSourceInput {
  return {
    checkedOutQuantity: 0,
    isKitSlice: false,
    kitLocationId: null,
    submitted: undefined,
    snapshot: snapshot([cameraRoom, studio]),
    ...overrides,
  };
}

describe("poolAsksForSource", () => {
  it("asks only for a pool at two or more manual placements", () => {
    expect(poolAsksForSource(snapshot([]))).toBe(false);
    expect(poolAsksForSource(snapshot([], 10))).toBe(false);
    expect(poolAsksForSource(snapshot([cameraRoom]))).toBe(false);
    expect(poolAsksForSource(snapshot([cameraRoom], 25))).toBe(false);
    expect(poolAsksForSource(snapshot([cameraRoom, studio]))).toBe(true);
  });
});

describe("defaultSourceLocationId", () => {
  it("records nothing for a pool with no placements", () => {
    expect(defaultSourceLocationId(snapshot([], 100))).toBeNull();
  });

  it("records the only placement when no units are unplaced", () => {
    expect(defaultSourceLocationId(snapshot([cameraRoom]))).toBe("loc-camera");
  });

  it("records nothing for one placement next to unplaced units", () => {
    expect(defaultSourceLocationId(snapshot([cameraRoom], 5))).toBeNull();
  });

  it("picks the placement with the most units left", () => {
    expect(
      defaultSourceLocationId(
        snapshot([
          { ...cameraRoom, left: 12 },
          { ...studio, left: 30 },
        ])
      )
    ).toBe("loc-studio");
  });

  it("goes by units left, not units placed", () => {
    // Camera Room holds more, but most of it is already in custody.
    expect(
      defaultSourceLocationId(
        snapshot([
          { ...cameraRoom, placed: 60, inCustody: 0, onBooking: 0, left: 5 },
          { ...studio, placed: 40, inCustody: 0, onBooking: 0, left: 40 },
        ])
      )
    ).toBe("loc-studio");
  });

  it("falls back to the unplaced units when no placement has any left", () => {
    expect(
      defaultSourceLocationId(
        snapshot(
          [
            { ...cameraRoom, left: 0 },
            { ...studio, left: 0 },
          ],
          10
        )
      )
    ).toBeNull();
  });

  it("keeps a location when nothing anywhere has units left", () => {
    // 10 unplaced, all of them already in custody.
    expect(
      defaultSourceLocationId(
        snapshot(
          [
            { ...cameraRoom, left: 0 },
            { ...studio, left: 0 },
          ],
          10,
          0
        )
      )
    ).toBe("loc-camera");
  });

  it("keeps the earliest placement on a tie", () => {
    expect(
      defaultSourceLocationId(
        snapshot([
          { ...cameraRoom, left: 20 },
          { ...studio, left: 20 },
        ])
      )
    ).toBe("loc-camera");
  });

  it("never picks the unplaced units on its own for a multi-placed pool", () => {
    expect(
      defaultSourceLocationId(
        snapshot(
          [
            { ...cameraRoom, left: 3 },
            { ...studio, left: 2 },
          ],
          500
        )
      )
    ).toBe("loc-camera");
  });
});

describe("resolveSliceSource", () => {
  it("keeps the recorded source when the slice was sent out before", () => {
    expect(
      resolveSliceSource(
        input({
          checkedOutQuantity: 4,
          submitted: { locationId: "loc-studio" },
        })
      )
    ).toEqual({ action: "keep" });
  });

  it("records the kit's location for a kit slice and ignores any answer", () => {
    expect(
      resolveSliceSource(
        input({
          isKitSlice: true,
          kitLocationId: "loc-kit-shelf",
          submitted: { locationId: "loc-studio" },
        })
      )
    ).toEqual({ action: "record", locationId: "loc-kit-shelf", reason: "kit" });
  });

  it("records nothing for a kit slice whose kit has no location", () => {
    expect(
      resolveSliceSource(input({ isKitSlice: true, kitLocationId: null }))
    ).toEqual({ action: "record", locationId: null, reason: "kit" });
  });

  it("records the submitted placement", () => {
    expect(
      resolveSliceSource(input({ submitted: { locationId: "loc-studio" } }))
    ).toEqual({
      action: "record",
      locationId: "loc-studio",
      reason: "submitted",
    });
  });

  it("records an explicit Unplaced as nothing while the pool has unplaced units", () => {
    expect(
      resolveSliceSource(
        input({
          submitted: { locationId: null },
          snapshot: snapshot([cameraRoom, studio], 12),
        })
      )
    ).toEqual({ action: "record", locationId: null, reason: "unplaced" });
  });

  it("flags Unplaced for a pool with no unplaced units", () => {
    expect(
      resolveSliceSource(input({ submitted: { locationId: null } }))
    ).toEqual({ action: "invalid", locationId: null });
  });
  it("flags a submitted location the pool is not placed at", () => {
    expect(
      resolveSliceSource(input({ submitted: { locationId: "loc-elsewhere" } }))
    ).toEqual({ action: "invalid", locationId: "loc-elsewhere" });
  });

  it("falls back to the most-left placement when nothing was submitted (old phone app)", () => {
    expect(
      resolveSliceSource(
        input({
          snapshot: snapshot([
            { ...cameraRoom, left: 10 },
            { ...studio, left: 40 },
          ]),
        })
      )
    ).toEqual({
      action: "record",
      locationId: "loc-studio",
      reason: "most-left",
    });
  });

  it("names why nothing was recorded for 0 and 1+unplaced placements", () => {
    expect(resolveSliceSource(input({ snapshot: snapshot([], 9) }))).toEqual({
      action: "record",
      locationId: null,
      reason: "no-placement",
    });
    expect(
      resolveSliceSource(input({ snapshot: snapshot([cameraRoom], 9) }))
    ).toEqual({
      action: "record",
      locationId: null,
      reason: "placement-and-unplaced",
    });
    expect(
      resolveSliceSource(input({ snapshot: snapshot([cameraRoom]) }))
    ).toEqual({
      action: "record",
      locationId: "loc-camera",
      reason: "only-placement",
    });
  });
});

describe("submissions", () => {
  it("reads the per-slice fields from a form, with '' as Unplaced", () => {
    const formData = new FormData();
    formData.set("intent", "checkOut");
    formData.set(sourceLocationFieldName("ba-1"), "loc-studio");
    formData.set(sourceLocationFieldName("ba-2"), "");
    const submission = parseSourceLocationsFromFormData(formData);
    expect([...submission.entries()]).toEqual([
      ["ba-1", "loc-studio"],
      ["ba-2", null],
    ]);
  });

  it("reads the mobile record, treating null and '' as Unplaced", () => {
    const submission = sourceSubmissionFromRecord({
      "ba-1": "loc-camera",
      "asset-2": null,
      "asset-3": "",
    });
    expect([...submission.entries()]).toEqual([
      ["ba-1", "loc-camera"],
      ["asset-2", null],
      ["asset-3", null],
    ]);
    expect(sourceSubmissionFromRecord(undefined).size).toBe(0);
  });

  it('drops "as planned" from a form and from the mobile record, as if nothing was picked', () => {
    const formData = new FormData();
    formData.set(sourceLocationFieldName("ba-1"), ALLOCATION_SOURCE_FORM_VALUE);
    formData.set(sourceLocationFieldName("ba-2"), "loc-studio");
    expect([...parseSourceLocationsFromFormData(formData).entries()]).toEqual([
      ["ba-2", "loc-studio"],
    ]);
    expect([
      ...sourceSubmissionFromRecord({
        "ba-1": ALLOCATION_SOURCE_FORM_VALUE,
      }).entries(),
    ]).toEqual([]);
  });

  it("prefers a slice-keyed answer over an asset-keyed one", () => {
    const submission = sourceSubmissionFromRecord({
      "ba-1": "loc-camera",
      "asset-1": "loc-studio",
    });
    expect(
      submittedSourceForSlice(submission, { id: "ba-1", assetId: "asset-1" })
    ).toEqual({ locationId: "loc-camera" });
    expect(
      submittedSourceForSlice(submission, { id: "ba-9", assetId: "asset-1" })
    ).toEqual({ locationId: "loc-studio" });
    expect(
      submittedSourceForSlice(submission, { id: "ba-9", assetId: "asset-9" })
    ).toBeUndefined();
  });
});

describe("checkinStockEvents", () => {
  it("writes one event per used-up category, tried first at the slice's source", () => {
    expect(
      checkinStockEvents({
        slice: {
          assetKitId: null,
          sourceKitId: null,
          sourceLocationId: "loc-studio",
        },
        disposition: { consumed: 6, lost: 1, damaged: 2 },
        bookingId: "b-1",
        bookingAssetId: "ba-1",
      })
    ).toEqual([
      {
        category: "CONSUME",
        change: -6,
        locationId: "loc-studio",
        bookingId: "b-1",
        bookingAssetId: "ba-1",
      },
      {
        category: "LOSS",
        change: -1,
        locationId: "loc-studio",
        bookingId: "b-1",
        bookingAssetId: "ba-1",
      },
      {
        category: "DAMAGE",
        change: -2,
        locationId: "loc-studio",
        bookingId: "b-1",
        bookingAssetId: "ba-1",
      },
    ]);
  });

  it("tries a kit slice's units first where the reconcile lowered a placement for its kit", () => {
    expect(
      checkinStockEvents({
        slice: {
          assetKitId: "ak-1",
          sourceKitId: null,
          sourceLocationId: null,
        },
        disposition: { lost: 1 },
        bookingId: "b-1",
        bookingAssetId: "ba-1",
        kitPlacement: { locationId: "loc-van", units: 1 },
      })
    ).toEqual([
      {
        category: "LOSS",
        change: -1,
        locationId: "loc-van",
        bookingId: "b-1",
        bookingAssetId: "ba-1",
      },
    ]);
  });

  it("tries only the units the reconcile lowered at the kit's location there", () => {
    // 2 consumed and 3 lost out of the kit, and the reconcile lowered the
    // placement at Van by 4: in category order, 2 consumed and 2 lost at Van,
    // 1 lost unplaced.
    expect(
      checkinStockEvents({
        slice: {
          assetKitId: "ak-1",
          sourceKitId: null,
          sourceLocationId: null,
        },
        disposition: { consumed: 2, lost: 3 },
        bookingId: "b-1",
        bookingAssetId: "ba-1",
        kitPlacement: { locationId: "loc-van", units: 4 },
      }).map(({ category, change, locationId }) => ({
        category,
        change,
        locationId,
      }))
    ).toEqual([
      { category: "CONSUME", change: -2, locationId: "loc-van" },
      { category: "LOSS", change: -2, locationId: "loc-van" },
      { category: "LOSS", change: -1, locationId: null },
    ]);
  });

  it("ignores a kit placement for a slice that is not a kit's", () => {
    expect(
      checkinStockEvents({
        slice: { assetKitId: null, sourceKitId: null, sourceLocationId: null },
        disposition: { lost: 1 },
        bookingId: "b-1",
        bookingAssetId: "ba-1",
        kitPlacement: { locationId: "loc-van", units: 1 },
      })
    ).toEqual([
      {
        category: "LOSS",
        change: -1,
        locationId: null,
        bookingId: "b-1",
        bookingAssetId: "ba-1",
      },
    ]);
  });

  it("names no place for a kit slice, detached kit residue or a slice with no source", () => {
    for (const slice of [
      {
        assetKitId: "ak-1",
        sourceKitId: "kit-1",
        sourceLocationId: "loc-kit-shelf",
      },
      {
        assetKitId: null,
        sourceKitId: "kit-1",
        sourceLocationId: "loc-kit-shelf",
      },
      { assetKitId: null, sourceKitId: null, sourceLocationId: null },
      null,
    ]) {
      expect(
        checkinStockEvents({
          slice,
          disposition: { consumed: 3 },
          bookingId: "b-1",
          bookingAssetId: null,
        })
      ).toEqual([
        expect.objectContaining({ category: "CONSUME", locationId: null }),
      ]);
    }
  });

  it("writes nothing when every unit came back", () => {
    expect(
      checkinStockEvents({
        slice: null,
        disposition: { consumed: 0 },
        bookingId: "b-1",
        bookingAssetId: null,
      })
    ).toEqual([]);
  });
});

describe("checkinPlacementSources", () => {
  const standalone = {
    assetKitId: null,
    sourceKitId: null,
    sourceLocationId: "loc-studio",
  };

  it("takes consumed, lost and damaged off the recorded location", () => {
    expect(
      checkinPlacementSources({
        slice: standalone,
        consumed: 6,
        lost: 1,
        damaged: 2,
      })
    ).toEqual([{ locationId: "loc-studio", quantity: 9 }]);
  });

  it("leaves placements alone when everything came back", () => {
    expect(checkinPlacementSources({ slice: standalone })).toEqual([]);
  });

  it("names no placement for a slice with no source, a kit slice, or an unknown slice", () => {
    expect(
      checkinPlacementSources({
        slice: { assetKitId: null, sourceKitId: null, sourceLocationId: null },
        consumed: 3,
      })
    ).toEqual([]);
    expect(
      checkinPlacementSources({
        slice: {
          assetKitId: "ak-1",
          sourceKitId: "kit-1",
          sourceLocationId: "loc-kit-shelf",
        },
        consumed: 3,
      })
    ).toEqual([]);
    expect(checkinPlacementSources({ slice: null, consumed: 3 })).toEqual([]);
  });

  it("names no placement for detached kit residue, which keeps the kit's location", () => {
    // The member left the kit while the kit was out: `assetKitId` was cleared,
    // `sourceKitId` and the kit's location stay. Those units were the kit's,
    // never the manual placement that happens to sit at the kit's location.
    expect(
      checkinPlacementSources({
        slice: {
          assetKitId: null,
          sourceKitId: "kit-1",
          sourceLocationId: "loc-kit-shelf",
        },
        consumed: 3,
      })
    ).toEqual([]);
  });
});

describe("isManualSourceSlice", () => {
  it("is true only for a slice that never came with a kit and has a source", () => {
    const base = { assetKitId: null, sourceKitId: null, sourceLocationId: "a" };
    expect(isManualSourceSlice(base)).toBe(true);
    expect(isManualSourceSlice({ ...base, sourceLocationId: null })).toBe(
      false
    );
    expect(
      isManualSourceSlice({ ...base, assetKitId: "ak-1", sourceKitId: "k" })
    ).toBe(false);
    // Detached kit residue.
    expect(isManualSourceSlice({ ...base, sourceKitId: "kit-1" })).toBe(false);
  });
});

describe("sliceForDisposition", () => {
  const slices = [
    {
      id: "ba-1",
      assetId: "pool-1",
      assetKitId: null,
      sourceKitId: null,
      sourceLocationId: "a",
    },
    {
      id: "ba-2",
      assetId: "pool-1",
      assetKitId: "ak-1",
      sourceKitId: "kit-1",
      sourceLocationId: "k",
    },
    {
      id: "ba-3",
      assetId: "pool-2",
      assetKitId: null,
      sourceKitId: null,
      sourceLocationId: "b",
    },
  ];

  it("returns the slice a disposition names", () => {
    expect(
      sliceForDisposition(slices, { assetId: "pool-1", bookingAssetId: "ba-2" })
        ?.id
    ).toBe("ba-2");
  });

  it("refuses a named slice that belongs to another asset", () => {
    expect(
      sliceForDisposition(slices, { assetId: "pool-2", bookingAssetId: "ba-1" })
    ).toBeNull();
  });

  it("returns the asset's only slice for an untagged disposition", () => {
    expect(sliceForDisposition(slices, { assetId: "pool-2" })?.id).toBe("ba-3");
  });

  it("guesses nothing when an untagged asset has several slices", () => {
    expect(sliceForDisposition(slices, { assetId: "pool-1" })).toBeNull();
  });
});

describe("checkoutSourceOptions", () => {
  it("leads each source with what the booking can take, and disables one that cannot cover it", () => {
    const options = checkoutSourceOptions({
      unitOfMeasure: "pcs",
      quantity: 10,
      unplaced: 6,
      unplacedAvailable: 6,
      placements: [
        {
          ...cameraRoom,
          name: "Demo Warehouse",
          placed: 8,
          left: 8,
          available: 8,
        },
        {
          ...studio,
          name: "Demo Studio",
          placed: 5,
          onBooking: 3,
          left: 2,
          available: 2,
        },
      ],
    });

    expect(options).toEqual([
      {
        value: cameraRoom.locationId,
        label: "Demo Warehouse · 8 of 8 pcs available, not enough for 10",
        disabled: true,
      },
      {
        value: studio.locationId,
        label: "Demo Studio · 2 of 5 pcs available, not enough for 10",
        detail: "3 on a booking",
        disabled: true,
      },
      {
        value: UNPLACED_SOURCE_FORM_VALUE,
        label: "Unplaced · 6 of 6 pcs available, not enough for 10",
        disabled: true,
      },
    ]);
  });

  it("keeps a source that can cover the quantity choosable", () => {
    const [option] = checkoutSourceOptions({
      unitOfMeasure: "pcs",
      quantity: 4,
      unplaced: 0,
      placements: [
        {
          ...cameraRoom,
          name: "Demo Warehouse",
          placed: 8,
          left: 8,
          available: 8,
        },
      ],
    });

    expect(option).toEqual({
      value: cameraRoom.locationId,
      label: "Demo Warehouse · 8 of 8 pcs available",
    });
  });

  it("never disables the as-planned option", () => {
    const [asPlanned] = checkoutSourceOptions({
      unitOfMeasure: "pcs",
      quantity: 10,
      unplaced: 6,
      unplacedAvailable: 6,
      placements: [{ ...cameraRoom, available: 0 }],
      defaultLocationId: ALLOCATION_SOURCE_FORM_VALUE,
      plannedSummary: "Demo Warehouse 4 · Unplaced 6",
    });

    expect(asPlanned).toEqual({
      value: ALLOCATION_SOURCE_FORM_VALUE,
      label: "As planned: Demo Warehouse 4 · Unplaced 6",
    });
  });

  it("names custody and bookings on a location the same way the location page does", () => {
    expect(
      checkoutSourceOptions({
        unitOfMeasure: "pcs",
        unplaced: 5,
        placements: [
          { ...cameraRoom, inCustody: 10, onBooking: 20, left: 30 },
          studio,
        ],
      }).map((option) => option.label)
    ).toEqual([
      "Camera Room · 60 pcs · 10 in custody · 20 on a booking",
      "Studio · 40 pcs",
      "Unplaced · 5 pcs",
    ]);
  });

  it('lists "As planned" first when the question defaults to the plan', () => {
    const options = checkoutSourceOptions({
      unitOfMeasure: "pcs",
      unplaced: 5,
      placements: [cameraRoom, studio],
      defaultLocationId: ALLOCATION_SOURCE_FORM_VALUE,
    });
    expect(options[0]).toEqual({
      value: ALLOCATION_SOURCE_FORM_VALUE,
      label: "As planned",
    });
    expect(options).toHaveLength(4);
  });

  it('names the plan in the "As planned" option when the question carries one', () => {
    const options = checkoutSourceOptions({
      unitOfMeasure: "pcs",
      unplaced: 5,
      placements: [cameraRoom, studio],
      defaultLocationId: ALLOCATION_SOURCE_FORM_VALUE,
      plannedSummary: "Studio 8 · Unplaced 7",
    });
    expect(options[0]).toEqual({
      value: ALLOCATION_SOURCE_FORM_VALUE,
      label: "As planned: Studio 8 · Unplaced 7",
    });
  });

  it('names what a partial check-out takes in the "As planned" option', () => {
    const [asPlanned] = checkoutSourceOptions({
      unitOfMeasure: "pcs",
      quantity: 2,
      unplaced: 6,
      placements: [cameraRoom],
      defaultLocationId: ALLOCATION_SOURCE_FORM_VALUE,
      plannedSummary: "Unplaced 4",
      plannedPending: [{ label: "Unplaced", pending: 4 }],
    });
    expect(asPlanned.label).toBe("As planned: Unplaced 2");
  });

  it("offers no plan option to a question that defaults to a location", () => {
    const options = checkoutSourceOptions({
      unitOfMeasure: "pcs",
      unplaced: 0,
      placements: [cameraRoom, studio],
      defaultLocationId: cameraRoom.locationId,
      plannedSummary: "Studio 8 · Unplaced 7",
    });
    expect(options.map((option) => option.value)).toEqual([
      cameraRoom.locationId,
      studio.locationId,
    ]);
  });
});

describe("placementSourcesForShares", () => {
  /** The placement drop of one unnamed disposition, split then placed. */
  const placementSourcesOf = (
    args: Parameters<typeof spreadUntaggedCheckin>[0]
  ) =>
    placementSourcesForShares({
      slices: args.slices,
      shares: spreadUntaggedCheckin(args),
    });

  const loose = {
    id: "ba-loose",
    quantity: 4,
    checkedOutQuantity: 4,
    checkedOutAt: new Date("2026-01-05T09:00:00.000Z"),
    assetKitId: null,
    sourceKitId: null,
    sourceLocationId: "loc-studio",
  };
  const kit = {
    id: "ba-kit",
    quantity: 6,
    checkedOutQuantity: 6,
    checkedOutAt: new Date("2026-01-05T09:00:00.000Z"),
    assetKitId: "ak-1",
    sourceKitId: "kit-1",
    sourceLocationId: "loc-kit-shelf",
  };

  it("fills the standalone slice first, as the readers do", () => {
    expect(
      placementSourcesOf({
        slices: [kit, loose],
        priorLogs: [],
        consumed: 6,
      })
    ).toEqual([{ locationId: "loc-studio", quantity: 4 }]);
  });

  it("puts returned units first, so used-up ones land where the readers put them", () => {
    // 3 returned fill the loose slice to 1 left; 2 consumed: 1 there, 1 on the kit.
    expect(
      placementSourcesOf({
        slices: [loose, kit],
        priorLogs: [],
        returned: 3,
        consumed: 2,
      })
    ).toEqual([{ locationId: "loc-studio", quantity: 1 }]);
  });

  it("counts earlier logs, tagged or not, before filling", () => {
    expect(
      placementSourcesOf({
        slices: [loose, kit],
        priorLogs: [{ bookingAssetId: null, quantity: 4 }],
        consumed: 2,
      })
    ).toEqual([]);
  });

  it("takes the whole booked quantity of a dispatched slice with no counter", () => {
    // A stamped marker with a zero counter means every booked unit left.
    expect(
      placementSourcesOf({
        slices: [{ ...loose, checkedOutQuantity: 0 }, kit],
        priorLogs: [],
        lost: 5,
      })
    ).toEqual([{ locationId: "loc-studio", quantity: 4 }]);
  });

  it("lets a slice that went out twice absorb both trips", () => {
    expect(
      placementSourcesOf({
        slices: [{ ...loose, checkedOutQuantity: 8 }, kit],
        priorLogs: [],
        consumed: 6,
      })
    ).toEqual([{ locationId: "loc-studio", quantity: 6 }]);
  });
});

describe("as planned", () => {
  it("is the value and the words the companion uses", () => {
    // why: the web select and the phone sheet send the same sentinel and
    // name the plan the same way; both read the shared package.
    expect(ALLOCATION_SOURCE_FORM_VALUE).toBe(AS_PLANNED_SOURCE);
    expect(asPlannedLabel).toBe(asPlannedSourceLabel);
    expect(asPlannedLabel("Demo Warehouse 8 · Unplaced 7")).toBe(
      "As planned: Demo Warehouse 8 · Unplaced 7"
    );
    expect(asPlannedLabel()).toBe("As planned");
  });
});

describe("spreadUntaggedCheckin", () => {
  const loose = {
    id: "ba-loose",
    quantity: 4,
    checkedOutQuantity: 4,
    checkedOutAt: new Date("2026-01-05T09:00:00.000Z"),
    assetKitId: null,
    sourceKitId: null,
    sourceLocationId: "loc-studio",
  };
  const kit = {
    id: "ba-kit",
    quantity: 6,
    checkedOutQuantity: 6,
    checkedOutAt: new Date("2026-01-05T09:00:00.000Z"),
    assetKitId: "ak-1",
    sourceKitId: "kit-1",
    sourceLocationId: "loc-kit-shelf",
  };
  const share = (
    bookingAssetId: string | null,
    units: Partial<Record<"returned" | "consumed" | "lost" | "damaged", number>>
  ) => ({
    bookingAssetId,
    returned: 0,
    consumed: 0,
    lost: 0,
    damaged: 0,
    ...units,
  });

  it("fills the standalone slice first, then the kit slice", () => {
    expect(
      spreadUntaggedCheckin({
        slices: [kit, loose],
        priorLogs: [],
        returned: 6,
      })
    ).toEqual([
      share("ba-loose", { returned: 4 }),
      share("ba-kit", { returned: 2 }),
    ]);
  });

  it("gives nothing to a slice that never went out", () => {
    // The loose units are still on the shelf: only the kit's can come back.
    expect(
      spreadUntaggedCheckin({
        slices: [{ ...loose, checkedOutQuantity: 0, checkedOutAt: null }, kit],
        priorLogs: [],
        returned: 5,
      })
    ).toEqual([share("ba-kit", { returned: 5 })]);
  });

  it("caps a partly dispatched slice at the units it sent", () => {
    // 1 of the 4 booked loose units left: the other 3 are still on the shelf.
    expect(
      spreadUntaggedCheckin({
        slices: [{ ...loose, checkedOutQuantity: 1 }, kit],
        priorLogs: [],
        returned: 3,
      })
    ).toEqual([
      share("ba-loose", { returned: 1 }),
      share("ba-kit", { returned: 2 }),
    ]);
  });

  it("takes the whole booked quantity of a dispatched slice with no counter", () => {
    expect(
      spreadUntaggedCheckin({
        slices: [{ ...loose, checkedOutQuantity: 0 }, kit],
        priorLogs: [],
        returned: 5,
      })
    ).toEqual([
      share("ba-loose", { returned: 4 }),
      share("ba-kit", { returned: 1 }),
    ]);
  });

  it("lets a slice that went out twice take both trips", () => {
    expect(
      spreadUntaggedCheckin({
        slices: [{ ...loose, checkedOutQuantity: 8 }, kit],
        priorLogs: [{ bookingAssetId: "ba-loose", quantity: 4 }],
        returned: 4,
      })
    ).toEqual([share("ba-loose", { returned: 4 })]);
  });

  it("counts earlier logs before filling, and fills the categories in log order", () => {
    // 3 already back on the loose slice leaves it 1; returned fills first.
    expect(
      spreadUntaggedCheckin({
        slices: [loose, kit],
        priorLogs: [{ bookingAssetId: "ba-loose", quantity: 3 }],
        returned: 2,
        consumed: 1,
      })
    ).toEqual([
      share("ba-loose", { returned: 1 }),
      share("ba-kit", { returned: 1, consumed: 1 }),
    ]);
  });

  it("leaves units beyond every slice's room untagged", () => {
    expect(
      spreadUntaggedCheckin({
        slices: [loose, kit],
        priorLogs: [],
        returned: 12,
      })
    ).toEqual([
      share("ba-loose", { returned: 4 }),
      share("ba-kit", { returned: 6 }),
      share(null, { returned: 2 }),
    ]);
  });
});

describe("plannedDispatchSummary", () => {
  const plan = {
    plannedSummary: "Demo Warehouse 4 · Unplaced 6",
    plannedPending: [
      { label: "Demo Warehouse", pending: 4 },
      { label: "Unplaced", pending: 6 },
    ],
  };

  it("takes units in dispatch order, as far as the quantity reaches", () => {
    expect(plannedDispatchSummary({ ...plan, quantity: 3 })).toBe(
      "Demo Warehouse 3"
    );
    expect(plannedDispatchSummary({ ...plan, quantity: 7 })).toBe(
      "Demo Warehouse 4 · Unplaced 3"
    );
  });

  it("names the whole pending plan for the full quantity", () => {
    expect(plannedDispatchSummary({ ...plan, quantity: 10 })).toBe(
      "Demo Warehouse 4 · Unplaced 6"
    );
  });

  it("falls back to the plan without a pending list or past its pending units", () => {
    expect(
      plannedDispatchSummary({ plannedSummary: "Unplaced 4", quantity: 2 })
    ).toBe("Unplaced 4");
    expect(plannedDispatchSummary({ ...plan, quantity: 12 })).toBe(
      plan.plannedSummary
    );
    expect(plannedDispatchSummary({ plannedSummary: undefined })).toBe(
      undefined
    );
  });
});

describe("unitsLeavingNow", () => {
  it("uses the typed amount when it is a whole number of at least 1", () => {
    expect(unitsLeavingNow("2", 4)).toBe(2);
    expect(unitsLeavingNow(3, 4)).toBe(3);
  });

  it("caps the typed amount at the remaining units, as the submitted payload does", () => {
    expect(unitsLeavingNow("13", 12)).toBe(12);
  });

  it("falls back to the remaining units while the field is empty or half typed", () => {
    expect(unitsLeavingNow("", 4)).toBe(4);
    expect(unitsLeavingNow("0", 4)).toBe(4);
    expect(unitsLeavingNow("1.5", 4)).toBe(4);
  });
});
