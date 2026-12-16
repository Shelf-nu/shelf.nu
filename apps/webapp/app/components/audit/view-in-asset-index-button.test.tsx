/**
 * The audit list's "View in asset index" button: what it links to with and
 * without ticked rows, and when it is unavailable.
 *
 * @see {@link file://./view-in-asset-index-button.tsx}
 */

import { act, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { selectedBulkItemsAtom } from "~/atoms/list";
import { MAX_ASSET_ID_FILTER_IDS } from "~/modules/asset/id-filter";

import { ViewInAssetIndexButton } from "./view-in-asset-index-button";

/** Renders the button over a list of `assetIds` with `selectedIds` ticked. */
function renderButton(assetIds: string[], selectedIds: string[] = []) {
  const store = createStore();
  render(
    <Provider store={store}>
      <MemoryRouter>
        <ViewInAssetIndexButton assetIds={assetIds} />
      </MemoryRouter>
    </Provider>
  );
  // Ticked after mount: the selection atom empties itself when it mounts.
  act(() => {
    store.set(
      selectedBulkItemsAtom,
      selectedIds.map((id) => ({ id }))
    );
  });
}

/** The `id` filter of the link the button renders. */
const linkedIds = (name: string) => {
  const href = screen.getByRole("link", { name }).getAttribute("href") ?? "";
  return new URLSearchParams(href.split("?")[1]).get("id");
};

describe("ViewInAssetIndexButton", () => {
  it("links to every listed asset when no row is ticked", () => {
    renderButton(["a1", "a2", "a3"]);

    expect(linkedIds("View in asset index")).toBe("matchesAny:a1,a2,a3");
  });

  it("links to the ticked rows only, and says how many", () => {
    renderButton(["a1", "a2", "a3"], ["a3", "a1"]);

    expect(linkedIds("View 2 selected in asset index")).toBe(
      "matchesAny:a3,a1"
    );
  });

  it("is disabled, not a link, when the list holds more assets than one link carries", () => {
    renderButton(
      Array.from({ length: MAX_ASSET_ID_FILTER_IDS + 1 }, (_, i) => `a${i}`)
    );

    expect(screen.queryByRole("link")).toBeNull();
    expect(
      screen.getByRole("button", { name: /View in asset index/ })
    ).toHaveAttribute("aria-disabled", "true");
  });
});
