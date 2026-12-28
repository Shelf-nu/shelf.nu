/**
 * Booking source cell tests: what a single source, a split, a short source
 * and an unassigned source render. Which rows show the cell at all is pinned
 * in `~/modules/booking/sources/pool-source-cell.test.ts`.
 *
 * @see {@link file://./booking-source-cell.tsx}
 */

import type { BookingSourcePart } from "@shelf/quantity-control";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isStandalonePoolSlice,
  selectPoolSourceCell,
} from "~/modules/booking/sources/pool-source-cell";
import { BookingSourceCell, splitSourceLines } from "./booking-source-cell";

// why: LocationBadge needs the `_layout` route loader (roles) and the location
// tree API, neither mounted here; a double that records the location it was
// handed proves the cell chose the badge and what it passed.
vi.mock("../location/location-badge", () => ({
  LocationBadge: ({
    location,
  }: {
    location?: { id: string; name: string; parentId?: string | null } | null;
  }) => (
    <span
      data-testid="location-badge"
      data-location-id={location?.id}
      data-parent-id={location?.parentId ?? ""}
    >
      {location?.name}
    </span>
  ),
}));

afterEach(() => {
  cleanup();
});

/** Builds a display part with neutral defaults. */
function part(overrides: Partial<BookingSourcePart>): BookingSourcePart {
  return {
    key: "LOCATION:loc-a",
    kind: "LOCATION",
    locationId: "loc-a",
    label: "Demo Warehouse",
    planned: 8,
    out: 0,
    short: false,
    ...overrides,
  };
}

const WAREHOUSE = part({});
const UNPLACED = part({
  key: "UNPLACED",
  kind: "UNPLACED",
  locationId: null,
  label: "Unplaced",
  planned: 7,
  out: 2,
});
const UNASSIGNED = part({
  key: "UNASSIGNED",
  kind: "UNASSIGNED",
  locationId: null,
  label: "Needs a location",
  planned: 3,
  short: true,
});

