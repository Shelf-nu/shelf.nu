/**
 * Focus tests for the "+N" popover of `ItemsWithViewMore`.
 *
 * Pinned here: a pointer that opens and closes the popover leaves keyboard
 * focus where it was, and a popover the keyboard was in hands focus back to
 * the chip when it closes.
 *
 * @see {@link file://./items-with-view-more.tsx}
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, it } from "vitest";

import ItemsWithViewMore from "./items-with-view-more";

const ITEMS = [
  { id: "t-1", name: "Camera" },
  { id: "t-2", name: "Lens" },
  { id: "t-3", name: "Tripod" },
];

function renderList() {
  render(
    <div>
      <input aria-label="Search" />
      <ItemsWithViewMore
        items={ITEMS}
        interactive
        renderItem={(item) => (
          <a key={item.id} href={`/tags/${item.id}`}>
            {item.name}
          </a>
        )}
      />
    </div>
  );
  return {
    search: screen.getByLabelText("Search"),
    chip: screen.getByRole("button", { name: "Show 1 more" }),
  };
}

/** Radix moves focus a tick after the popover unmounts. */
function afterFocusReturn() {
  return act(() => new Promise((resolve) => setTimeout(resolve, 50)));
}

describe("ItemsWithViewMore: the +N popover", () => {
  it("leaves focus where it was when the pointer opens and closes it", async () => {
    const { search, chip } = renderList();
    search.focus();

    fireEvent.mouseEnter(chip);
    await screen.findByRole("link", { name: "Tripod" });
    expect(search).toHaveFocus();

    fireEvent.mouseLeave(chip);
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Tripod" })).toBeNull()
    );
    await afterFocusReturn();

    expect(search).toHaveFocus();
  });

  it("returns focus to the chip when Escape closes a popover the keyboard was in", async () => {
    const { chip } = renderList();
    chip.focus();

    fireEvent.keyDown(chip, { key: "Enter" });
    fireEvent.click(chip, { detail: 0 });
    const link = await screen.findByRole("link", { name: "Tripod" });
    await waitFor(() => expect(link).toHaveFocus());

    fireEvent.keyDown(link, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Tripod" })).toBeNull()
    );
    await afterFocusReturn();

    expect(chip).toHaveFocus();
  });
});
