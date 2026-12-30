/**
 * Keyboard access tests for the shared `AvailabilityBadge`.
 *
 * Pinned here: the chip is a tab stop, an explanation that holds links opens
 * in a popover whose links are in the document for the keyboard to reach,
 * Escape closes it, and opening it never clicks the row around the chip.
 * Focus moves into the popover only for the keyboard: a pointer that opens
 * and closes it leaves focus where it was.
 *
 * @see {@link file://./availability-label.tsx}
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AvailabilityBadge } from "./availability-label";

describe("AvailabilityBadge", () => {
  it("is a tab stop, so a keyboard can reach the explanation", () => {
    render(
      <AvailabilityBadge
        badgeText="In custody"
        tooltipTitle="Asset is in custody"
        tooltipContent="Someone holds it."
      />
    );

    expect(screen.getByText("In custody")).toHaveAttribute("tabindex", "0");
  });

  it("opens the explanation when the chip takes focus", async () => {
    render(
      <AvailabilityBadge
        badgeText="In custody"
        tooltipTitle="Asset is in custody"
        tooltipContent="Someone holds it."
      />
    );

    fireEvent.focus(screen.getByText("In custody"));

    await waitFor(() =>
      expect(screen.getAllByText("Someone holds it.").length).toBeGreaterThan(0)
    );
  });

  it("is not a second tab stop inside a control that already takes focus", () => {
    render(
      <AvailabilityBadge
        badgeText="Needed tomorrow"
        tooltipTitle="Reserved next"
        tooltipContent="Another booking has it."
        focusable={false}
      />
    );

    expect(screen.getByText("Needed tomorrow")).not.toHaveAttribute("tabindex");
  });

  describe("with links in the explanation", () => {
    function renderLinked(onRowClick = vi.fn()) {
      render(
        // The rows that carry these chips select themselves on click.
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
        <div onClick={onRowClick}>
          <AvailabilityBadge
            badgeText="Already booked"
            tooltipTitle="Asset is already part of a booking"
            tooltipContent={<a href="/bookings/b-1">Late shoot</a>}
            hasLinks
          />
        </div>
      );
      return { onRowClick };
    }

    it("renders the chip as a button", () => {
      renderLinked();

      expect(
        screen.getByRole("button", { name: "Already booked" })
      ).toHaveAttribute("type", "button");
    });

    it("opens a popover holding the link when the chip is activated", async () => {
      renderLinked();

      expect(screen.queryByRole("link", { name: "Late shoot" })).toBeNull();
      // Enter and Space reach a button as a click.
      fireEvent.click(screen.getByRole("button", { name: "Already booked" }));

      expect(
        await screen.findByRole("link", { name: "Late shoot" })
      ).toHaveAttribute("href", "/bookings/b-1");
    });

    it("opens on hover, like the tooltip it stands in for", async () => {
      renderLinked();

      fireEvent.mouseEnter(
        screen.getByRole("button", { name: "Already booked" })
      );

      expect(
        await screen.findByRole("link", { name: "Late shoot" })
      ).toBeInTheDocument();
    });

    it("closes on Escape", async () => {
      renderLinked();
      fireEvent.click(screen.getByRole("button", { name: "Already booked" }));
      const link = await screen.findByRole("link", { name: "Late shoot" });

      fireEvent.keyDown(link, { key: "Escape" });

      await waitFor(() =>
        expect(screen.queryByRole("link", { name: "Late shoot" })).toBeNull()
      );
    });

    it("moves focus into the popover when the keyboard opens it, and back on Escape", async () => {
      renderLinked();
      const chip = screen.getByRole("button", { name: "Already booked" });
      chip.focus();

      // A click with no pointer detail is how Enter and Space arrive.
      fireEvent.click(chip, { detail: 0 });
      const link = await screen.findByRole("link", { name: "Late shoot" });

      await waitFor(() =>
        expect(screen.getByRole("dialog")).toContainElement(
          document.activeElement as HTMLElement
        )
      );

      fireEvent.keyDown(link, { key: "Escape" });

      await waitFor(() => expect(chip).toHaveFocus());
    });

    it("moves focus in when the keyboard activates a chip the pointer already opened", async () => {
      renderLinked();
      const chip = screen.getByRole("button", { name: "Already booked" });

      fireEvent.mouseEnter(chip);
      await screen.findByRole("link", { name: "Late shoot" });
      chip.focus();
      fireEvent.click(chip, { detail: 0 });

      await waitFor(() =>
        expect(screen.getByRole("dialog")).toContainElement(
          document.activeElement as HTMLElement
        )
      );
    });

    it("leaves focus where it was when the pointer opens and closes it", async () => {
      render(
        <div>
          <input aria-label="Search" />
          <AvailabilityBadge
            badgeText="Already booked"
            tooltipTitle="Asset is already part of a booking"
            tooltipContent={<a href="/bookings/b-1">Late shoot</a>}
            hasLinks
          />
        </div>
      );
      const search = screen.getByLabelText("Search");
      search.focus();
      const chip = screen.getByRole("button", { name: "Already booked" });

      fireEvent.mouseEnter(chip);
      await screen.findByRole("link", { name: "Late shoot" });
      expect(search).toHaveFocus();

      fireEvent.mouseLeave(chip);
      await waitFor(() =>
        expect(screen.queryByRole("link", { name: "Late shoot" })).toBeNull()
      );
      // Radix moves focus a tick after the popover unmounts.
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

      expect(search).toHaveFocus();
    });

    it("stays open when the pointer leaves while a link inside holds focus", async () => {
      renderLinked();
      const chip = screen.getByRole("button", { name: "Already booked" });
      fireEvent.click(chip, { detail: 0 });
      const link = await screen.findByRole("link", { name: "Late shoot" });
      link.focus();

      fireEvent.mouseLeave(screen.getByRole("dialog"));
      // Longer than the hover close delay.
      await act(() => new Promise((resolve) => setTimeout(resolve, 300)));

      expect(screen.getByRole("link", { name: "Late shoot" })).toHaveFocus();
    });

    it("names the popover after its heading", async () => {
      renderLinked();
      fireEvent.click(screen.getByRole("button", { name: "Already booked" }));

      expect(
        await screen.findByRole("dialog", {
          name: "Asset is already part of a booking",
        })
      ).toBeInTheDocument();
    });

    it("does not click the row when the chip or its link is clicked", async () => {
      const { onRowClick } = renderLinked();

      fireEvent.click(screen.getByRole("button", { name: "Already booked" }));
      fireEvent.click(await screen.findByRole("link", { name: "Late shoot" }));

      expect(onRowClick).not.toHaveBeenCalled();
    });
  });
});
