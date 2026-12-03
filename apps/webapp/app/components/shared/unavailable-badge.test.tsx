/**
 * UnavailableBadge, the "Not bookable" chip: a keyboard user reaches it with
 * Tab, and focus opens the tooltip that says why, as hover does.
 *
 * @see {@link file://./unavailable-badge.tsx}
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { UnavailableBadge } from "./unavailable-badge";

describe("UnavailableBadge", () => {
  it("lets the keyboard reach the chip, and focus opens its explanation", async () => {
    const user = userEvent.setup();
    render(
      <UnavailableBadge title="This asset is not available for bookings" />
    );

    await user.tab();

    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toHaveTextContent(/^Not bookable$/);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "This asset is not available for bookings"
    );
  });
});
