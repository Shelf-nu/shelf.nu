/**
 * Tests for the phone's "Return to" choice at check-in: which rows offer it,
 * how the origin option reads, and the partial check-in body the choices
 * travel in. This is the companion side of the mobile partial check-in
 * contract; the webapp pins the route side in
 * `test/routes-tests/api+/mobile.bookings.partial-checkin.test.ts`.
 *
 * @see ./checkin-return-location.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { BookingAsset, BookingAssetSlice } from "./api/types";
import {
  RETURN_ORIGIN_FALLBACK_LABEL,
  buildPartialCheckinBody,
  buildReturnLocations,
  checkinSliceIdFor,
  describeReturnOriginOption,
  hasKitSlices,
  returnOriginFor,
  scannedReturnLocations,
  scannerReturnOriginFor,
  setReturnChoice,
  withReturnMoveShortfalls,
} from "./checkin-return-location";

/** A standalone slice; `returnOrigin` only when the test passes one. */
function slice(overrides: Partial<BookingAssetSlice> = {}): BookingAssetSlice {
  return {
    bookingAssetId: "ba-1",
    quantity: 5,
    assetKitId: null,
    kit: null,
    ...overrides,
  };
}

/** A quantity-tracked booking row holding the given slices. */
function row(slices: BookingAssetSlice[] | undefined): BookingAsset {
  return {
    id: "asset-1",
    title: "ZZ Test Cables",
    status: "CHECKED_OUT",
    mainImage: null,
    kitId: null,
    category: null,
    kit: null,
    type: "QUANTITY_TRACKED",
    slices,
  };
}

const ORIGIN = { locationId: "loc-shelf", label: "ZZ Shelf" };

test("the origin option names the origin location", () => {
  assert.equal(
    describeReturnOriginOption(ORIGIN),
    "ZZ Shelf (where they came from)"
  );
});

test("the origin option says only the fallback words when it has no single name", () => {
  assert.equal(
    describeReturnOriginOption({
      locationId: null,
      label: RETURN_ORIGIN_FALLBACK_LABEL,
    }),
    "Where they came from"
  );
  assert.equal(RETURN_ORIGIN_FALLBACK_LABEL, "Where they came from");
});

test("a row offers the choice through its one standalone slice with an origin", () => {
  assert.deepEqual(returnOriginFor(row([slice({ returnOrigin: ORIGIN })])), {
    sliceId: "ba-1",
    ...ORIGIN,
  });
});

test("a row with no origin, or a server that sends none, offers no choice", () => {
  assert.equal(returnOriginFor(row([slice()])), null);
  assert.equal(returnOriginFor(row(undefined)), null);
});

test("a row with a standalone slice and kit slices offers the standalone one", () => {
  const mixed = row([
    slice({ returnOrigin: ORIGIN }),
    slice({
      bookingAssetId: "ba-kit",
      assetKitId: "ak-1",
      kit: { id: "kit-1", name: "ZZ Test Kit" },
    }),
  ]);
  assert.equal(returnOriginFor(mixed)?.sliceId, "ba-1");
  assert.equal(hasKitSlices(mixed), true);
  assert.equal(hasKitSlices(row([slice({ returnOrigin: ORIGIN })])), false);
});

test("a disposition names its slice only when the row has exactly one", () => {
  assert.equal(checkinSliceIdFor(row([slice()])), "ba-1");
  assert.equal(
    checkinSliceIdFor(
      row([slice(), slice({ bookingAssetId: "ba-2", assetKitId: "ak-1" })])
    ),
    null
  );
  assert.equal(checkinSliceIdFor(row(undefined)), null);
});

test("setting a choice records it; choosing the origin again clears it", () => {
  const picked = setReturnChoice({}, "ba-1", "loc-bench");
  assert.deepEqual(picked, { "ba-1": "loc-bench" });
  assert.deepEqual(setReturnChoice(picked, "ba-1", null), {});
});

test("a choice can carry the picked location's name as well as its id", () => {
  const bench = { id: "loc-bench", name: "ZZ Bench" };
  const picked = setReturnChoice({}, "asset-1", bench);
  assert.deepEqual(picked, { "asset-1": bench });
  assert.deepEqual(setReturnChoice(picked, "asset-1", null), {});
});

test("a scanned one-way row offers no choice: the scanner sends a bare id, which returns nothing", () => {
  const withOrigin = row([slice({ returnOrigin: ORIGIN })]);
  assert.equal(
    scannerReturnOriginFor({ ...withOrigin, consumptionType: "ONE_WAY" }),
    null
  );
  assert.equal(
    scannerReturnOriginFor({ ...withOrigin, consumptionType: "TWO_WAY" })
      ?.sliceId,
    "ba-1"
  );
  assert.equal(scannerReturnOriginFor(withOrigin)?.sliceId, "ba-1");
});

