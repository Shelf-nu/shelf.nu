/**
 * "From location" picker tests: the "As planned" option names the plan, the
 * hint under it names the plan and is linked to the picker's trigger, and
 * nothing is posted until the operator changes the answer.
 *
 * @see {@link file://./checkout-source-select.tsx}
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALLOCATION_SOURCE_FORM_VALUE } from "~/modules/booking/checkout-source-location";
import { asPlannedHint, CheckoutSourceSelect } from "./checkout-source-select";

afterEach(() => {
  cleanup();
});

/** A pool at Studio and Camera Room with unplaced units, planned as a split. */
const plannedQuestion = {
  title: "Cables",
  quantity: 15,
  unitOfMeasure: null,
  placements: [
    {
      locationId: "loc-camera",
      name: "Camera Room",
      placed: 60,
      inCustody: 0,
      onBooking: 0,
      left: 60,
    },
    {
      locationId: "loc-studio",
      name: "Studio",
      placed: 40,
      inCustody: 0,
      onBooking: 0,
      left: 40,
    },
  ],
  unplaced: 20,
  defaultLocationId: ALLOCATION_SOURCE_FORM_VALUE,
  plannedSummary: "Studio 8 · Unplaced 7",
};

/** The hint the planned question shows under its picker. */
const PLANNED_HINT =
  "Planned: Studio 8 · Unplaced 7. These units go out by that plan; pick a location to take them from it instead.";

/** The picker's trigger, named by the titled label ("Cables · 15 units"). */
function getTrigger() {
  return screen.getByRole("button", { name: /Cables/ });
}

/** The hidden input that posts the answer, or `null` while none is posted. */
function getPostedInput(container: HTMLElement) {
  return container.querySelector<HTMLInputElement>(
    'input[type="hidden"][name="sourceLocation.ba-1"]'
  );
}

describe("CheckoutSourceSelect", () => {
  it('pre-selects "As planned" and names the split plan', () => {
    render(<CheckoutSourceSelect question={plannedQuestion} fieldKey="ba-1" />);

    const trigger = getTrigger();
    expect(trigger).toHaveTextContent("As planned: Studio 8 · Unplaced 7");

    fireEvent.click(trigger);
    expect(
      screen.getByRole("option", {
        name: "As planned: Studio 8 · Unplaced 7",
      })
    ).toHaveAttribute("aria-selected", "true");
  });

  it("describes the picker with the plan it sends the units out by", () => {
    render(<CheckoutSourceSelect question={plannedQuestion} fieldKey="ba-1" />);

    expect(getTrigger()).toHaveAccessibleDescription(PLANNED_HINT);
  });

  it("posts nothing until the operator picks, then posts the pick", () => {
    const { container } = render(
      <CheckoutSourceSelect question={plannedQuestion} fieldKey="ba-1" />
    );

    expect(getPostedInput(container)).toBeNull();

    fireEvent.click(getTrigger());
    fireEvent.click(screen.getByRole("option", { name: /^Camera Room/ }));

    expect(getPostedInput(container)).toHaveValue("loc-camera");
    expect(getTrigger()).toHaveTextContent(/^Camera Room/);
  });

  it("posts nothing when the operator re-picks the pre-selected option", () => {
    const { container } = render(
      <CheckoutSourceSelect question={plannedQuestion} fieldKey="ba-1" />
    );

    fireEvent.click(getTrigger());
    fireEvent.click(
      screen.getByRole("option", { name: "As planned: Studio 8 · Unplaced 7" })
    );

    expect(getPostedInput(container)).toBeNull();
  });

  it("drops the hint while a location is picked and restores it for As planned", () => {
    render(<CheckoutSourceSelect question={plannedQuestion} fieldKey="ba-1" />);

    fireEvent.click(getTrigger());
    fireEvent.click(screen.getByRole("option", { name: /^Camera Room/ }));

    expect(getTrigger()).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText(/^Planned:/)).not.toBeInTheDocument();

    fireEvent.click(getTrigger());
    fireEvent.click(
      screen.getByRole("option", { name: "As planned: Studio 8 · Unplaced 7" })
    );

    expect(getTrigger()).toHaveAccessibleDescription(PLANNED_HINT);
  });

  it("shows no hint for a question that defaults to a location", () => {
    render(
      <CheckoutSourceSelect
        question={{ ...plannedQuestion, defaultLocationId: "loc-camera" }}
        fieldKey="ba-1"
      />
    );

    expect(getTrigger()).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText(/^Planned:/)).not.toBeInTheDocument();
  });
});

