/**
 * DateTimePicker — unit + interaction tests
 *
 * Verifies:
 *  - parseWireToParts / partsToWire round-trip losslessly for both modes and
 *    never tz-shift a bare date (local wall-clock construction).
 *  - The hidden <input name> mirrors the emitted wire string so form
 *    submission carries the exact string the servers parse.
 *  - The typeable date input parses the user's format into the wire string.
 *  - Datetime mode renders a separate native time input reflecting the wire.
 *  - A form holding text that names no date is not submitted, however it is
 *    sent, and the field says why.
 *
 * @see {@link file://./date-time-picker.tsx}
 */
import type {
  ComponentProps,
  ComponentType,
  FormEvent,
  ReactNode,
} from "react";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  DateTimePicker,
  parseWireToParts,
  partsToWire,
} from "./date-time-picker";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "./modal";

// why: useDateFormatter reads useRequestInfo(), which needs the root loader's
// RequestInfo context (unavailable in a unit test). We stub the hook with a
// mutable prefs object (default Monday-start / H24 / DD_MM_YYYY) so individual
// tests can flip `dateFormat` to exercise the token mapping deterministically.
const mockPrefs = vi.hoisted(() => ({
  current: {
    dateFormat: "DD_MM_YYYY" as string,
    timeFormat: "H24",
    weekStartsOn: 1,
    timeZone: "Europe/London",
  },
}));

vi.mock("~/hooks/use-date-formatter", () => ({
  useDateFormatter: () => ({
    prefs: mockPrefs.current,
    formatDate: (value: string | Date) =>
      value instanceof Date ? value.toDateString() : value,
    formatTime: (v: string | Date) => String(v),
    formatDateTime: (v: string | Date) => String(v),
  }),
}));

/** The message for the default DD_MM_YYYY pref. */
const UNREADABLE_MESSAGE = "Please enter a valid date, like 24/07/2026";

// Reset to the default DD_MM_YYYY pref and the real clock between tests so an
// override in one test can't leak into the next.
afterEach(() => {
  mockPrefs.current.dateFormat = "DD_MM_YYYY";
  vi.useRealTimers();
});

describe("wire helpers", () => {
  it("round-trips a date-only wire without tz shift", () => {
    const { date, time } = parseWireToParts("2026-06-22");
    expect(date?.getFullYear()).toBe(2026);
    expect(date?.getMonth()).toBe(5); // June (0-indexed)
    expect(date?.getDate()).toBe(22);
    expect(time).toBe("");
    expect(partsToWire(date, "", "date")).toBe("2026-06-22");
  });

  it("round-trips a datetime wire", () => {
    const { date, time } = parseWireToParts("2026-06-22T18:30");
    expect(time).toBe("18:30");
    expect(partsToWire(date, time, "datetime")).toBe("2026-06-22T18:30");
  });

  it("returns empty parts for an empty/invalid wire", () => {
    expect(parseWireToParts("").date).toBeUndefined();
    expect(parseWireToParts(undefined).date).toBeUndefined();
    expect(partsToWire(undefined, "", "date")).toBe("");
  });

  it("defaults datetime time to 00:00 when none provided", () => {
    const { date } = parseWireToParts("2026-06-22");
    expect(partsToWire(date, "", "datetime")).toBe("2026-06-22T00:00");
  });

  it("rejects malformed date wires instead of silently rolling over", () => {
    // Feb 31 would construct March 3 via JS Date rollover — must be rejected.
    expect(parseWireToParts("2026-02-31").date).toBeUndefined();
    // Month 13 would roll into the next year.
    expect(parseWireToParts("2026-13-01").date).toBeUndefined();
    // Trailing garbage after a valid date must not be accepted.
    expect(parseWireToParts("2026-06-22junk").date).toBeUndefined();
  });
});

