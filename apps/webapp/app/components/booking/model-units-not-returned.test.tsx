/**
 * Tests for the "units not returned yet" note and badge.
 *
 * Pinned here: that a late booking is linked only when the server sent it,
 * the tone each shape takes, and that nothing renders when no available unit
 * is late. The wording itself is pinned in `@shelf/labels`.
 *
 * Rendered inside a router stub because the booking names are links.
 *
 * @see {@link file://./model-units-not-returned.tsx}
 */
import type { ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import {
  ModelUnitsNotReturnedBadge,
  ModelUnitsNotReturnedNote,
  type ModelUnitsNotReturned,
} from "./model-units-not-returned";

/** Renders `ui` inside a router, which the booking links need. */
function renderInRouter(ui: ReactElement) {
  const Stub = createRoutesStub([{ path: "/", Component: () => ui }]);
  return render(<Stub initialEntries={["/"]} />);
}

const oneLateUnit: ModelUnitsNotReturned = {
  count: 1,
  bookings: [{ id: "booking-a", name: "Booking A", units: 1 }],
};

describe("ModelUnitsNotReturnedNote", () => {
  it("links the late booking when the server named it", () => {
    renderInRouter(<ModelUnitsNotReturnedNote notReturned={oneLateUnit} />);

    expect(screen.getByRole("link", { name: "Booking A" })).toHaveAttribute(
      "href",
      "/bookings/booking-a"
    );
  });

  it("shows the count alone when no booking was sent", () => {
    renderInRouter(
      <ModelUnitsNotReturnedNote notReturned={{ count: 2, bookings: [] }} />
    );

    expect(
      screen.getByText(
        /2 of the available units are still out on a booking that should have ended\./
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("renders nothing when every available unit is back", () => {
    const { container } = renderInRouter(
      <ModelUnitsNotReturnedNote notReturned={{ count: 0, bookings: [] }} />
    );

    expect(container).toBeEmptyDOMElement();
  });
});

describe("ModelUnitsNotReturnedBadge", () => {
  it("states how many units are not back", () => {
    renderInRouter(<ModelUnitsNotReturnedBadge notReturned={oneLateUnit} />);

    expect(screen.getByText("1 not returned yet")).toBeInTheDocument();
  });

  it("is amber only when the reservation needs the late units", () => {
    const { unmount } = renderInRouter(
      <ModelUnitsNotReturnedBadge notReturned={oneLateUnit} needed />
    );
    expect(screen.getByText("1 not returned yet")).toHaveClass(
      "text-warning-700"
    );
    unmount();

    renderInRouter(<ModelUnitsNotReturnedBadge notReturned={oneLateUnit} />);
    expect(screen.getByText("1 not returned yet")).toHaveClass("text-gray-700");
    expect(screen.getByText("1 not returned yet")).not.toHaveClass(
      "text-warning-700"
    );
  });

  it("opens a popover with the booking links when bookings are named", async () => {
    renderInRouter(<ModelUnitsNotReturnedBadge notReturned={oneLateUnit} />);

    fireEvent.click(screen.getByRole("button", { name: "1 not returned yet" }));

    expect(
      await screen.findByRole("link", { name: "Booking A" })
    ).toHaveAttribute("href", "/bookings/booking-a");
  });

  it("is a plain tab-stop chip when no booking is named", () => {
    renderInRouter(
      <ModelUnitsNotReturnedBadge notReturned={{ count: 2, bookings: [] }} />
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("2 not returned yet")).toHaveAttribute(
      "tabindex",
      "0"
    );
  });

  it("renders nothing without late units", () => {
    const { container } = renderInRouter(
      <ModelUnitsNotReturnedBadge notReturned={undefined} />
    );

    expect(container).toBeEmptyDOMElement();
  });
});
