/**
 * Applying column filters from the advanced index's Filter popover.
 *
 * The popover's form never submits, so Apply checks the date fields itself: a
 * filter whose text names no date must not apply the date typed before it.
 *
 * @see {@link file://./advanced-asset-index-filters-and-sorting.tsx}
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { AdvancedFilteringAndSorting } from "./advanced-asset-index-filters-and-sorting";

const prefs = vi.hoisted(() => ({
  dateFormat: "DD_MM_YYYY",
  timeFormat: "H24",
  weekStartsOn: 1,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
}));

// why: both read the root loader's request info, which is not mounted here
vi.mock("~/hooks/use-format-prefs", () => ({ useFormatPrefs: () => prefs }));
vi.mock("~/hooks/use-date-formatter", () => ({
  useDateFormatter: () => ({ prefs }),
}));

// why: reads the screen size and the layout loader; the list view is a given
vi.mock("~/hooks/use-asset-index-view", () => ({
  useAssetIndexView: () => ({ isModelView: false }),
}));

// why: a second entry point with its own loader data, not under test
vi.mock("./saved-filter-presets", () => ({ SaveFilterButton: () => null }));

/** Renders the popover, opened, over the filters in `search`. */
async function openFilters(search: string) {
  const Stub = createRoutesStub([
    {
      path: "/assets",
      Component: () => (
        <>
          <AdvancedFilteringAndSorting />
          <output>{decodeURIComponent(useLocation().search)}</output>
        </>
      ),
      loader: () => ({
        settings: {
          columns: [
            { name: "createdAt", visible: true, position: 0 },
            { name: "valuation", visible: true, position: 1 },
          ],
        },
        customFields: [],
      }),
    },
  ]);
  render(<Stub initialEntries={[`/assets${search}`]} />);
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("button", { name: "Filtered by 1" })
  );
  return {
    user,
    apply: () =>
      user.click(screen.getByRole("button", { name: "Apply filters" })),
    applied: () => screen.getByRole("status").textContent,
  };
}

describe("applying a date filter", () => {
  it("applies nothing while the text names no date, and says why", async () => {
    const { user, apply, applied } = await openFilters(
      "?createdAt=is:2026-07-20"
    );
    const date = screen.getByRole("textbox", { name: "Date" });

    await user.clear(date);
    await user.type(date, "21/07/2026x");
    await apply();

    expect(applied()).toBe("?createdAt=is:2026-07-20");
    expect(
      screen.getByText("Please enter a valid date, like 24/07/2026")
    ).toBeInTheDocument();
  });

  it("applies the date once the text is corrected", async () => {
    const { user, apply, applied } = await openFilters(
      "?createdAt=is:2026-07-20"
    );
    const date = screen.getByRole("textbox", { name: "Date" });

    await user.clear(date);
    await user.type(date, "21/07/2026x");
    await apply();
    await user.type(date, "{Backspace}");
    await apply();

    expect(applied()).toBe("?createdAt=is:2026-07-21");
  });

  it("still applies a decimal amount, which its number input calls a step mismatch", async () => {
    const { user, apply, applied } = await openFilters("?valuation=is:10");
    const amount = screen.getByRole("spinbutton");

    await user.clear(amount);
    await user.type(amount, "10.5");
    await apply();

    expect(applied()).toBe("?valuation=is:10.5");
  });
});
