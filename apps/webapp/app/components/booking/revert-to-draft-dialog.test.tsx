/**
 * Tests for {@link RevertToDraftDialog}: when reverting takes the booking out
 * of the viewer's sight (someone else's draft), the dialog says so before they
 * confirm; for their own booking it does not.
 *
 * @see {@link file://./revert-to-draft-dialog.tsx}
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import RevertToDraftDialog from "./revert-to-draft-dialog";

// why: `useActionData` and `useNavigation` (behind `useDisabled`) need a data
// router, which a component test does not mount. Neither decides the warning.
vi.mock("react-router", async () => ({
  ...(await vi.importActual("react-router")),
  useActionData: () => undefined,
  useNavigation: () => ({ state: "idle" }),
}));

const WARNING =
  /Only the person who created this booking can see it as a draft/;

/** Renders the menu entry and opens the dialog. */
function renderOpen(hidesBooking?: boolean) {
  render(
    <RevertToDraftDialog
      booking={{ name: "Studio shoot", status: "RESERVED" }}
      hidesBooking={hidesBooking}
    />
  );
  // The entry renders twice (desktop and mobile); either opens the dialog.
  fireEvent.click(
    screen.getAllByRole("button", { name: "Revert to Draft" })[0]
  );
}

describe("RevertToDraftDialog", () => {
  it("warns that the booking will leave the viewer's list when the revert hides it", () => {
    renderOpen(true);

    expect(screen.getByText(WARNING)).toBeTruthy();
  });

  it("shows no warning for a booking the viewer will still see", () => {
    renderOpen(false);

    expect(screen.queryByText(WARNING)).toBeNull();
  });

  it("shows no warning when the page does not say the revert hides it", () => {
    renderOpen();

    expect(screen.queryByText(WARNING)).toBeNull();
  });
});
