/**
 * Tests for `NewBookingNote`: the comment form belongs to one booking.
 *
 * Going straight from one booking's activity page to another's (browser back
 * and forward, or a link in a comment) keeps the page mounted, so the form
 * must start fresh there: no draft and
 * no open editor carried over to the other booking.
 *
 * @see {@link file://../../../../app/components/booking/notes/new.tsx}
 */
import { render } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { describe, expect, it, vi } from "vitest";
import { NewBookingNote } from "~/components/booking/notes/new";

// why: the booking id comes from the route, which is not mounted here; each
// case sets the booking it is on. The form reads the page navigation through
// `useDisabled`.
let bookingId = "booking-1";
vi.mock("react-router", async () => ({
  ...(await vi.importActual<typeof import("react-router")>("react-router")),
  useParams: () => ({ bookingId }),
  useNavigation: () => ({ state: "idle" }),
}));

/** An idle fetcher, as the notes list hands the form. */
const fetcher = {
  Form: ({ children, ...props }: { children: React.ReactNode }) => (
    <form {...props}>{children}</form>
  ),
  state: "idle",
  data: undefined,
  submit: vi.fn(),
} as never;

describe("NewBookingNote", () => {
  it("starts a new form when the page moves to another booking", () => {
    const store = createStore();
    const view = () => (
      <Provider store={store}>
        <NewBookingNote fetcher={fetcher} />
      </Provider>
    );
    const { container, rerender } = render(view());
    const first = container.querySelector("form");
    expect(first).toHaveAttribute("action", "/bookings/booking-1/activity");

    bookingId = "booking-2";
    rerender(view());

    const second = container.querySelector("form");
    expect(second).toHaveAttribute("action", "/bookings/booking-2/activity");
    expect(second).not.toBe(first);
  });
});
