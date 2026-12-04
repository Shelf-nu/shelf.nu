/**
 * Tests for why the asset index's "Book" menu is disabled: in particular that
 * it is under "select all", which neither booking action can expand.
 *
 * @see {@link file://./book-selected-disabled-reason.ts}
 */
import { describe, expect, it } from "vitest";
import { ALL_SELECTED_KEY } from "~/utils/list";
import {
  BOOK_UNDER_SELECT_ALL_REASON,
  resolveBookSelectedDisabledReason,
  type BookSelectedAsset,
} from "./book-selected-disabled-reason";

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
      })
    ).toBe(false);
  });

  it("disables the menu under select all, with the reason", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [{ id: ALL_SELECTED_KEY } as BookSelectedAsset],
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
      })
    ).toEqual({ reason: BOOK_UNDER_SELECT_ALL_REASON });
  });

  it("asks for a selection when nothing is selected", () => {
    expect(resolveBookSelectedDisabledReason({ selectedAssets: [] })).toEqual({
      reason: "You must select at least 1 asset to book.",
    });
  });

  it("refuses an individual asset that belongs to a kit", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [asset(), asset({ id: "asset-2", assetKits: [{}] })],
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
      })
    ).toBe(false);
  });

  it("refuses an archived asset", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [asset({ archivedAt: new Date() })],
      })
    ).toEqual({
      reason: "Some of the assets are archived. Reinstate them to book.",
    });
  });

  it("refuses an asset marked unavailable", () => {
    expect(
      resolveBookSelectedDisabledReason({
        selectedAssets: [asset({ availableToBook: false })],
      })
    ).toEqual({ reason: "Some of the assets are marked as unavailable." });
  });
});
