/**
 * The lifecycle bar's headline follows the bar's own buckets: "Check-out
 * progress" while an item is Booked, "Check-in progress" once none is. Whether
 * check-out is still offered (`hasItemsToCheckOut`) does not move it, so the
 * phase and the count always describe the segments beside them.
 *
 * @see {@link file://./booking-lifecycle-progress.tsx}
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BookingLifecycleProgress as Progress } from "~/modules/booking/utils.server";
import { BookingLifecycleProgress } from "./booking-lifecycle-progress";

/** One kit counted as one item, Partial on the bar. */
const partialKit: Progress = {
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
  hasItemsToCheckOut: true,
};

describe("BookingLifecycleProgress headline", () => {
  afterEach(() => cleanup());

  it("reads check-in progress when nothing is Booked, even while a kit member is still to send", () => {
    render(<BookingLifecycleProgress progress={partialKit} />);

    expect(screen.getByText("Check-in progress")).toBeInTheDocument();
    expect(screen.getByText("0 / 1")).toBeInTheDocument();
  });

  it("reads check-out progress while an item is Booked, even when nothing is left to send", () => {
    render(
      <BookingLifecycleProgress
        progress={{
          ...partialKit,
          bookedCount: 1,
          partialCount: 0,
          checkoutProgressCount: 0,
          checkoutProgressPercentage: 0,
          hasItemsToCheckOut: false,
        }}
      />
    );

    expect(screen.getByText("Check-out progress")).toBeInTheDocument();
    expect(screen.getByText("0 / 1")).toBeInTheDocument();
  });
});