describe("asPlannedHint", () => {
  it("says Shelf picks the sources while nothing is planned yet", () => {
    expect(
      asPlannedHint({ defaultLocationId: ALLOCATION_SOURCE_FORM_VALUE })
    ).toBe(
      "Shelf picks the locations with room for these units. Pick a location to take them from it instead."
    );
  });

  it("is empty for a location default", () => {
    expect(
      asPlannedHint({
        defaultLocationId: "loc-camera",
        plannedSummary: "Studio 8 · Unplaced 7",
      })
    ).toBeNull();
  });
});

describe("CheckoutSourceSelect against the units leaving", () => {
  /** Studio can give 3 for this booking, Camera Room 60. */
  const question = {
    ...plannedQuestion,
    placements: [
      { ...plannedQuestion.placements[0], available: 60 },
      { ...plannedQuestion.placements[1], available: 3 },
    ],
    unplacedAvailable: 20,
  };

  it("disables a location that cannot cover the whole slice", () => {
    render(<CheckoutSourceSelect question={question} fieldKey="ba-1" />);
    fireEvent.click(getTrigger());

    expect(
      screen.getByRole("option", {
        name: "Studio · 3 of 40 units available, not enough for 15",
      })
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("measures against the units typed for a partial check-out", () => {
    render(
      <CheckoutSourceSelect question={question} fieldKey="ba-1" quantity={2} />
    );
    fireEvent.click(getTrigger());

    const studio = screen.getByRole("option", {
      name: "Studio · 3 of 40 units available",
    });
    expect(studio).not.toHaveAttribute("aria-disabled");
  });

  it("drops a pick back to the default once it cannot cover the units typed", () => {
    const onPickCleared = vi.fn();
    const { container, rerender } = render(
      <CheckoutSourceSelect
        question={question}
        fieldKey="ba-1"
        quantity={2}
        onPickCleared={onPickCleared}
      />
    );
    fireEvent.click(getTrigger());
    fireEvent.click(screen.getByRole("option", { name: /^Studio/ }));
    expect(getPostedInput(container)).toHaveValue("loc-studio");
    expect(onPickCleared).not.toHaveBeenCalled();

    // Studio gives 3: raising the units to 10 makes the pick a refusal.
    rerender(
      <CheckoutSourceSelect
        question={question}
        fieldKey="ba-1"
        quantity={10}
        onPickCleared={onPickCleared}
      />
    );

    expect(getPostedInput(container)).toBeNull();
    expect(getTrigger()).toHaveTextContent(/As planned/);
    // The drawer's copy of the pick is dropped with it.
    expect(onPickCleared).toHaveBeenCalledTimes(1);
  });

  it('names what "As planned" takes for the units typed', () => {
    render(
      <CheckoutSourceSelect
        question={{
          ...question,
          plannedPending: [
            { label: "Studio", pending: 8 },
            { label: "Unplaced", pending: 7 },
          ],
        }}
        fieldKey="ba-1"
        quantity={10}
      />
    );

    expect(
      screen.getByText(
        "Planned: Studio 8 · Unplaced 7. The 10 going out now: Studio 8 · Unplaced 2. These units go out by that plan; pick a location to take them from it instead."
      )
    ).toBeInTheDocument();
    fireEvent.click(getTrigger());
    expect(
      screen.getByRole("option", { name: "As planned: Studio 8 · Unplaced 2" })
    ).toBeInTheDocument();
  });
});