describe("DateTimePicker", () => {
  it("mirrors the controlled value into the hidden input", () => {
    render(
      <DateTimePicker
        name="dueDate"
        mode="datetime"
        value="2026-06-22T18:30"
        label="Due date"
      />
    );
    const hidden = document.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="dueDate"]'
    );
    expect(hidden?.value).toBe("2026-06-22T18:30");
  });

  it("normalizes a seconds-carrying seed to the canonical wire (datetime)", () => {
    // A seeded/controlled value can carry seconds (e.g. dateForDateTimeInputValue
    // → "YYYY-MM-DDTHH:mm:ss"). The server parses with DATE_TIME_FORMAT
    // ("yyyy-MM-dd'T'HH:mm") and REJECTS seconds → the submitted wire must strip
    // them, or booking/audit/reminder creation fails with "Invalid Date".
    render(
      <DateTimePicker
        name="dueDate"
        mode="datetime"
        value="2026-06-22T18:30:00"
      />
    );
    const hidden = document.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="dueDate"]'
    );
    expect(hidden?.value).toBe("2026-06-22T18:30");
  });

  it("normalizes a date-mode seed that carries a time to just the date", () => {
    render(<DateTimePicker name="d" mode="date" value="2026-06-22T18:30:00" />);
    const hidden = document.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="d"]'
    );
    expect(hidden?.value).toBe("2026-06-22");
  });

  it("renders the field label", () => {
    render(
      <DateTimePicker name="date" value="2026-06-22" label="Override Date" />
    );
    expect(screen.getByText("Override Date")).toBeTruthy();
  });

  it("shows an example date (not the format token) as the empty placeholder", () => {
    // why: an empty typeable input must teach the format by EXAMPLE
    // ("e.g. 24/07/2026"), not leak the raw token ("dd/mm/yyyy" / "mmm d, yyyy")
    // which reads as gibberish to normal users. Mock prefs are DD_MM_YYYY.
    render(<DateTimePicker name="date" mode="date" label="Date" />);
    const text = document.querySelector<HTMLInputElement>('input[type="text"]');
    expect(text?.placeholder).toBe("e.g. 24/07/2026");
  });

  it("renders the month-name example placeholder for a month-name pref", () => {
    mockPrefs.current.dateFormat = "MMM_DD_YYYY";
    render(<DateTimePicker name="date" mode="date" label="Date" />);
    const text = document.querySelector<HTMLInputElement>('input[type="text"]');
    expect(text?.placeholder).toBe("e.g. Jul 24, 2026");
  });

  it("shows the selected date in the typeable input using the workspace format", () => {
    // Mock prefs are DD_MM_YYYY → dd/MM/yyyy tokens.
    render(<DateTimePicker name="date" value="2026-06-22" label="Date" />);
    const text = document.querySelector<HTMLInputElement>('input[type="text"]');
    expect(text?.value).toBe("22/06/2026");
  });

  it("parses a typed date (workspace format) into the wire string", () => {
    // why: uncontrolled so the hidden input reflects the internally-committed
    // wire directly. Mock prefs are DD_MM_YYYY, so type day/month/year.
    render(<DateTimePicker name="typed" mode="date" />);
    const text = document.querySelector<HTMLInputElement>('input[type="text"]');
    fireEvent.change(text!, { target: { value: "22/06/2026" } });
    const hidden = document.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="typed"]'
    );
    expect(hidden?.value).toBe("2026-06-22");
  });

  it("leaves the wire unchanged while a partial/invalid date is being typed", () => {
    render(<DateTimePicker name="typed" mode="date" />);
    const text = document.querySelector<HTMLInputElement>('input[type="text"]');
    fireEvent.change(text!, { target: { value: "22/06" } });
    const hidden = document.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="typed"]'
    );
    // Raw text is mirrored, but no valid date → wire stays empty.
    expect(text?.value).toBe("22/06");
    expect(hidden?.value).toBe("");
  });

  it("surfaces an error and clears the wire when an invalid date is typed then blurred", () => {
    // why: leaving the field with unreadable text empties the value, so a
    // controlled parent stops using the old date. The submit is refused by the
    // field's own validity, not by the empty value. Fixed wire strings +
    // DD_MM_YYYY prefs keep this tz-independent.
    render(
      <DateTimePicker name="typed" mode="date" defaultValue="2026-06-22" />
    );
    const text = document.querySelector<HTMLInputElement>('input[type="text"]');
    const hidden = () =>
      document.querySelector<HTMLInputElement>(
        'input[type="hidden"][name="typed"]'
      );

    // The seeded valid wire is present before the invalid edit.
    expect(hidden()?.value).toBe("2026-06-22");

    fireEvent.change(text!, { target: { value: "invalid" } });
    fireEvent.blur(text!);

    // The invalid text stays visible for the user to correct (not reverted).
    expect(text?.value).toBe("invalid");
    // An internal error is surfaced, rendered like the external `error` prop.
    expect(screen.getByText(UNREADABLE_MESSAGE)).toBeTruthy();
    // The old date is gone from the wire.
    expect(hidden()?.value).toBe("");
  });

  it("preserves the inline error and invalid text on invalid blur in CONTROLLED mode", () => {
    // why: the booking Start/End date fields are CONTROLLED (value={state} +
    // onChange={setState}). On invalid blur the picker commits "" so the parent
    // stops using the old date, and the parent reflects that back as value="".
    // Without the lastEmittedRef echo-guard, the controlled sync effect would
    // treat that echo as an external change and wipe BOTH the invalid text and
    // the "Please enter a valid date" message, and the form could submit an
    // empty date. This asserts they survive the parent round-trip.
    function ControlledWrapper() {
      // Mirrors dates.tsx: parent owns the wire and reflects onChange back.
      const [v, setV] = useState("2026-06-22");
      return (
        <DateTimePicker name="typed" mode="date" value={v} onChange={setV} />
      );
    }
    render(<ControlledWrapper />);
    const text = document.querySelector<HTMLInputElement>('input[type="text"]');
    const hidden = () =>
      document.querySelector<HTMLInputElement>(
        'input[type="hidden"][name="typed"]'
      );

    // The seeded valid wire is present before the invalid edit.
    expect(hidden()?.value).toBe("2026-06-22");

    fireEvent.change(text!, { target: { value: "invalid" } });
    fireEvent.blur(text!);

    // Invalid text survives the value="" echo.
    expect(text?.value).toBe("invalid");
    // Inline error survives the controlled round-trip.
    expect(screen.getByText(UNREADABLE_MESSAGE)).toBeTruthy();
    // The old date is gone from the wire.
    expect(hidden()?.value).toBe("");
  });

  it("renders a separate native time input reflecting the wire in datetime mode", () => {
    render(
      <DateTimePicker
        name="dueDate"
        mode="datetime"
        value="2026-06-22T18:30"
        label="Due date"
      />
    );
    const timeInput =
      document.querySelector<HTMLInputElement>('input[type="time"]');
    expect(timeInput?.value).toBe("18:30");
  });

  describe("submitting a form that holds typed text", () => {
    /** The date each accepted submit posted. */
    const submitted = vi.fn();

    function renderForm({
      noValidate,
      earlierField,
      wrapper,
      ...field
    }: Partial<ComponentProps<typeof DateTimePicker>> & {
      noValidate?: boolean;
      earlierField?: ReactNode;
      wrapper?: ComponentType<{ children: ReactNode }>;
    } = {}) {
      submitted.mockClear();
      const onSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        submitted(new FormData(event.currentTarget).get("due"));
      };
      render(
        <form onSubmit={onSubmit} noValidate={noValidate}>
          {earlierField}
          <DateTimePicker
            name="due"
            label="Due"
            defaultValue="2026-07-24"
            {...field}
          />
          <button type="submit">Save</button>
        </form>,
        { wrapper }
      );
      return {
        user: userEvent.setup(),
        input: screen.getByRole<HTMLInputElement>("textbox", { name: "Due" }),
        save: screen.getByRole("button", { name: "Save" }),
      };
    }

    it("does not submit unreadable text with Save, and says why", async () => {
      const { user, input, save } = renderForm();

      await user.clear(input);
      await user.type(input, "nonsense");
      await user.click(save);

      expect(submitted).not.toHaveBeenCalled();
      expect(input.value).toBe("nonsense");
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeTruthy();
    });

    it("does not submit unreadable text with Enter, which leaves the field focused", async () => {
      const { user, input } = renderForm();

      await user.type(input, "x{Enter}");

      expect(submitted).not.toHaveBeenCalled();
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeTruthy();
      // The calendar opens below the field on focus, over the message.
      expect(screen.queryByRole("grid")).toBeNull();
      expect(document.activeElement).toBe(input);
    });

    it("leaves the focus on an earlier field that Enter in the date refuses too", async () => {
      const { user, input } = renderForm({
        earlierField: (
          <input
            aria-label="Name"
            required
            // happy-dom does not focus the first field it refuses. A browser
            // does, after every field has had its `invalid` event, so when the
            // date has already closed its calendar.
            onInvalid={({ currentTarget }) =>
              setTimeout(() => currentTarget.focus())
            }
          />
        ),
      });

      await user.type(input, "x{Enter}");

      expect(submitted).not.toHaveBeenCalled();
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeInTheDocument();
      expect(screen.queryByRole("grid")).toBeNull();
      expect(screen.getByRole("textbox", { name: "Name" })).toHaveFocus();
    });

    it("moves the focus from the calendar to its button inside a dialog", async () => {
      const { user, input } = renderForm({
        wrapper: ({ children }) => (
          <AlertDialog open>
            <AlertDialogContent>
              <AlertDialogTitle>Extend</AlertDialogTitle>
              <AlertDialogDescription>Pick a date.</AlertDialogDescription>
              {children}
            </AlertDialogContent>
          </AlertDialog>
        ),
      });

      // Picking a day removes the message, and a dialog that loses a node takes
      // the focus itself while nothing else has it.
      await user.type(input, "x{Enter}");
      await user.click(screen.getByRole("button", { name: "Open calendar" }));
      await user.click(screen.getByRole("button", { name: /15th/ }));

      expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();
      expect(
        screen.getByRole("button", { name: "Open calendar" })
      ).toHaveFocus();
    });

    it("does not submit unreadable text from a noValidate form", async () => {
      const { user, input, save } = renderForm({ noValidate: true });
      const onSubmitEvent = vi.fn<(event: Event) => void>();
      document.addEventListener("submit", onSubmitEvent, {
        capture: true,
        once: true,
      });

      await user.clear(input);
      await user.type(input, "nonsense");
      await user.click(save);

      expect(submitted).not.toHaveBeenCalled();
      // Uncancelled, the browser posts the form itself, whatever React heard.
      expect(onSubmitEvent.mock.lastCall?.[0].defaultPrevented).toBe(true);
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeTruthy();
    });

    it("does not submit a year typed with two digits", async () => {
      const { user, input, save } = renderForm();

      await user.clear(input);
      await user.type(input, "24/07/26");
      await user.click(save);

      expect(submitted).not.toHaveBeenCalled();
      expect(input.value).toBe("24/07/26");
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeTruthy();
    });

    it("shows an example in the user's own format, on the page and in the browser's message", async () => {
      mockPrefs.current.dateFormat = "MMM_DD_YYYY";
      const { user, input, save } = renderForm();

      await user.clear(input);
      await user.type(input, "Jul 24, 26");
      await user.click(save);

      const message = "Please enter a valid date, like Jul 24, 2026";
      expect(screen.getByText(message)).toBeTruthy();
      expect(input.validationMessage).toBe(message);
    });

    it.each([
      ["from", { min: new Date(2026, 11, 29) }, "29/12/2026"],
      ["up to", { max: new Date(2026, 2, 30) }, "30/03/2026"],
    ])(
      "shows the limit as the example where dates %s it are allowed",
      async (_what, limit, example) => {
        const { user, input, save } = renderForm(limit);

        await user.clear(input);
        expect(input.placeholder).toBe(`e.g. ${example}`);
        await user.type(input, "nonsense");
        await user.click(save);

        expect(input.validationMessage).toBe(
          `Please enter a valid date, like ${example}`
        );

        await user.clear(input);
        await user.type(input, example);
        await user.click(save);

        expect(submitted).toHaveBeenCalledTimes(1);
      }
    );

    it("shows no example for a date outside the allowed range", async () => {
      const { user, input, save } = renderForm({ min: new Date(2026, 11, 29) });

      await user.clear(input);
      await user.type(input, "24/07/2026");
      await user.click(save);

      expect(submitted).not.toHaveBeenCalled();
      expect(screen.getByText("Please enter a valid date")).toBeTruthy();
      expect(input.validationMessage).toBe("Please enter a valid date");
    });

    it("keeps its own message over the form's error for the emptied value", async () => {
      const { user, input, save } = renderForm({ error: "Date is required" });

      await user.clear(input);
      await user.type(input, "nonsense");
      await user.click(save);

      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeTruthy();
      expect(screen.queryByText("Date is required")).toBeNull();
    });

    it("submits the date once the text is corrected", async () => {
      const { user, input, save } = renderForm();

      await user.clear(input);
      await user.type(input, "nonsense");
      await user.click(save);
      await user.clear(input);
      await user.type(input, "25/07/2026");
      await user.click(save);

      expect(submitted.mock.calls).toEqual([["2026-07-25"]]);
    });

    it("submits the day picked in the calendar after a refused Save", async () => {
      // The calendar opens on the current month: the emptied field has no date.
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 6, 1) });
      const { user, input, save } = renderForm();

      await user.clear(input);
      await user.type(input, "nonsense");
      await user.click(save);
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Open calendar" }));
      await user.click(
        screen.getByRole("button", { name: "Wednesday, July 15th, 2026" })
      );

      expect(input.value).toBe("15/07/2026");
      expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();

      await user.click(save);

      expect(submitted.mock.calls).toEqual([["2026-07-15"]]);
    });

    it("keeps the calendar closed over the message until its button is pressed", async () => {
      const { user, input, save } = renderForm();

      await user.clear(input);
      await user.type(input, "nonsense");
      await user.click(save);
      // A browser focuses the field it refuses to submit, happy-dom does not.
      await user.click(input);

      expect(document.activeElement).toBe(input);
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeInTheDocument();
      expect(screen.queryByRole("grid")).toBeNull();

      await user.click(screen.getByRole("button", { name: "Open calendar" }));

      expect(screen.getByRole("grid")).toBeInTheDocument();
    });

    it("leaves an empty required date to the form's own error", async () => {
      const { user, save } = renderForm({
        defaultValue: "",
        required: true,
        error: "Date is required",
      });

      await user.click(save);

      expect(submitted).not.toHaveBeenCalled();
      expect(screen.getByText("Date is required")).toBeInTheDocument();
      expect(screen.queryByText(/Please enter a valid date/)).toBeNull();
    });

    it("submits an emptied optional field as empty", async () => {
      const { user, input, save } = renderForm();

      await user.clear(input);
      await user.click(save);

      expect(submitted.mock.calls).toEqual([[""]]);
    });

    it.each([
      ["a letter typed after it", "x"],
      ["its last characters erased", "{Backspace>3/}"],
    ])("submits empty after Clear on a date with %s", async (_what, keys) => {
      const { user, input, save } = renderForm({ clearable: true });

      await user.type(input, keys);
      await user.click(screen.getByRole("button", { name: "Clear" }));

      expect(input.value).toBe("");
      expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();

      await user.click(save);

      expect(submitted.mock.calls).toEqual([[""]]);
    });

    it("submits empty after Clear on a date that Save refused", async () => {
      const { user, input, save } = renderForm({ clearable: true });

      await user.type(input, "x");
      await user.click(save);
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Open calendar" }));
      await user.click(screen.getByRole("button", { name: "Clear" }));

      expect(input.value).toBe("");
      expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();

      await user.click(save);

      expect(submitted.mock.calls).toEqual([[""]]);
    });

    it("shows no message while Clear is pressed, which would move the button away", async () => {
      const { user, input } = renderForm({ clearable: true });

      await user.type(input, "x");
      await user.pointer({
        keys: "[MouseLeft>]",
        target: screen.getByRole("button", { name: "Clear" }),
      });

      expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();

      await user.pointer("[/MouseLeft]");

      expect(input.value).toBe("");
    });

    it("submits an untouched date", async () => {
      const { user, save } = renderForm();

      await user.click(save);

      expect(submitted.mock.calls).toEqual([["2026-07-24"]]);
    });
  });

  describe("the time beside a date that is typed wrong and corrected", () => {
    const textInput = () => screen.getByRole<HTMLInputElement>("textbox");
    const timeInput = () =>
      screen.getByLabelText<HTMLInputElement>("Select time");
    const wire = () =>
      document.querySelector<HTMLInputElement>('input[name="due"]')?.value;

    /** The parent owns the wire, as the booking forms do. */
    function Controlled() {
      const [value, setValue] = useState("2030-05-10T09:30");
      return (
        <>
          <DateTimePicker
            name="due"
            mode="datetime"
            value={value}
            onChange={setValue}
          />
          <button type="button" onClick={() => setValue("2031-01-02")}>
            Set another date
          </button>
        </>
      );
    }

    const fields = [
      [
        "uncontrolled",
        <DateTimePicker
          key="uncontrolled"
          name="due"
          mode="datetime"
          defaultValue="2030-05-10T09:30"
        />,
      ],
      ["controlled", <Controlled key="controlled" />],
    ] as const;

    it.each(fields)("is kept in a field that is %s", async (_kind, field) => {
      const user = userEvent.setup();
      render(field);

      await user.type(textInput(), "x");
      await user.tab();

      expect(wire()).toBe("");
      expect(timeInput().value).toBe("09:30");

      await user.type(textInput(), "{Backspace}");

      expect(wire()).toBe("2030-05-10T09:30");
    });

    it.each(fields)(
      "can be changed before the date is corrected, %s",
      async (_kind, field) => {
        const user = userEvent.setup();
        render(field);

        await user.type(textInput(), "x");
        await user.tab();
        fireEvent.change(timeInput(), { target: { value: "11:15" } });

        expect(wire()).toBe("");
        expect(timeInput().value).toBe("11:15");

        await user.type(textInput(), "{Backspace}");

        expect(wire()).toBe("2030-05-10T11:15");
      }
    );

    it.each(fields)(
      "starts again once the field is emptied, %s",
      async (_kind, field) => {
        const user = userEvent.setup();
        render(field);

        await user.type(textInput(), "x");
        await user.tab();
        await user.clear(textInput());

        expect(timeInput().value).toBe("");

        await user.type(textInput(), "11/05/2030");

        expect(wire()).toBe("2030-05-11T00:00");
      }
    );

    it("gives way to a value the parent sets, even one without a time", async () => {
      const user = userEvent.setup();
      render(<Controlled />);

      await user.type(textInput(), "x");
      await user.tab();
      expect(screen.getByText(UNREADABLE_MESSAGE)).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: "Set another date" })
      );

      expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();
      expect(textInput().validity.customError).toBe(false);
      expect(textInput().value).toBe("02/01/2031");
      expect(timeInput().value).toBe("");
      expect(wire()).toBe("2031-01-02T00:00");
    });
  });

  // Month-name display prefs render AND parse the typeable input in their
  // natural format (e.g. "20 Jul 2026" / "Jul 20, 2026") — option B.
  describe("month-name prefs render + parse the natural format", () => {
    it("renders 'd MMM yyyy' for a DD_MMM_YYYY pref", () => {
      mockPrefs.current.dateFormat = "DD_MMM_YYYY";
      render(<DateTimePicker name="date" value="2026-07-20" label="Date" />);
      const text =
        document.querySelector<HTMLInputElement>('input[type="text"]');
      expect(text?.value).toBe("20 Jul 2026");
    });

    it("renders 'MMM d, yyyy' for a MMM_DD_YYYY pref", () => {
      mockPrefs.current.dateFormat = "MMM_DD_YYYY";
      render(<DateTimePicker name="date" value="2026-07-20" label="Date" />);
      const text =
        document.querySelector<HTMLInputElement>('input[type="text"]');
      expect(text?.value).toBe("Jul 20, 2026");
    });

    it("parses a typed month-name back to the YYYY-MM-DD wire (DD_MMM_YYYY)", () => {
      mockPrefs.current.dateFormat = "DD_MMM_YYYY";
      render(<DateTimePicker name="typed" mode="date" />);
      const text =
        document.querySelector<HTMLInputElement>('input[type="text"]');
      fireEvent.change(text!, { target: { value: "20 Jul 2026" } });
      const hidden = document.querySelector<HTMLInputElement>(
        'input[type="hidden"][name="typed"]'
      );
      expect(hidden?.value).toBe("2026-07-20");
    });
  });
});
