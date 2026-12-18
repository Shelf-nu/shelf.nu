/**
 * The lifecycle bar's headline: "Check-out progress" while anything is left to
 * send, "Check-in progress" once everything has gone out.
 *
 * @see {@link file://./booking-lifecycle-progress.tsx}
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BookingLifecycleProgress as Progress } from "~/modules/booking/utils.server";
import { BookingLifecycleProgress } from "./booking-lifecycle-progress";

/** One kit counted as one item, out on the booking. */
const baseProgress: Progress = {
  totalUnits: 1,
  bookedCount: 0,
  partialCount: 1,
  checkedOutCount: 0,
  returnedCount: 0,
  checkoutProgressCount: 1,
  checkoutProgressPercentage: 100,
  checkinProgressCount: 0,
  checkinProgressPercentage: 0,
  hasPartialCheckouts: true,
  hasPartialCheckins: true,
  countMode: "units",
  hasItemsToCheckOut: false,
};

describe("BookingLifecycleProgress headline", () => {
  afterEach(() => cleanup());

  it("reads check-out progress for a Partial kit with a member still to send, with nothing counted as Booked", () => {
    render(
      <BookingLifecycleProgress
        progress={{ ...baseProgress, hasItemsToCheckOut: true }}
      />
    );

    expect(screen.getByText("Check-out progress")).toBeInTheDocument();
  });

  it("reads check-in progress once nothing is left to send", () => {
    render(<BookingLifecycleProgress progress={baseProgress} />);

    expect(screen.getByText("Check-in progress")).toBeInTheDocument();
  });
});
