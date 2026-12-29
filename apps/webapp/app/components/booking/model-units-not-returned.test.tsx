/**
 * Tests for the "units not returned yet" note and badge.
 *
 * Pinned here: the sentence (singular and plural, needed or not), that a late
 * booking is linked only when the server sent it, and that nothing renders
 * when no available unit is late.
 *
 * Rendered inside a router stub because the booking names are links.
 *
 * @see {@link file://./model-units-not-returned.tsx}
 */
import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import {
  describeUnitsNotReturned,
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

describe("describeUnitsNotReturned", () => {
  it("speaks of one unit in the singular", () => {
    expect(
      describeUnitsNotReturned({ count: 1, bookingCount: 1, needed: false })
    ).toEqual({
      lead: "1 of the available units is still out on a booking that should have ended",
      tail: "It is expected back before this booking starts.",
    });
  });

  it("speaks of several units and several bookings in the plural", () => {
    expect(
      describeUnitsNotReturned({ count: 2, bookingCount: 2, needed: false })
    ).toEqual({
      lead: "2 of the available units are still out on bookings that should have ended",
      tail: "They are expected back before this booking starts.",
    });
  });

  it("says the reservation needs the units when it cannot be filled without them", () => {
    expect(
      describeUnitsNotReturned({ count: 2, bookingCount: 0, needed: true }).tail
    ).toBe("This reservation needs them back before it starts.");
  });
});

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

  it("renders nothing without late units", () => {
    const { container } = renderInRouter(
      <ModelUnitsNotReturnedBadge notReturned={undefined} />
    );

    expect(container).toBeEmptyDOMElement();
  });
});
