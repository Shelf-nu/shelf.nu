/**
 * Tests for `usePickerRemovals`, which decides what a `manage-*` picker
 * submits as removed.
 *
 * @see {@link file://./use-picker-removals.ts}
 */
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { describe, expect, it } from "vitest";
import { selectedBulkItemsAtom, setSelectedBulkItemAtom } from "~/atoms/list";
import { usePickerRemovals } from "./use-picker-removals";
import { useSeedFormSelection } from "./use-seed-form-selection";

type Item = { id: string };

/**
 * Renders the hook over a picker that opened with `attached` ticked, as the
 * picker's own seed leaves it.
 */
function setup(attached: Item[]) {
  const store = createStore();
  // The selection atom clears itself when its first reader mounts. Hold a
  // reader from the start, so the picker's seed is what the hook sees.
  store.sub(selectedBulkItemsAtom, () => {});
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const view = renderHook(
    ({ items }: { items: Item[] }) => {
      // The picker seeds its opening selection itself, once.
      useSeedFormSelection("location-1", items);
      return usePickerRemovals(items);
    },
    { initialProps: { items: attached }, wrapper }
  );
  return {
    removedIds: () => view.result.current.map((item) => item.id),
    selectedIds: () => store.get(selectedBulkItemsAtom).map((item) => item.id),
    /** The loader ran again and returned these attached items. */
    reload: (items: Item[]) => view.rerender({ items }),
    toggle: (id: string) =>
      act(() => {
        store.set(setSelectedBulkItemAtom, { id });
      }),
  };
}

describe("usePickerRemovals", () => {
  it("reports an attached item the user unticked", () => {
    const picker = setup([{ id: "kit-a" }, { id: "kit-b" }]);

    picker.toggle("kit-a");

    expect(picker.removedIds()).toEqual(["kit-a"]);
  });

  it("reports nothing while every attached item is ticked", () => {
    const picker = setup([{ id: "kit-a" }, { id: "kit-b" }]);

    expect(picker.removedIds()).toEqual([]);
  });

  it("ticks an item someone else attached, and does not report it as removed", () => {
    const picker = setup([{ id: "kit-a" }]);

    picker.reload([{ id: "kit-a" }, { id: "kit-added-by-colleague" }]);

    expect(picker.removedIds()).toEqual([]);
    expect(picker.selectedIds()).toEqual(["kit-a", "kit-added-by-colleague"]);
  });

  it("reports an item someone else attached once the user unticks it", () => {
    const picker = setup([{ id: "kit-a" }]);
    picker.reload([{ id: "kit-a" }, { id: "kit-added-by-colleague" }]);

    picker.toggle("kit-added-by-colleague");

    expect(picker.removedIds()).toEqual(["kit-added-by-colleague"]);
  });

  it("keeps an unticked item unticked when the same items load again", () => {
    const picker = setup([{ id: "kit-a" }, { id: "kit-b" }]);
    picker.toggle("kit-a");

    picker.reload([{ id: "kit-a" }, { id: "kit-b" }]);

    expect(picker.selectedIds()).toEqual(["kit-b"]);
    expect(picker.removedIds()).toEqual(["kit-a"]);
  });

  it("does not report an item someone else detached", () => {
    const picker = setup([{ id: "kit-a" }, { id: "kit-b" }]);

    picker.reload([{ id: "kit-a" }]);

    expect(picker.removedIds()).toEqual([]);
  });

  it("keeps an item the picker opened with ticked when someone else detaches it", () => {
    const picker = setup([{ id: "kit-a" }, { id: "kit-b" }]);

    picker.reload([{ id: "kit-a" }]);

    expect(picker.selectedIds()).toEqual(["kit-a", "kit-b"]);
  });

  it("unticks an item it ticked itself when someone else detaches it again", () => {
    // The user never chose this item, so a save must not attach it.
    const picker = setup([{ id: "kit-a" }]);
    picker.reload([{ id: "kit-a" }, { id: "kit-added-by-colleague" }]);

    picker.reload([{ id: "kit-a" }]);

    expect(picker.selectedIds()).toEqual(["kit-a"]);
    expect(picker.removedIds()).toEqual([]);
  });

  it("ticks an item again when it is attached, detached and attached again", () => {
    const picker = setup([{ id: "kit-a" }]);
    picker.reload([{ id: "kit-a" }, { id: "kit-added-by-colleague" }]);
    picker.reload([{ id: "kit-a" }]);

    picker.reload([{ id: "kit-a" }, { id: "kit-added-by-colleague" }]);

    expect(picker.selectedIds()).toEqual(["kit-a", "kit-added-by-colleague"]);
    expect(picker.removedIds()).toEqual([]);
  });

  it("keeps an item the user ticked when someone else attaches and then detaches it", () => {
    // The user chose to attach it, so the save still has to.
    const picker = setup([{ id: "kit-a" }]);
    picker.toggle("kit-chosen-by-user");
    picker.reload([{ id: "kit-a" }, { id: "kit-chosen-by-user" }]);

    picker.reload([{ id: "kit-a" }]);

    expect(picker.selectedIds()).toEqual(["kit-a", "kit-chosen-by-user"]);
    expect(picker.removedIds()).toEqual([]);
  });

  it("ticks once an item the attached list names twice", () => {
    // An asset with a manual and a kit-driven placement at one location.
    const picker = setup([{ id: "asset-a" }]);

    picker.reload([{ id: "asset-a" }, { id: "asset-b" }, { id: "asset-b" }]);

    expect(picker.selectedIds()).toEqual(["asset-a", "asset-b"]);
  });
});
