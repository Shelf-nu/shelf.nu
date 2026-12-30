/**
 * Tests for the check-in return-location wire format: the form fields and the
 * mobile body field that carry a destination location per slice or asset.
 *
 * @see {@link file://./return-location.ts}
 */

import { describe, expect, it } from "vitest";
import {
  describeReturnOrigin,
  mobileReturnLocationsSchema,
  RETURN_ORIGIN_FALLBACK_LABEL,
  parseReturnLocationsFromFormData,
  returnLocationChoicesFromRecord,
  returnLocationFieldName,
  returnLocationFor,
} from "./return-location";

describe("returnLocationFieldName", () => {
  it("names the field after the slice or asset key", () => {
    expect(returnLocationFieldName("ba_1")).toBe("returnLocation[ba_1]");
  });
});

describe("parseReturnLocationsFromFormData", () => {
  it("reads one entry per return location field", () => {
    const formData = new FormData();
    formData.set(returnLocationFieldName("ba_1"), "loc_a");
    formData.set(returnLocationFieldName("ba_2"), "loc_b");
    formData.set("unrelated", "x");

    const choices = parseReturnLocationsFromFormData(formData);

    expect(choices.size).toBe(2);
    expect(choices.get("ba_1")).toBe("loc_a");
    expect(choices.get("ba_2")).toBe("loc_b");
  });

  it("drops blank values and trims the rest", () => {
    const formData = new FormData();
    formData.set(returnLocationFieldName("ba_1"), "");
    formData.set(returnLocationFieldName("ba_2"), "   ");
    formData.set(returnLocationFieldName("ba_3"), "  loc_c ");

    const choices = parseReturnLocationsFromFormData(formData);

    expect([...choices.entries()]).toEqual([["ba_3", "loc_c"]]);
  });

  it("ignores file entries and empty keys", () => {
    const formData = new FormData();
    formData.set(
      returnLocationFieldName("ba_1"),
      new File(["x"], "x.txt", { type: "text/plain" })
    );
    formData.set("returnLocation[]", "loc_a");

    expect(parseReturnLocationsFromFormData(formData).size).toBe(0);
  });
});

describe("returnLocationChoicesFromRecord", () => {
  it("returns an empty map when the field is not sent", () => {
    expect(returnLocationChoicesFromRecord(undefined).size).toBe(0);
  });

  it("trims keys and values and drops blank ones", () => {
    const choices = returnLocationChoicesFromRecord({
      a: " loc-1 ",
      b: "  ",
      " c ": "loc-3",
      "  ": "loc-4",
    });

    expect([...choices.entries()]).toEqual([
      ["a", "loc-1"],
      ["c", "loc-3"],
    ]);
  });
});

describe("returnLocationFor", () => {
  const slice = { id: "ba_1", assetId: "asset_1" };

  it("prefers the slice key over the asset key", () => {
    const choices = new Map([
      ["ba_1", "loc_slice"],
      ["asset_1", "loc_asset"],
    ]);
    expect(returnLocationFor(choices, slice)).toBe("loc_slice");
  });

  it("falls back to the asset key", () => {
    const choices = new Map([["asset_1", "loc_asset"]]);
    expect(returnLocationFor(choices, slice)).toBe("loc_asset");
  });

  it("returns null when nothing was chosen", () => {
    expect(returnLocationFor(new Map(), slice)).toBeNull();
  });
});

describe("mobileReturnLocationsSchema", () => {
  it("accepts a record of location ids and an omitted field", () => {
    expect(mobileReturnLocationsSchema.parse({ ba_1: "loc_a" })).toEqual({
      ba_1: "loc_a",
    });
    expect(mobileReturnLocationsSchema.parse(undefined)).toBeUndefined();
  });

  it("rejects a non-string value", () => {
    expect(mobileReturnLocationsSchema.safeParse({ ba_1: 5 }).success).toBe(
      false
    );
    expect(mobileReturnLocationsSchema.safeParse({ ba_1: null }).success).toBe(
      false
    );
  });
});

describe("describeReturnOrigin", () => {
  /** A displayed source part with units out. */
  const part = (
    kind: "LOCATION" | "UNPLACED" | "UNKNOWN" | "UNASSIGNED",
    label: string,
    locationId: string | null = null,
    out = 2
  ) => ({ kind, label, locationId, out });

  it("names the one location a converted slice's units are out from", () => {
    expect(
      describeReturnOrigin({
        sliceId: "ba_1",
        mode: "AUTO",
        parts: [part("LOCATION", "ZZ Warehouse", "loc_w")],
      })
    ).toEqual({ sliceId: "ba_1", locationId: "loc_w", label: "ZZ Warehouse" });
  });

  it("reads Unplaced when the units are out from the unplaced stock", () => {
    expect(
      describeReturnOrigin({
        sliceId: "ba_1",
        mode: "MANUAL",
        parts: [part("UNPLACED", "Unplaced")],
      })
    ).toEqual({ sliceId: "ba_1", locationId: null, label: "Unplaced" });
  });

  it("ignores sources with nothing out, so a part still pending does not count", () => {
    expect(
      describeReturnOrigin({
        sliceId: "ba_1",
        mode: "AUTO",
        parts: [
          part("LOCATION", "ZZ Shelf", "loc_s", 0),
          part("LOCATION", "ZZ Warehouse", "loc_w", 3),
        ],
      }).label
    ).toBe("ZZ Warehouse");
  });

  it("falls back to the generic words when the units came from several sources", () => {
    expect(
      describeReturnOrigin({
        sliceId: "ba_1",
        mode: "AUTO",
        parts: [
          part("LOCATION", "ZZ Warehouse", "loc_w"),
          part("UNPLACED", "Unplaced"),
        ],
      })
    ).toEqual({
      sliceId: "ba_1",
      locationId: null,
      label: RETURN_ORIGIN_FALLBACK_LABEL,
    });
  });

  it("falls back to the generic words for an unknown source", () => {
    expect(
      describeReturnOrigin({
        sliceId: "ba_1",
        mode: "AUTO",
        parts: [part("UNKNOWN", "Unknown")],
      }).label
    ).toBe(RETURN_ORIGIN_FALLBACK_LABEL);
  });

  it("names a legacy slice's recorded source location", () => {
    expect(
      describeReturnOrigin({
        sliceId: "ba_1",
        mode: "LEGACY",
        legacySource: { locationId: "loc_w", name: "ZZ Warehouse" },
      })
    ).toEqual({ sliceId: "ba_1", locationId: "loc_w", label: "ZZ Warehouse" });
  });

  it("reads Unplaced for a legacy slice with no recorded source", () => {
    expect(
      describeReturnOrigin({
        sliceId: "ba_1",
        mode: "LEGACY",
        legacySource: { locationId: null, name: null },
      })
    ).toEqual({ sliceId: "ba_1", locationId: null, label: "Unplaced" });
  });

  it("falls back to the generic words when a legacy source's name cannot be read", () => {
    expect(
      describeReturnOrigin({
        sliceId: "ba_1",
        mode: "LEGACY",
        legacySource: { locationId: "loc_gone", name: null },
      })
    ).toEqual({
      sliceId: "ba_1",
      locationId: null,
      label: RETURN_ORIGIN_FALLBACK_LABEL,
    });
  });
});
