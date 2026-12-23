/**
 * The Manage assets lock on checked-out items.
 *
 * @see {@link file://./use-keep-out-items-ticked.ts}
 */
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { describe, expect, it } from "vitest";
import { selectedBulkItemsAtom } from "~/atoms/list";
import type { ListItemData } from "~/components/list/list-item";
import type { PickerBookingRow } from "./use-keep-out-items-ticked";
import { useKeepOutItemsTicked } from "./use-keep-out-items-ticked";

const camera = { id: "asset-camera" } as ListItemData;
const tripod = { id: "asset-tripod" } as ListItemData;

/** The camera left this morning and is out; the tripod never left. */
const rows: PickerBookingRow[] = [
  {
    checkedOutAt: "2026-12-21T07:27:00.000Z",
    checkedInAt: null,
    asset: camera,
  },
  { checkedOutAt: null, checkedInAt: null, asset: tripod },
];

/** Renders the hook against a fresh store holding `selected`. */
function renderWithSelection(selected: ListItemData[]) {
  const store = createStore();
  store.set(selectedBulkItemsAtom, selected);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const view = renderHook(() => useKeepOutItemsTicked(rows), { wrapper });
  return { store, view };
}

describe("useKeepOutItemsTicked", () => {
  it("ticks the out item again after the selection is cleared, and only that one", () => {
    const { store } = renderWithSelection([camera, tripod]);

    // The header checkbox or the "N selected" clear empties the selection.
    act(() => {
      store.set(selectedBulkItemsAtom, []);
    });

    expect(store.get(selectedBulkItemsAtom).map((item) => item.id)).toEqual([
      "asset-camera",
    ]);
  });

  it("locks the out item against a row click and leaves the other free", () => {
    const { view } = renderWithSelection([camera, tripod]);

    expect(view.result.current.isLocked("asset-camera")).toBe(true);
    expect(view.result.current.isLocked("asset-tripod")).toBe(false);
  });

  it("never ticks the out item twice", () => {
    const { store } = renderWithSelection([camera]);

    act(() => {
      store.set(selectedBulkItemsAtom, [camera, tripod]);
    });

    expect(
      store.get(selectedBulkItemsAtom).filter((item) => item.id === camera.id)
    ).toHaveLength(1);
  });
});