test("a scanned check-in sends only choices for rows sent now that still offer a choice", () => {
  const bench = { id: "loc-bench", name: "ZZ Bench" };
  const choices = {
    "asset-1": bench,
    // Its row no longer offers a choice (refreshed to one-way, say).
    "asset-stale": { id: "loc-x", name: "ZZ X" },
    // Not in this submit.
    "asset-gone": { id: "loc-y", name: "ZZ Y" },
  };
  assert.deepEqual(
    scannedReturnLocations(
      choices,
      ["asset-1", "asset-stale"],
      (assetId) => assetId !== "asset-stale"
    ),
    { "asset-1": "loc-bench" }
  );
  assert.equal(
    scannedReturnLocations(choices, ["asset-stale"], () => false),
    undefined
  );
});

test("return locations carry only real choices, and are absent when there are none", () => {
  assert.deepEqual(
    buildReturnLocations({ "ba-1": "loc-bench", "ba-2": "  ", "": "loc-x" }),
    { "ba-1": "loc-bench" }
  );
  assert.equal(buildReturnLocations({}), undefined);
  assert.equal(buildReturnLocations({ "ba-1": "" }), undefined);
});

test("return locations can be limited to the rows still being sent", () => {
  assert.deepEqual(
    buildReturnLocations(
      { "asset-1": "loc-bench", "asset-gone": "loc-x" },
      new Set(["asset-1"])
    ),
    { "asset-1": "loc-bench" }
  );
});

test("the select check-in body keys choices by slice and tags each disposition", () => {
  const body = buildPartialCheckinBody({
    bookingId: "b-1",
    assetIds: ["ind-1"],
    checkins: [
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        returned: 4,
        consumed: 0,
        lost: 1,
        damaged: 0,
      },
      {
        assetId: "asset-2",
        bookingAssetId: "ba-2",
        returned: 3,
        consumed: 0,
        lost: 0,
        damaged: 0,
      },
    ],
    returnLocations: buildReturnLocations({ "ba-1": "loc-bench" }),
    timeZone: "Europe/Sofia",
    method: "selected",
  });
  assert.deepEqual(body, {
    bookingId: "b-1",
    assetIds: ["ind-1"],
    checkins: [
      {
        assetId: "asset-1",
        bookingAssetId: "ba-1",
        returned: 4,
        consumed: 0,
        lost: 1,
        damaged: 0,
      },
      {
        assetId: "asset-2",
        bookingAssetId: "ba-2",
        returned: 3,
        consumed: 0,
        lost: 0,
        damaged: 0,
      },
    ],
    returnLocations: { "ba-1": "loc-bench" },
    timeZone: "Europe/Sofia",
    method: "selected",
  });
});

test("the scanner check-in body keys choices by asset and sends no dispositions", () => {
  const body = buildPartialCheckinBody({
    bookingId: "b-1",
    assetIds: ["asset-1", "ind-1"],
    returnLocations: buildReturnLocations({ "asset-1": "loc-bench" }),
    timeZone: "UTC",
    method: "scanned",
  });
  assert.deepEqual(body, {
    bookingId: "b-1",
    assetIds: ["asset-1", "ind-1"],
    returnLocations: { "asset-1": "loc-bench" },
    timeZone: "UTC",
    method: "scanned",
  });
});

test("a check-in with no choices sends no returnLocations field at all", () => {
  const body = buildPartialCheckinBody({
    bookingId: "b-1",
    assetIds: ["asset-1"],
    returnLocations: buildReturnLocations({}),
    timeZone: "UTC",
    method: "scanned",
  });
  assert.equal("returnLocations" in body, false);
  assert.equal("checkins" in body, false);
});

test("the check-in message lists each return move that came up short", () => {
  const short = (message: string) => ({
    assetId: "asset-1",
    assetTitle: "ZZ Boards",
    toLocationName: "ZZ Warehouse",
    requested: 4,
    moved: 1,
    message,
  });
  assert.equal(
    withReturnMoveShortfalls("2 items checked in.", [
      short('Only 1 of 4 units of "ZZ Boards" moved to ZZ Warehouse.'),
      short('None of the 3 units of "ZZ Pens" moved to ZZ Annex.'),
    ]),
    '2 items checked in.\n\nOnly 1 of 4 units of "ZZ Boards" moved to ZZ Warehouse.\nNone of the 3 units of "ZZ Pens" moved to ZZ Annex.'
  );
});

test("the check-in message is unchanged when every unit moved or the server is older", () => {
  assert.equal(withReturnMoveShortfalls("Done.", []), "Done.");
  assert.equal(withReturnMoveShortfalls("Done.", undefined), "Done.");
});
