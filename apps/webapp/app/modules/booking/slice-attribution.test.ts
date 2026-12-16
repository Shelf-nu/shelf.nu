/**
 * Slice attribution: the per-row "who and when" built from the slice markers.
 *
 * @see {@link file://./slice-attribution.ts}
 */
import { describe, expect, it } from "vitest";
import {
  buildSliceAttribution,
  hasCheckedInSlice,
  hasCheckedOutSlice,
  resolveSliceRowAttribution,
  sliceAttributionUserIds,
} from "./slice-attribution";

const outAt = new Date("2026-12-01T09:00:00.000Z");
const inAt = new Date("2026-12-03T17:30:00.000Z");

const operator = {
  id: "user-out",
  firstName: "Olivia",
  lastName: "Legal",
  displayName: "Liv Out",
  profilePicture: null,
};

const returnedSlice = {
  id: "ba-returned",
  assetId: "asset-camera",
  checkedOutAt: outAt,
  checkedOutById: "user-out",
  checkedInAt: inAt,
  checkedInById: "user-gone",
};
const outSlice = {
  id: "ba-out",
  assetId: "asset-tripod",
  checkedOutAt: outAt,
  checkedOutById: "user-out",
  checkedInAt: null,
  checkedInById: null,
};
const untouchedSlice = {
  id: "ba-untouched",
  assetId: "asset-light",
  checkedOutAt: null,
  checkedOutById: null,
  checkedInAt: null,
  checkedInById: null,
};

describe("sliceAttributionUserIds", () => {
  it("names each marker user once", () => {
    expect(
      sliceAttributionUserIds([returnedSlice, outSlice, untouchedSlice])
    ).toEqual(["user-out", "user-gone"]);
  });
});

describe("buildSliceAttribution", () => {
  it("records each move by user id and names each user once, leaving out a sole slice that never moved", () => {
    expect(
      buildSliceAttribution(
        [returnedSlice, outSlice, untouchedSlice],
        [operator]
      )
    ).toEqual({
      slices: {
        "ba-returned": {
          checkedOut: { at: outAt, byId: "user-out" },
          checkedIn: { at: inAt, byId: "user-gone" },
        },
        "ba-out": {
          checkedOut: { at: outAt, byId: "user-out" },
          checkedIn: null,
        },
      },
      users: { "user-out": operator },
    });
  });

  it("keeps a never-moved slice whose asset has another slice on the booking", () => {
    const kitSlice = {
      ...untouchedSlice,
      id: "ba-kit",
      assetId: "asset-tripod",
    };

    expect(buildSliceAttribution([outSlice, kitSlice], []).slices).toEqual({
      "ba-out": {
        checkedOut: { at: outAt, byId: "user-out" },
        checkedIn: null,
      },
      "ba-kit": { checkedOut: null, checkedIn: null },
    });
  });
});

describe("resolveSliceRowAttribution", () => {
  const attribution = buildSliceAttribution(
    [returnedSlice, untouchedSlice],
    [operator]
  );

  it("resolves each move's user, null for one that no longer exists", () => {
    expect(resolveSliceRowAttribution(attribution, "ba-returned")).toEqual({
      checkedOut: { at: outAt, by: operator },
      checkedIn: { at: inAt, by: null },
    });
  });

  it("is undefined for a slice without an entry, or a row without a slice", () => {
    expect(resolveSliceRowAttribution(attribution, "ba-untouched")).toBe(
      undefined
    );
    expect(resolveSliceRowAttribution(attribution, undefined)).toBe(undefined);
    expect(resolveSliceRowAttribution(undefined, "ba-returned")).toBe(
      undefined
    );
  });
});

describe("hasCheckedOutSlice and hasCheckedInSlice", () => {
  it("report a slice that went out and one that came back", () => {
    const out = buildSliceAttribution([outSlice], [operator]);
    const returned = buildSliceAttribution([returnedSlice], [operator]);

    expect([hasCheckedOutSlice(out), hasCheckedInSlice(out)]).toEqual([
      true,
      false,
    ]);
    expect([hasCheckedOutSlice(returned), hasCheckedInSlice(returned)]).toEqual(
      [true, true]
    );
  });

  it("are false when no slice has moved", () => {
    const untouched = buildSliceAttribution([untouchedSlice], []);

    expect([
      hasCheckedOutSlice(untouched),
      hasCheckedInSlice(untouched),
    ]).toEqual([false, false]);
  });
});
