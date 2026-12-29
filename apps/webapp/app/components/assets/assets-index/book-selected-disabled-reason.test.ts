/**
 * Tests for why the asset index's "Book" menu is disabled: in particular that
 * it is under "select all", which neither booking action can expand, and the
 * names the out-of-service refusal gives.
 *
 * @see {@link file://./book-selected-disabled-reason.ts}
 */
import { describe, expect, it } from "vitest";
import { ALL_SELECTED_KEY } from "~/utils/list";
import {
  BOOK_UNDER_SELECT_ALL_REASON,
  outOfServiceTitlesOf,
  resolveBookSelectedDisabledReason,
  type BookSelectedAsset,
} from "./book-selected-disabled-reason";

const BROKEN_SINCE = "2026-11-30T09:00:00.000Z";

/** A bookable individual asset in no kit. */
function asset(overrides: Partial<BookSelectedAsset> = {}): BookSelectedAsset {
  return {
    id: "asset-1",
    type: "INDIVIDUAL",
    archivedAt: null,
    availableToBook: true,
    assetKits: [],
    ...overrides,
  } as BookSelectedAsset;
}

describe("resolveBookSelectedDisabledReason", () => {
  it("enables the menu for bookable assets picked on the page", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [asset(), asset({ id: "asset-2" })],
        canPutBack: false,
      })
    ).toBe(false);
  });

  it("disables the menu under select all, with the reason", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [{ id: ALL_SELECTED_KEY } as BookSelectedAsset],
        canPutBack: false,
      })
    ).toEqual({ reason: BOOK_UNDER_SELECT_ALL_REASON });
  });

  it("names select all even when loaded assets sit next to the marker", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [
          asset(),
          { id: ALL_SELECTED_KEY } as BookSelectedAsset,
        ],
        canPutBack: false,
      })
    ).toEqual({ reason: BOOK_UNDER_SELECT_ALL_REASON });
  });

  it("asks for a selection when nothing is selected", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [],
        canPutBack: false,
      })
    ).toEqual({
      reason: "You must select at least 1 asset to book.",
    });
  });

  it("refuses an individual asset that belongs to a kit", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [asset(), asset({ id: "asset-2", assetKits: [{}] })],
        canPutBack: false,
      })
    ).toEqual({
      reason:
        "Cannot book assets directly because some of the assets are part of a kit.",
    });
  });

  it("lets a quantity-tracked asset in a kit be booked for its free units", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [asset({ type: "QUANTITY_TRACKED", assetKits: [{}] })],
        canPutBack: false,
      })
    ).toBe(false);
  });

  it("refuses an archived asset", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [asset({ archivedAt: new Date() })],
        canPutBack: false,
      })
    ).toEqual({
      reason: "Some of the assets are archived. Reinstate them to book.",
    });
  });

  it("names the out-of-service assets, ahead of the unavailable check", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [
          asset({ title: "Drill", outOfServiceAt: BROKEN_SINCE }),
          asset({ id: "asset-2", title: "Level" }),
          asset({
            id: "asset-3",
            title: "Tripod",
            outOfServiceAt: BROKEN_SINCE,
            availableToBook: false,
          }),
        ],
        canPutBack: true,
      })
    ).toEqual({
      reason:
        '"Drill" and "Tripod" are out of service and cannot be added to a booking. Remove them from the list and try again.',
    });
  });

  it("tells the reader of a single out-of-service asset how it gets back", () => {
    const drill = asset({ title: "Drill", outOfServiceAt: BROKEN_SINCE });

    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [drill],
        canPutBack: true,
      })
    ).toEqual({
      reason:
        '"Drill" is out of service and cannot be added to a booking. Put it back in service first.',
    });
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [drill],
        canPutBack: false,
      })
    ).toEqual({
      reason:
        '"Drill" is out of service and cannot be added to a booking. Ask an admin or manager to put it back in service.',
    });
  });

  it("refuses an asset marked unavailable", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [asset({ availableToBook: false })],
        canPutBack: false,
      })
    ).toEqual({ reason: "Some of the assets are marked as unavailable." });
  });
});

describe("outOfServiceTitlesOf", () => {
  it("names the out-of-service rows in selection order, leaving archived and in-service rows out", () => {
    expect(
      outOfServiceTitlesOf([
        {
          id: "a1",
          title: "Drill",
          archivedAt: null,
          outOfServiceAt: BROKEN_SINCE,
        },
        {
          id: "a2",
          title: "Old saw",
          archivedAt: "2026-11-01T09:00:00.000Z",
          outOfServiceAt: BROKEN_SINCE,
        },
        { id: "a3", title: "Level", archivedAt: null, outOfServiceAt: null },
        {
          id: "a4",
          title: "Tripod",
          archivedAt: null,
          outOfServiceAt: BROKEN_SINCE,
        },
      ])
    ).toEqual(["Drill", "Tripod"]);
  });
});
