/**
 * Tests for {@link ModelQuantityRows}.
 *
 * What is pinned here is the additive framing: the word on the input, and the
 * hint's projected total against availability. A user who types three against
 * a model already reserving five is creating eight, and the row has to say so
 * before they submit.
 *
 * Also pinned is the silence when no booking window is known — a number
 * computed without a window would be a confident wrong answer.
 *
 * No mocks: the component is presentational, takes plain props and calls plain
 * callbacks.
 *
 * happy-dom computes no layout and applies no CSS, so nothing here asserts
 * anything visual; these tests cover the text and the wiring only.
 *
 * @see {@link file://./model-quantity-rows.tsx}
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ModelQuantityRow } from "./model-quantity-rows";
import { ModelQuantityRows } from "./model-quantity-rows";

/**
 * A row with the defaults every test shares, so each test states only the
 * fields it is about.
 *
 * @param overrides - The fields under test
 * @returns One {@link ModelQuantityRow}
 */
function row(overrides: Partial<ModelQuantityRow> = {}): ModelQuantityRow {
  return { assetModelId: "m1", name: "Model", ...overrides };
}

describe("ModelQuantityRows", () => {
  it("labels the input Add, never Set or Quantity", () => {
    // The write is additive. The label is the first thing read and the last
    // thing doubted — "Quantity" reads as "make it this many".
    render(
      <ModelQuantityRows
        rows={[row({ name: "MacBook" })]}
        quantities={{ m1: 1 }}
        onChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );

    expect(screen.getByLabelText(/^add$/i)).toBeInTheDocument();
  });

  it("shows the projected total against availability when already reserved", () => {
    render(
      <ModelQuantityRows
        rows={[row({ alreadyReserved: 5, available: 12 })]}
        quantities={{ m1: 3 }}
        onChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );

    expect(screen.getByText(/5 already reserved/i)).toBeInTheDocument();
    expect(screen.getByText(/8 of 12 available/i)).toBeInTheDocument();
  });

  it("omits the reserved clause when the model is not yet on the booking", () => {
    render(
      <ModelQuantityRows
        rows={[row({ available: 12 })]}
        quantities={{ m1: 3 }}
        onChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );

    expect(screen.queryByText(/already reserved/i)).toBeNull();
    expect(screen.getByText(/3 of 12 available/i)).toBeInTheDocument();
  });

  it("shows the quantity alone before a booking window is known", () => {
    // Availability depends on the window. Showing a number computed without
    // one would be a confident wrong answer.
    render(
      <ModelQuantityRows
        rows={[row({})]}
        quantities={{ m1: 3 }}
        onChange={vi.fn()}
        onRemove={vi.fn()}
      />
    );

    expect(screen.queryByText(/available/i)).toBeNull();
    expect(screen.getByLabelText(/^add$/i)).toHaveValue(3);
  });

  it("removes a single model without disturbing the others", () => {
    // A user who over-selected must be able to drop one row rather than
    // close, re-select and start again.
    const onRemove = vi.fn();
    render(
      <ModelQuantityRows
        rows={[row({ assetModelId: "m1" }), row({ assetModelId: "m2" })]}
        quantities={{ m1: 1, m2: 1 }}
        onChange={vi.fn()}
        onRemove={onRemove}
      />
    );

    fireEvent.click(screen.getAllByRole("button", { name: /remove/i })[1]);

    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith("m2");
  });

  it("defaults each model to 1 and reports changes per model", () => {
    const onChange = vi.fn();
    render(
      <ModelQuantityRows
        rows={[row({ assetModelId: "m1" }), row({ assetModelId: "m2" })]}
        quantities={{}}
        onChange={onChange}
        onRemove={vi.fn()}
      />
    );

    const inputs = screen.getAllByLabelText(/^add$/i);
    expect(inputs[0]).toHaveValue(1);
    expect(inputs[1]).toHaveValue(1);

    fireEvent.change(inputs[1], { target: { value: "4" } });

    expect(onChange).toHaveBeenCalledWith("m2", 4);
  });

  it("lets the field be cleared so a new number can be typed", () => {
    // why: the input is controlled on a number. Coercing an emptied field back
    // to the minimum on the same keystroke re-inserts the old digit, so typing
    // over "1" with "5" reserves 15. The field has to be allowed to sit empty
    // while the user types.
    const onChange = vi.fn();
    render(
      <ModelQuantityRows
        rows={[row({ assetModelId: "m1" })]}
        quantities={{ m1: 1 }}
        onChange={onChange}
        onRemove={vi.fn()}
      />
    );

    const input = screen.getByLabelText(/^add$/i);
    fireEvent.change(input, { target: { value: "" } });

    expect(input).toHaveValue(null);

    fireEvent.change(input, { target: { value: "5" } });

    expect(input).toHaveValue(5);
    expect(onChange).toHaveBeenLastCalledWith("m1", 5);
  });

  it("never reports a quantity below one while the field is empty", () => {
    // why: Enter submits the form without firing blur, so an empty-looking
    // field must still have reported a usable number. The draft may be blank;
    // what the parent holds may not be.
    const onChange = vi.fn();
    render(
      <ModelQuantityRows
        rows={[row({ assetModelId: "m1" })]}
        quantities={{ m1: 7 }}
        onChange={onChange}
        onRemove={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText(/^add$/i), {
      target: { value: "" },
    });

    expect(onChange).toHaveBeenLastCalledWith("m1", 1);
  });

  it("reads the whole value, so exponent notation is not truncated", () => {
    // why: a number input accepts "1e2" and shows it. `parseInt` stops at the
    // "e" and reports 1, so the field would read 100 while the booking
    // reserved one unit. The displayed number and the submitted number have to
    // be the same number.
    const onChange = vi.fn();
    render(
      <ModelQuantityRows
        rows={[row({ assetModelId: "m1" })]}
        quantities={{ m1: 1 }}
        onChange={onChange}
        onRemove={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText(/^add$/i), {
      target: { value: "1e2" },
    });

    expect(onChange).toHaveBeenLastCalledWith("m1", 100);
  });

  it("falls back to the minimum for a value that is not a whole number", () => {
    // why: widening the parse must not start accepting fractions. The server
    // rejects a non-integer quantity, so the field should never report one.
    const onChange = vi.fn();
    render(
      <ModelQuantityRows
        rows={[row({ assetModelId: "m1" })]}
        quantities={{ m1: 1 }}
        onChange={onChange}
        onRemove={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText(/^add$/i), {
      target: { value: "1.5" },
    });

    expect(onChange).toHaveBeenLastCalledWith("m1", 1);
  });

  it("restores the reported quantity when the field is left empty", () => {
    // why: blur is the point the draft stops being the user's business. An
    // input left blank must show the number that will actually be submitted.
    const onChange = vi.fn();
    render(
      <ModelQuantityRows
        rows={[row({ assetModelId: "m1" })]}
        quantities={{ m1: 1 }}
        onChange={onChange}
        onRemove={vi.fn()}
      />
    );

    const input = screen.getByLabelText(/^add$/i);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);

    expect(input).toHaveValue(1);
  });

  describe("available units that are not back yet", () => {
    const lateRow = row({
      available: 3,
      notReturned: { count: 1, bookings: [] },
    });

    it("says they are expected back while the units on the shelf cover the total", () => {
      render(
        <ModelQuantityRows
          rows={[lateRow]}
          quantities={{ m1: 2 }}
          onChange={vi.fn()}
          onRemove={vi.fn()}
        />
      );

      expect(
        screen.getByText(
          "1 of the available units is still out on a booking that should have ended. It is expected back before this booking starts."
        )
      ).toBeInTheDocument();
    });

    it("says the reservation needs them once the total passes the units on the shelf", () => {
      render(
        <ModelQuantityRows
          rows={[lateRow]}
          quantities={{ m1: 3 }}
          onChange={vi.fn()}
          onRemove={vi.fn()}
        />
      );

      expect(
        screen.getByText(/This reservation needs it back before it starts\./)
      ).toBeInTheDocument();
    });

    it("counts what the booking already takes of the pool, not only its reservation", () => {
      // Three free, one of them late. The booking holds one unit by name with
      // no reservation, so adding two needs all three.
      render(
        <ModelQuantityRows
          rows={[{ ...lateRow, alreadyReserved: 0, poolFootprint: 1 }]}
          quantities={{ m1: 2 }}
          onChange={vi.fn()}
          onRemove={vi.fn()}
        />
      );

      expect(
        screen.getByText(/This reservation needs it back before it starts\./)
      ).toBeInTheDocument();
    });

    it("describes the input with the note", () => {
      render(
        <ModelQuantityRows
          rows={[lateRow]}
          quantities={{ m1: 2 }}
          onChange={vi.fn()}
          onRemove={vi.fn()}
        />
      );

      expect(screen.getByLabelText(/^add$/i)).toHaveAccessibleDescription(
        /still out on a booking that should have ended/
      );
    });

    it("says nothing when every available unit is back", () => {
      render(
        <ModelQuantityRows
          rows={[row({ available: 3 })]}
          quantities={{ m1: 2 }}
          onChange={vi.fn()}
          onRemove={vi.fn()}
        />
      );

      expect(screen.queryByText(/still out on/)).not.toBeInTheDocument();
    });
  });
});
