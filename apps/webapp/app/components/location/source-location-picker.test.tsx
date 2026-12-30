/**
 * Scrolling of the "From location" / "At location" picker's option list.
 *
 * The list is portalled to `document.body`. A modal dialog around the picker
 * (the check-out confirmation, the custody dialogs) cancels `wheel` and
 * `touchmove` events that reach `document` from outside its content, so the
 * list must keep them from getting there, or a long list cannot be scrolled.
 *
 * @see {@link file://./source-location-picker.tsx}
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SourceLocationPicker } from "./source-location-picker";

const OPTIONS = Array.from({ length: 12 }, (_, index) => ({
  value: `loc-${index}`,
  label: `Location ${index} · 5 pcs`,
}));

/** What a modal dialog's scroll lock sees: events that reach `document`. */
// why: a recording listener on `document` stands in for react-remove-scroll,
// which only mounts inside a modal dialog this unit test does not render.
const reachedDocument = vi.fn();

afterEach(() => {
  document.removeEventListener("wheel", reachedDocument);
  document.removeEventListener("touchmove", reachedDocument);
  reachedDocument.mockClear();
});

describe("SourceLocationPicker list scrolling", () => {
  it.each(["wheel", "touchmove"] as const)(
    "keeps %s events on the open list from reaching the document",
    (type) => {
      render(
        <SourceLocationPicker
          id="source"
          options={OPTIONS}
          value="loc-0"
          onChange={() => {}}
          listLabel="From location"
          triggerAriaLabel="From location"
        />
      );
      fireEvent.click(screen.getByRole("button", { name: "From location" }));
      document.addEventListener(type, reachedDocument);

      const option = screen.getByRole("option", { name: "Location 6 · 5 pcs" });
      if (type === "wheel") fireEvent.wheel(option, { deltaY: 120 });
      else fireEvent.touchMove(option);

      expect(reachedDocument).not.toHaveBeenCalled();
    }
  );
});

describe("SourceLocationPicker disabled options", () => {
  const options = [
    { value: "loc-wh", label: "Demo Warehouse · 8 of 8 pcs available" },
    {
      value: "loc-st",
      label: "Demo Studio · 2 of 5 pcs available, not enough for 10",
      detail: "3 on a booking",
      disabled: true,
    },
  ];

  it("lists a disabled option with its reason but never picks it", () => {
    const onChange = vi.fn();
    render(
      <SourceLocationPicker
        id="source"
        options={options}
        value="loc-wh"
        onChange={onChange}
        listLabel="From location"
        triggerAriaLabel="From location"
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "From location" }));

    const studio = screen.getByRole("option", { name: /Demo Studio/ });
    expect(studio).toHaveAttribute("aria-disabled", "true");
    expect(studio).toHaveTextContent("3 on a booking");

    fireEvent.click(studio);
    fireEvent.keyDown(studio, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("still picks an enabled option", () => {
    const onChange = vi.fn();
    render(
      <SourceLocationPicker
        id="source"
        options={options}
        value="loc-st"
        onChange={onChange}
        listLabel="From location"
        triggerAriaLabel="From location"
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "From location" }));
    fireEvent.click(screen.getByRole("option", { name: /Demo Warehouse/ }));

    expect(onChange).toHaveBeenCalledWith("loc-wh");
  });
});

describe("SourceLocationPicker search", () => {
  const options = [
    { value: "", label: "ZZ Shelf (where they came from)" },
    { value: "loc-a", label: "ZZ Annex" },
    { value: "loc-w", label: "ZZ Warehouse" },
  ];

  /** Renders a searchable picker and opens it. */
  function openSearchable(onChange = vi.fn()) {
    render(
      <SourceLocationPicker
        id="return"
        options={options}
        value=""
        onChange={onChange}
        listLabel="Return to"
        triggerAriaLabel="Return to"
        searchLabel="Search locations"
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Return to" }));
    return onChange;
  }

  it("narrows the list to the options whose label matches, ignoring case", () => {
    openSearchable();
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search locations" }),
      {
        target: { value: "WARE" },
      }
    );

    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "ZZ Warehouse",
    ]);
  });

  it("says so when nothing matches", () => {
    openSearchable();
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search locations" }),
      {
        target: { value: "nowhere" },
      }
    );

    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("No locations found")).toBeInTheDocument();
  });

  it("picks the first match on Enter in the search box", () => {
    const onChange = openSearchable();
    const search = screen.getByRole("searchbox", { name: "Search locations" });
    fireEvent.change(search, { target: { value: "annex" } });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onChange).toHaveBeenCalledWith("loc-a");
  });

  it("leaves Enter and the arrows to an input method that is composing", () => {
    const onChange = openSearchable();
    const search = screen.getByRole("searchbox", { name: "Search locations" });
    search.focus();
    fireEvent.change(search, { target: { value: "ware" } });
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    fireEvent.keyDown(search, { key: "ArrowDown", isComposing: true });
    // Safari reports composition keys as keyCode 229 instead.
    fireEvent.keyDown(search, { key: "Enter", keyCode: 229 });

    expect(onChange).not.toHaveBeenCalled();
    expect(search).toHaveFocus();
    expect(screen.getByRole("option", { name: "ZZ Warehouse" })).toBeVisible();
  });

  it("shows no search box when the caller asks for none", () => {
    render(
      <SourceLocationPicker
        id="source"
        options={options}
        value=""
        onChange={() => {}}
        listLabel="From location"
        triggerAriaLabel="From location"
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "From location" }));

    expect(screen.queryByRole("searchbox")).toBeNull();
  });
});
