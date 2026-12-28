/**
 * What the Manage assets picker submits, across reloads of its rows.
 *
 * @see {@link file://./use-booking-asset-picker-changes.ts}
 */
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { describe, expect, it } from "vitest";
import { selectedBulkItemsAtom } from "~/atoms/list";
import type { ListItemData } from "~/components/list/list-item";
import type { BookedPickerRow } from "./use-booking-asset-picker-changes";
import { useBookingAssetPickerChanges } from "./use-booking-asset-picker-changes";

const camera = { id: "asset-camera" } as ListItemData;
const tripod = { id: "asset-tripod" } as ListItemData;
const lens = { id: "asset-lens" } as ListItemData;
const gloves = { id: "asset-gloves" } as ListItemData;

const individual = (asset: ListItemData): BookedPickerRow => ({
  asset,
  quantity: 1,
  isQuantityTracked: false,
});
const pool = (asset: ListItemData, quantity: number): BookedPickerRow => ({
  asset,
  quantity,
  isQuantityTracked: true,
});

/**
 * Opens the picker on `rows`, all ticked as the route's seed does, and
 * returns a `reload` that hands the hook the rows of a later loader run.
 */
function openPicker(rows: BookedPickerRow[]) {
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const view = renderHook(
    ({ bookedRows }) => useBookingAssetPickerChanges(bookedRows),
    { wrapper, initialProps: { bookedRows: rows } }
  );
  // Seeded after the first render: the selection atom empties itself when it
  // mounts, and the route seeds it from the booking's rows right after.
  act(() => {
    store.set(
      selectedBulkItemsAtom,
      rows.map((row) => row.asset)
    );
  });
  const ids = (items: { id: string }[]) => items.map((item) => item.id);
  return {
    view,
    reload: (bookedRows: BookedPickerRow[]) => view.rerender({ bookedRows }),
    /** A row click: the route tells the hook, then flips the tick. */
    click: (asset: ListItemData, isQuantityTracked = false) =>
      act(() => {
        const wasSelected = store
          .get(selectedBulkItemsAtom)
          .some((item) => item.id === asset.id);
        view.result.current.onRowToggled({
          assetId: asset.id,
          wasSelected,
          isQuantityTracked,
        });
        store.set(selectedBulkItemsAtom, (prev) =>
          wasSelected
            ? prev.filter((item) => item.id !== asset.id)
            : [...prev, asset]
        );
      }),
    tickedIds: () => ids(store.get(selectedBulkItemsAtom)),
    removedIds: () => ids(view.result.current.removedAssets),
  };
}

describe("useBookingAssetPickerChanges: removals", () => {
  it("ticks an item someone else added and does not submit it as removed", () => {
    const picker = openPicker([individual(camera)]);

    picker.reload([individual(camera), individual(lens)]);

    expect(picker.tickedIds()).toEqual(["asset-camera", "asset-lens"]);
    expect(picker.removedIds()).toEqual([]);
    expect(picker.view.result.current.hasUnsavedChanges).toBe(false);
  });

  it("submits that item as removed once the user unticks it, and keeps it unticked", () => {
    const picker = openPicker([individual(camera)]);
    picker.reload([individual(camera), individual(lens)]);

    picker.click(lens);
    // A later search reloads the same rows.
    picker.reload([individual(camera), individual(lens)]);

    expect(picker.tickedIds()).toEqual(["asset-camera"]);
    expect(picker.removedIds()).toEqual(["asset-lens"]);
  });

  it("submits a row the picker opened with as removed when the user unticks it", () => {
    const picker = openPicker([individual(camera), individual(tripod)]);

    picker.click(tripod);

    expect(picker.removedIds()).toEqual(["asset-tripod"]);
  });
});

describe("useBookingAssetPickerChanges: quantities", () => {
  it("submits no quantity for a row the user did not edit, and shows the booking's", () => {
    const picker = openPicker([pool(gloves, 5)]);

    // Someone else changes the booked quantity; a search reloads the rows.
    picker.reload([pool(gloves, 8)]);

    const { quantities, shownQuantities, hasUnsavedChanges } =
      picker.view.result.current;
    expect(quantities).toEqual({});
    expect(shownQuantities).toEqual({ "asset-gloves": 8 });
    expect(hasUnsavedChanges).toBe(false);
  });

  it("submits a quantity the user set, even back to what the picker opened with", () => {
    const picker = openPicker([pool(gloves, 5)]);
    // A save wrote 3 and the picker stayed open on a refused removal.
    picker.reload([pool(gloves, 3)]);

    act(() => picker.view.result.current.setQuantity("asset-gloves", 5));

    expect(picker.view.result.current.quantities).toEqual({
      "asset-gloves": 5,
    });
    expect(picker.view.result.current.hasUnsavedChanges).toBe(true);
  });

  it("starts a row new to the booking at 1 and submits it", () => {
    const picker = openPicker([individual(camera)]);

    picker.click(gloves, true);

    expect(picker.view.result.current.quantities).toEqual({
      "asset-gloves": 1,
    });
  });

  it("carries the shown quantity of a ticked row someone else took off the booking", () => {
    const picker = openPicker([individual(camera), pool(gloves, 5)]);

    // Before any reload the picker cannot know the row is gone: the action
    // adds it back, and reads this for the quantity.
    expect(picker.view.result.current.bookedQuantities).toEqual({
      "asset-gloves": 5,
    });
    expect(picker.view.result.current.quantities).toEqual({});
  });

  it("keeps the last shown quantity of a ticked row after a reload without it", () => {
    const picker = openPicker([individual(camera), pool(gloves, 5)]);
    // Someone else books 8, then takes the row off; each change is followed
    // by a search that reloads the rows.
    picker.reload([individual(camera), pool(gloves, 8)]);
    picker.reload([individual(camera)]);

    const { quantities, shownQuantities, bookedQuantities, hasUnsavedChanges } =
      picker.view.result.current;
    expect(picker.tickedIds()).toContain("asset-gloves");
    expect(quantities).toEqual({});
    expect(shownQuantities).toEqual({ "asset-gloves": 8 });
    expect(bookedQuantities).toEqual({ "asset-gloves": 8 });
    expect(hasUnsavedChanges).toBe(true);
  });

  it("carries nothing for that row once the user unticks it", () => {
    const picker = openPicker([individual(camera), pool(gloves, 5)]);
    picker.reload([individual(camera)]);

    picker.click(gloves, true);

    expect(picker.view.result.current.bookedQuantities).toEqual({});
  });

  it("drops the quantity of an unticked row and shows the booking's when it is ticked again", () => {
    const picker = openPicker([pool(gloves, 5)]);
    act(() => picker.view.result.current.setQuantity("asset-gloves", 2));

    picker.click(gloves, true);
    picker.click(gloves, true);

    expect(picker.view.result.current.quantities).toEqual({});
    expect(picker.view.result.current.shownQuantities).toEqual({
      "asset-gloves": 5,
    });
  });
});

describe("useBookingAssetPickerChanges: unsaved changes", () => {
  it("reports a swap, which keeps the count", () => {
    const picker = openPicker([individual(camera), individual(tripod)]);

    picker.click(tripod);
    picker.click(lens);

    expect(picker.tickedIds()).toHaveLength(2);
    expect(picker.view.result.current.hasUnsavedChanges).toBe(true);
  });

  it("reports nothing for an untouched picker", () => {
    const picker = openPicker([individual(camera), pool(gloves, 5)]);

    expect(picker.view.result.current.hasUnsavedChanges).toBe(false);
  });
});
