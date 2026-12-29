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
});