describe("BookingSourceCell", () => {
  it("renders a single location source as its location badge", () => {
    render(<BookingSourceCell cell={{ parts: [WAREHOUSE] }} />);

    const badge = screen.getByTestId("location-badge");
    expect(badge).toHaveTextContent("Demo Warehouse");
    expect(badge).toHaveAttribute("data-location-id", "loc-a");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(/Short at/)).not.toBeInTheDocument();
  });

  it("keeps the row location's hierarchy when the single source is that location", () => {
    render(
      <BookingSourceCell
        cell={{ parts: [WAREHOUSE] }}
        rowLocation={{
          id: "loc-a",
          name: "Demo Warehouse",
          parentId: "loc-root",
          _count: { children: 0 },
        }}
      />
    );

    expect(screen.getByTestId("location-badge")).toHaveAttribute(
      "data-parent-id",
      "loc-root"
    );
  });

  it("shows Needs a location for units left behind by a kit", () => {
    const slice = {
      asset: { type: "QUANTITY_TRACKED" },
      assetKitId: null,
      sourceKitId: "kit-1",
    };
    const cell = selectPoolSourceCell({
      summary: { parts: [UNASSIGNED], mode: "AUTO" },
      isStandalonePoolSlice: isStandalonePoolSlice(slice),
      hasPlacements: true,
    });
    expect(cell).not.toBeNull();
    if (!cell) return;

    render(<BookingSourceCell cell={cell} />);

    expect(screen.getByText("Needs a location")).toBeInTheDocument();
  });

  it("renders a single non-location source by its label", () => {
    render(<BookingSourceCell cell={{ parts: [{ ...UNPLACED, out: 0 }] }} />);

    expect(screen.getByText("Unplaced")).toBeInTheDocument();
  });

  it("puts two sources on a line each, never wrapping", () => {
    render(<BookingSourceCell cell={{ parts: [WAREHOUSE, UNPLACED] }} />);

    // The full summary stays the button's name, whatever the lines show.
    const trigger = screen.getByRole("button", {
      name: "Demo Warehouse 8 · Unplaced 7",
    });
    expect(trigger).toHaveAttribute("type", "button");
    const lines = [...trigger.children].map((line) => line.textContent);
    expect(lines).toEqual(["Demo Warehouse 8", "Unplaced 7"]);
    for (const text of trigger.querySelectorAll("span.truncate")) {
      expect(text.className).toMatch(/whitespace-nowrap/);
    }
  });

  it("folds three or more sources into the first one and +N more", () => {
    const studio = part({
      key: "LOCATION:loc-b",
      locationId: "loc-b",
      label: "Demo Studio",
      planned: 4,
    });
    render(
      <BookingSourceCell cell={{ parts: [studio, WAREHOUSE, UNPLACED] }} />
    );

    const trigger = screen.getByRole("button", {
      name: "Demo Studio 4 · Demo Warehouse 8 · Unplaced 7",
    });
    const lines = [...trigger.children].map((line) => line.textContent);
    expect(lines).toEqual(["Demo Studio 4", "+2 more"]);
  });

  it("lists planned and out units per source in the split tooltip", async () => {
    render(<BookingSourceCell cell={{ parts: [WAREHOUSE, UNPLACED] }} />);

    await userEvent.hover(
      screen.getByRole("button", { name: "Demo Warehouse 8 · Unplaced 7" })
    );
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toMatch(/Demo Warehouse: 8 planned, 0 out/);
    expect(tooltip.textContent).toMatch(/Unplaced: 7 planned, 2 out/);
  });

  it("keeps the split tooltip trigger keyboard-focusable and described while open", async () => {
    render(<BookingSourceCell cell={{ parts: [WAREHOUSE, UNPLACED] }} />);
    const trigger = screen.getByRole("button", {
      name: "Demo Warehouse 8 · Unplaced 7",
    });

    await userEvent.tab();
    expect(trigger).toHaveFocus();

    // Opens on focus alone, before any hover.
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toMatch(/Unplaced: 7 planned, 2 out/);
    expect(trigger.getAttribute("aria-describedby")).toBe(tooltip.id);
  });

  it("flags a short source on its own line and names it for screen readers", () => {
    render(
      <BookingSourceCell
        cell={{ parts: [{ ...WAREHOUSE, short: true }, UNPLACED] }}
      />
    );

    const trigger = screen.getByRole("button", {
      name: "Demo Warehouse 8 · Unplaced 7. Short at Demo Warehouse",
    });
    const lines = [...trigger.children].map((line) => line.textContent);
    expect(lines).toEqual(["Demo Warehouse 8Short", "Unplaced 7"]);
    // No third line: the warning sits on the short source's line.
    expect(
      screen.queryByText("Short at Demo Warehouse")
    ).not.toBeInTheDocument();
  });

  it("flags the +N more line when a folded source is short", () => {
    const studio = part({
      key: "LOCATION:loc-b",
      locationId: "loc-b",
      label: "Demo Studio",
      planned: 4,
    });
    expect(
      splitSourceLines([studio, WAREHOUSE, { ...UNPLACED, short: true }]).map(
        (line) => [line.text, line.short]
      )
    ).toEqual([
      ["Demo Studio 4", false],
      ["+2 more", true],
    ]);
  });

  it("flags a short single source too", () => {
    render(
      <BookingSourceCell cell={{ parts: [{ ...WAREHOUSE, short: true }] }} />
    );

    expect(screen.getByText("Demo Warehouse")).toBeInTheDocument();
    expect(screen.getByText("Short at Demo Warehouse")).toBeInTheDocument();
  });

  it("shows Needs a location for unassigned units without a second flag", () => {
    render(<BookingSourceCell cell={{ parts: [UNASSIGNED] }} />);

    expect(screen.getByText("Needs a location")).toBeInTheDocument();
    expect(screen.queryByText(/Short at/)).not.toBeInTheDocument();
  });
});
