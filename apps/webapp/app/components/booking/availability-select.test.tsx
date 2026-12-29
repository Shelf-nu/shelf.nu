/**
 * The booking pickers' "Hide unavailable" option carries the note that says
 * what stays listed.
 *
 * @see {@link file://./availability-select.tsx}
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AvailabilitySelect } from "./availability-select";

// why: the org/cookie-aware wrapper reads the `_layout` loader, which is not
// mounted
vi.mock("~/hooks/search-params", () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()] as const,
}));

describe("AvailabilitySelect", () => {
  it.each([
    [
      "assets",
      "Out-of-service assets stay listed if they are otherwise free, so you can see why they can't be added.",
    ],
    [
      "kits",
      "Kits with an out-of-service asset stay listed if they are otherwise free, so you can see why they can't be added.",
    ],
  ])(
    "says under Hide unavailable which %s stay listed",
    async (label, note) => {
      const user = userEvent.setup();
      render(<AvailabilitySelect label={label} />);

      await user.click(
        screen.getByRole("combobox", { name: "Select availability" })
      );

      expect(
        screen.getByRole("option", { name: "Hide unavailable" })
      ).toHaveAccessibleDescription(note);
      expect(
        screen.getByRole("option", { name: `All ${label}` })
      ).not.toHaveAttribute("aria-describedby");
    }
  );
});
