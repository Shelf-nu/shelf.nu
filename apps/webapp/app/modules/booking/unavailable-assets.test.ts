/**
 * Tests for {@link buildUnavailableAssets}.
 *
 * @see {@link file://./unavailable-assets.ts}
 */
import { describe, expect, it } from "vitest";

import {
  buildArchivedAssets,
  buildOutOfServiceAssets,
  buildUnavailableAssets,
  isOutOfServiceAndStillToGoOut,
  outOfServiceBookingReason,
} from "./unavailable-assets";

function row(
  overrides: Partial<Parameters<typeof buildUnavailableAssets>[0][number]> = {}
) {
  return {
    id: "asset-1",
    title: "Barndoors",
    availableToBook: true,
    kit: null,
    ...overrides,
  };
}

describe("buildUnavailableAssets", () => {
  it("returns nothing when every asset is bookable", () => {
    expect(
      buildUnavailableAssets([
        row({ id: "asset-1" }),
        row({ id: "asset-2", kit: { name: "Camera Kit" } }),
      ])
    ).toEqual([]);
  });

  it("names a flagged asset and the kit it sits in", () => {
    const result = buildUnavailableAssets([
      row({ id: "asset-1", title: "Light", availableToBook: true }),
      row({
        id: "asset-2",
        title: "Barndoors",
        availableToBook: false,
        kit: { name: "Aputure 120d II Kit 02" },
      }),
    ]);

    expect(result).toEqual([
      {
        id: "asset-2",
        title: "Barndoors",
        kitName: "Aputure 120d II Kit 02",
      },
    ]);
  });

  it("reports no kit for an asset booked in its own right", () => {
    const result = buildUnavailableAssets([
      row({ id: "asset-1", title: "Tripod", availableToBook: false }),
    ]);

    expect(result).toEqual([{ id: "asset-1", title: "Tripod", kitName: null }]);
  });

  /**
   * A quantity-tracked asset can hold a standalone slice and a slice in each
   * of several kits, so it arrives once per slice. Listing it three times
   * would suggest three things to fix when there is one flag to clear.
   */
  it("names an asset once however many slices it holds", () => {
    const result = buildUnavailableAssets([
      row({ id: "asset-1", title: "Gel", availableToBook: false, kit: null }),
      row({
        id: "asset-1",
        title: "Gel",
        availableToBook: false,
        kit: { name: "Kit A" },
      }),
      row({
        id: "asset-1",
        title: "Gel",
        availableToBook: false,
        kit: { name: "Kit B" },
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("asset-1");
  });

  it("keeps the order the rows arrive in", () => {
    const result = buildUnavailableAssets([
      row({ id: "asset-3", title: "Third", availableToBook: false }),
      row({ id: "asset-1", title: "First", availableToBook: false }),
      row({ id: "asset-2", title: "Second", availableToBook: false }),
    ]);

    expect(result.map((asset) => asset.title)).toEqual([
      "Third",
      "First",
      "Second",
    ]);
  });
});

describe("buildArchivedAssets", () => {
  it("names each archived asset once, with the kit its first row sits in", () => {
    expect(
      buildArchivedAssets([
        { id: "a", title: "Camera", archivedAt: new Date(), kit: null },
        { id: "b", title: "Tripod", archivedAt: null, kit: null },
        {
          id: "a",
          title: "Camera",
          archivedAt: new Date(),
          kit: { name: "Shoot Kit" },
        },
        {
          id: "c",
          title: "Light",
          archivedAt: "2026-10-01T00:00:00Z",
          kit: { name: "Shoot Kit" },
        },
      ])
    ).toEqual([
      { id: "a", title: "Camera", kitName: null },
      { id: "c", title: "Light", kitName: "Shoot Kit" },
    ]);
  });

  it("is empty when nothing on the booking is archived", () => {
    expect(
      buildArchivedAssets([{ id: "b", title: "Tripod", kit: null }])
    ).toEqual([]);
  });
});

describe("isOutOfServiceAndStillToGoOut", () => {
  const BROKEN = new Date("2026-11-30T09:00:00Z");

  it.each([
    {
      name: "out of service and not sent out yet",
      slice: { checkedOutAt: null, archivedAt: null, outOfServiceAt: BROKEN },
      expected: true,
    },
    {
      name: "out of service, already sent out on this booking",
      slice: { checkedOutAt: BROKEN, archivedAt: null, outOfServiceAt: BROKEN },
      expected: false,
    },
    {
      name: "out of service and archived (the archived rule owns it)",
      slice: { checkedOutAt: null, archivedAt: BROKEN, outOfServiceAt: BROKEN },
      expected: false,
    },
    {
      name: "in service",
      slice: { checkedOutAt: null, archivedAt: null, outOfServiceAt: null },
      expected: false,
    },
    {
      name: "a row from a payload without the state",
      slice: {},
      expected: false,
    },
  ])("$name: $expected", ({ slice, expected }) => {
    expect(isOutOfServiceAndStillToGoOut(slice)).toBe(expected);
  });
});

describe("buildOutOfServiceAssets", () => {
  const BROKEN = "2026-11-30T09:00:00Z";

  it("names each out-of-service asset still to go out once, a kit member with its kit", () => {
    expect(
      buildOutOfServiceAssets([
        { id: "a", title: "Drill", outOfServiceAt: BROKEN, kit: null },
        { id: "b", title: "Saw", outOfServiceAt: null, kit: null },
        {
          id: "c",
          title: "Lens",
          outOfServiceAt: new Date(BROKEN),
          kit: { name: "Camera Kit" },
        },
        // The same asset on a second slice is named once.
        { id: "a", title: "Drill", outOfServiceAt: BROKEN, kit: null },
      ])
    ).toEqual([
      { id: "a", title: "Drill", kitName: null },
      { id: "c", title: "Lens", kitName: "Camera Kit" },
    ]);
  });

  it("leaves out an asset the booking already sent out, and an archived one", () => {
    expect(
      buildOutOfServiceAssets([
        {
          id: "a",
          title: "Drill",
          outOfServiceAt: BROKEN,
          checkedOutAt: BROKEN,
          kit: null,
        },
        {
          id: "b",
          title: "Saw",
          outOfServiceAt: BROKEN,
          archivedAt: BROKEN,
          kit: null,
        },
      ])
    ).toEqual([]);
  });

  it("adds the kits' current out-of-service members, each named once", () => {
    expect(
      buildOutOfServiceAssets(
        [
          { id: "a", title: "Drill", outOfServiceAt: BROKEN, kit: null },
          {
            id: "c",
            title: "Lens",
            outOfServiceAt: BROKEN,
            kit: { name: "Camera Kit" },
          },
        ],
        [
          // A member with a slice of its own is already named by its row.
          { id: "c", title: "Lens", kitName: "Camera Kit" },
          // A member the kit gained after it was booked has no row.
          { id: "d", title: "Flash", kitName: "Camera Kit" },
        ]
      )
    ).toEqual([
      { id: "a", title: "Drill", kitName: null },
      { id: "c", title: "Lens", kitName: "Camera Kit" },
      { id: "d", title: "Flash", kitName: "Camera Kit" },
    ]);
  });
});

describe("outOfServiceBookingReason", () => {
  it("names a standalone asset in the server's reserve refusal", () => {
    expect(
      outOfServiceBookingReason({
        assets: [{ id: "a1", title: "Drill", kitName: null }],
        action: "reserve",
        canPutBack: true,
      })
    ).toBe(
      '"Drill" is out of service and cannot be reserved. Remove it from the booking or put it back in service.'
    );
  });

  it("names a kit member under its kit, since the kit is booked whole", () => {
    expect(
      outOfServiceBookingReason({
        assets: [{ id: "a1", title: "Drill", kitName: "Site kit" }],
        action: "checkout",
        canPutBack: true,
      })
    ).toBe(
      'Kit "Site kit" cannot be checked out because "Drill" is out of service. Remove the kit from the booking or put it back in service.'
    );
  });

  it("says standalone assets first, then kits, and groups members by kit", () => {
    expect(
      outOfServiceBookingReason({
        assets: [
          { id: "a1", title: "Drill", kitName: "Site kit" },
          { id: "a2", title: "Tripod", kitName: null },
          { id: "a3", title: "Ladder", kitName: "Site kit" },
        ],
        action: "reserve",
        canPutBack: true,
      })
    ).toBe(
      '"Tripod" is out of service and cannot be reserved. Remove it from the booking or put it back in service. ' +
        'Kit "Site kit" cannot be reserved because "Drill" and "Ladder" are out of service. Remove the kit from the booking or put them back in service.'
    );
  });

  it("tells a member who cannot put assets back who can", () => {
    expect(
      outOfServiceBookingReason({
        assets: [{ id: "a1", title: "Drill", kitName: null }],
        action: "checkout",
        canPutBack: false,
      })
    ).toBe(
      '"Drill" is out of service and cannot be checked out. Remove it from the booking or ask an admin or manager to put it back in service.'
    );
  });

  it("still gives a sentence when the flag is set but no row is named", () => {
    expect(
      outOfServiceBookingReason({
        assets: [],
        action: "reserve",
        canPutBack: true,
      })
    ).toBe(
      "Some of these assets are out of service and cannot be reserved. Remove them from the booking or put them back in service."
    );
  });
});
