/**
 * Slice attribution: the per-row "who and when" built from the slice markers.
 *
 * @see {@link file://./slice-attribution.ts}
 */
import { describe, expect, it } from "vitest";
import {
  buildSliceAttribution,
  firstCheckinRecordsOfCurrentSlices,
  keepCheckoutRecordsOfCurrentSlices,
  hasCheckedInSlice,
  hasCheckedOutSlice,
  resolveSliceRowAttribution,
  rowWasCheckedOut,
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

describe("buildSliceAttribution: markers that are not recorded moves", () => {
  /** Filled by the migration from `Booking.updatedAt`, with no user. */
  const backfilledSlice = {
    id: "ba-backfilled",
    assetId: "asset-lamp",
    checkedOutAt: outAt,
    checkedOutById: null,
    checkedInAt: inAt,
    checkedInById: null,
  };

  it("builds no move from a marker that names no user, so the slice falls back to the session records", () => {
    const attribution = buildSliceAttribution([backfilledSlice], []);

    expect(attribution.slices).toEqual({});
    expect(hasCheckedInSlice(attribution)).toBe(false);
    expect(hasCheckedOutSlice(attribution)).toBe(false);
  });

  it("dates the check-out from the slice's session when its marker is a placeholder", () => {
    const sessionAt = new Date("2026-11-28T08:00:00.000Z");
    const attribution = buildSliceAttribution(
      [{ ...backfilledSlice, checkedInById: "user-out" }],
      [operator],
      [
        {
          bookingAssetIds: [],
          assetIds: ["asset-lamp"],
          at: sessionAt,
          byId: "user-out",
        },
      ]
    );

    expect(attribution.slices["ba-backfilled"]).toEqual({
      checkedOut: { at: sessionAt, byId: "user-out" },
      checkedIn: { at: inAt, byId: "user-out" },
    });
  });

  it("marks a slice that went out with only a placeholder marker, for the Returned badge", () => {
    // Two slices of one pool, both sent out with the header button before
    // the markers existed: placeholders, no sessions.
    const standalone = {
      ...backfilledSlice,
      id: "ba-pool",
      assetId: "asset-pool",
    };
    const kitSlice = { ...standalone, id: "ba-pool-kit" };

    const attribution = buildSliceAttribution([standalone, kitSlice], []);

    expect(attribution.slices["ba-pool"]).toEqual({
      checkedOut: null,
      checkedIn: null,
      unrecordedCheckout: true,
    });
    expect(
      resolveSliceRowAttribution(attribution, "ba-pool-kit")
    ).toMatchObject({ unrecordedCheckout: true });
  });

  it("builds no check-in from a check-in marker older than the slice's check-out marker", () => {
    const sentOutAgain = {
      ...returnedSlice,
      checkedInAt: outAt,
      checkedOutAt: inAt,
      checkedInById: "user-out",
    };

    const attribution = buildSliceAttribution([sentOutAgain], [operator]);

    expect(attribution.slices["ba-returned"]).toEqual({
      checkedOut: { at: inAt, byId: "user-out" },
      checkedIn: null,
    });
    expect(hasCheckedInSlice(attribution)).toBe(false);
  });
});

describe("buildSliceAttribution: check-out sessions", () => {
  const laterAt = new Date("2026-12-05T08:00:00.000Z");
  const earlierAt = new Date("2026-11-30T08:00:00.000Z");

  it("dates the check-out from a later session that names the slice", () => {
    const attribution = buildSliceAttribution(
      [outSlice],
      [operator],
      [
        {
          bookingAssetIds: ["ba-out"],
          assetIds: ["asset-tripod"],
          at: laterAt,
          byId: "user-second",
        },
      ]
    );

    expect(attribution.slices["ba-out"].checkedOut).toEqual({
      at: laterAt,
      byId: "user-second",
    });
  });

  it("keeps the marker over an earlier session, and over a session for another slice", () => {
    const attribution = buildSliceAttribution(
      [outSlice],
      [operator],
      [
        {
          bookingAssetIds: ["ba-out"],
          assetIds: ["asset-tripod"],
          at: earlierAt,
          byId: "user-second",
        },
        {
          bookingAssetIds: ["ba-other"],
          assetIds: ["asset-tripod"],
          at: laterAt,
          byId: "user-second",
        },
      ]
    );

    expect(attribution.slices["ba-out"].checkedOut).toEqual({
      at: outAt,
      byId: "user-out",
    });
  });

  it("reads a session without slice ids only for an asset with one slice on the booking", () => {
    const legacySession = {
      bookingAssetIds: [],
      assetIds: ["asset-tripod"],
      at: laterAt,
      byId: "user-second",
    };
    const kitSlice = { ...outSlice, id: "ba-kit" };

    expect(
      buildSliceAttribution([outSlice], [], [legacySession]).slices["ba-out"]
        .checkedOut
    ).toEqual({ at: laterAt, byId: "user-second" });
    expect(
      buildSliceAttribution([outSlice, kitSlice], [], [legacySession]).slices[
        "ba-out"
      ].checkedOut
    ).toEqual({ at: outAt, byId: "user-out" });
  });

  it("reads an entry that names no slice (an empty tag) only for an asset with one slice", () => {
    const untaggedSession = {
      bookingAssetIds: [""],
      assetIds: ["asset-tripod"],
      at: laterAt,
      byId: "user-second",
    };
    const kitSlice = { ...outSlice, id: "ba-kit" };

    expect(
      buildSliceAttribution([outSlice], [], [untaggedSession]).slices["ba-out"]
        .checkedOut
    ).toEqual({ at: laterAt, byId: "user-second" });
    expect(
      buildSliceAttribution([outSlice, kitSlice], [], [untaggedSession]).slices[
        "ba-out"
      ].checkedOut
    ).toEqual({ at: outAt, byId: "user-out" });
  });

  it("matches a tag to its own asset entry in a session of several", () => {
    // The tripod's entry is tagged with another slice; the light's entry has
    // no tag. Only the tag decides for the tripod.
    const session = {
      bookingAssetIds: ["ba-other", ""],
      assetIds: ["asset-tripod", "asset-light"],
      at: laterAt,
      byId: "user-second",
    };

    expect(
      buildSliceAttribution([outSlice], [], [session]).slices["ba-out"]
        .checkedOut
    ).toEqual({ at: outAt, byId: "user-out" });
  });

  it("drops a check-in older than the later session that dates the check-out", () => {
    // Out at outAt, back at inAt, scanned out again at laterAt: the check-in
    // answers the first trip, so the row shows the new trip and no check-in.
    const attribution = buildSliceAttribution(
      [returnedSlice],
      [operator],
      [
        {
          bookingAssetIds: ["ba-returned"],
          assetIds: ["asset-camera"],
          at: laterAt,
          byId: "user-second",
        },
      ]
    );

    expect(attribution.slices["ba-returned"]).toEqual({
      checkedOut: { at: laterAt, byId: "user-second" },
      checkedIn: null,
    });
    expect(hasCheckedInSlice(attribution)).toBe(false);
  });

  it("names each session user once for the user query", () => {
    expect(
      sliceAttributionUserIds(
        [outSlice],
        [
          {
            bookingAssetIds: ["ba-out"],
            assetIds: ["asset-tripod"],
            at: laterAt,
            byId: "user-second",
          },
        ]
      )
    ).toEqual(["user-out", "user-second"]);
  });
});

describe("resolveSliceRowAttribution", () => {
  const attribution = buildSliceAttribution(
    [returnedSlice, untouchedSlice],
    [operator]
  );

  // A deleted user's id stays on the marker, so the move is kept and only its
  // user resolves to null.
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

describe("session records of an asset removed and added back", () => {
  const session = {
    bookingAssetIds: [""],
    assetIds: ["asset-light"],
    at: outAt,
    byId: "user-out",
  };

  it("does not date a re-added slice that never left from an older untagged session", () => {
    const attribution = buildSliceAttribution(
      [untouchedSlice],
      [operator],
      [session]
    );
    expect(attribution.slices["ba-untouched"]).toBeUndefined();
  });

  it("keeps check-out records only for assets with a departed slice", () => {
    expect(
      keepCheckoutRecordsOfCurrentSlices([untouchedSlice, outSlice], {
        "asset-light": 1,
        "asset-tripod": 2,
      })
    ).toEqual({ "asset-tripod": 2 });
  });

  it("skips a check-in older than the asset's recorded departure and keeps the first one after it", () => {
    const leftAgain = { ...outSlice, checkedOutAt: inAt };
    const earlier = { checkinDate: outAt };
    const later = { checkinDate: new Date(inAt.getTime() + 60_000) };

    expect(
      firstCheckinRecordsOfCurrentSlices([leftAgain], {
        "asset-tripod": [earlier],
      })
    ).toEqual({});
    expect(
      firstCheckinRecordsOfCurrentSlices([leftAgain], {
        "asset-tripod": [earlier, later],
      })
    ).toEqual({ "asset-tripod": later });
  });

  it("keeps the first check-in when the departure is a placeholder that names no one", () => {
    const placeholder = {
      ...outSlice,
      checkedOutAt: inAt,
      checkedOutById: null,
    };
    const record = { checkinDate: outAt };

    expect(
      firstCheckinRecordsOfCurrentSlices([placeholder], {
        "asset-tripod": [record],
      })
    ).toEqual({ "asset-tripod": record });
  });

  it("dates an asset with two departed slices from the earlier departure", () => {
    const kitSlice = {
      ...outSlice,
      id: "ba-kit",
      checkedOutAt: new Date("2026-12-01T10:00:00.000Z"),
    };
    const looseSlice = {
      ...outSlice,
      id: "ba-loose",
      checkedOutAt: new Date("2026-12-01T14:00:00.000Z"),
    };
    // Returned between the two departures: it answers the kit slice's trip.
    const between = { checkinDate: new Date("2026-12-01T12:00:00.000Z") };

    // Whatever order the slices are read in: the read has no ordering.
    for (const slices of [
      [kitSlice, looseSlice],
      [looseSlice, kitSlice],
    ]) {
      expect(
        firstCheckinRecordsOfCurrentSlices(slices, {
          "asset-tripod": [between],
        })
      ).toEqual({ "asset-tripod": between });
    }
  });

  it("drops the check-ins of an asset whose current slice never left", () => {
    expect(
      firstCheckinRecordsOfCurrentSlices([untouchedSlice], {
        "asset-light": [{ checkinDate: outAt }],
      })
    ).toEqual({});
  });

  it("dates a re-added slice checked out again from its new trip, not the old session", () => {
    const backOutAt = new Date("2026-12-04T10:00:00.000Z");
    const readded = {
      ...untouchedSlice,
      checkedOutAt: backOutAt,
      checkedOutById: "user-out",
    };
    const sessions = [
      {
        bookingAssetIds: [""],
        assetIds: ["asset-light"],
        at: outAt,
        byId: "user-out",
      },
      {
        bookingAssetIds: [""],
        assetIds: ["asset-light"],
        at: backOutAt,
        byId: "user-out",
      },
    ];

    const row = resolveSliceRowAttribution(
      buildSliceAttribution([readded], [operator], sessions),
      "ba-untouched"
    );

    expect(row?.checkedOut?.at).toEqual(backOutAt);
  });

  it("keeps the marker's new time when only the old session names the re-added slice", () => {
    const backOutAt = new Date("2026-12-04T10:00:00.000Z");
    const readded = {
      ...untouchedSlice,
      checkedOutAt: backOutAt,
      checkedOutById: "user-out",
    };

    const row = resolveSliceRowAttribution(
      buildSliceAttribution(
        [readded],
        [operator],
        [
          {
            bookingAssetIds: [""],
            assetIds: ["asset-light"],
            at: outAt,
            byId: "user-out",
          },
        ]
      ),
      "ba-untouched"
    );

    expect(row?.checkedOut?.at).toEqual(backOutAt);
  });
});

describe("rowWasCheckedOut", () => {
  const moment = { at: outAt, by: null };

  it("answers from the slice markers when they answer for the row", () => {
    expect(
      rowWasCheckedOut({
        sliceRow: { checkedOut: moment, checkedIn: null },
        hasCheckoutSessions: true,
        hasSessionRecord: false,
      })
    ).toBe(true);
    expect(
      rowWasCheckedOut({
        sliceRow: { checkedOut: null, checkedIn: null },
        hasCheckoutSessions: false,
        hasSessionRecord: false,
      })
    ).toBe(false);
  });

  it("reads the session records for a row the markers do not answer for", () => {
    // Sessions exist but none names this asset: it never went out.
    expect(
      rowWasCheckedOut({
        sliceRow: undefined,
        hasCheckoutSessions: true,
        hasSessionRecord: false,
      })
    ).toBe(false);
    expect(
      rowWasCheckedOut({
        sliceRow: undefined,
        hasCheckoutSessions: true,
        hasSessionRecord: true,
      })
    ).toBe(true);
    // No session at all: the booking checked out all at once.
    expect(
      rowWasCheckedOut({
        sliceRow: undefined,
        hasCheckoutSessions: false,
        hasSessionRecord: false,
      })
    ).toBe(true);
  });
});
