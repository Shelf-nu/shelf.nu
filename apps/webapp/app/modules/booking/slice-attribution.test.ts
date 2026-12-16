/**
 * Slice attribution: the per-row "who and when" built from the slice markers.
 *
 * @see {@link file://./slice-attribution.ts}
 */
import { describe, expect, it } from "vitest";
import {
  buildSliceAttribution,
  hasCheckedOutSlice,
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
  checkedOutAt: outAt,
  checkedOutById: "user-out",
  checkedInAt: inAt,
  checkedInById: "user-gone",
};
const outSlice = {
  id: "ba-out",
  checkedOutAt: outAt,
  checkedOutById: "user-out",
  checkedInAt: null,
  checkedInById: null,
};
const untouchedSlice = {
  id: "ba-untouched",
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
  it("dates and names each move from the slice markers, leaving out slices that never moved", () => {
    expect(
      buildSliceAttribution(
        [returnedSlice, outSlice, untouchedSlice],
        [operator]
      )
    ).toEqual({
      "ba-returned": {
        checkedOut: { at: outAt, by: operator },
        checkedIn: { at: inAt, by: null },
      },
      "ba-out": {
        checkedOut: { at: outAt, by: operator },
        checkedIn: null,
      },
    });
  });
});

describe("hasCheckedOutSlice", () => {
  it("is true once any slice has a check-out marker", () => {
    expect(
      hasCheckedOutSlice(buildSliceAttribution([outSlice], [operator]))
    ).toBe(true);
  });

  it("is false when no slice has gone out", () => {
    expect(
      hasCheckedOutSlice(buildSliceAttribution([untouchedSlice], []))
    ).toBe(false);
  });
});
