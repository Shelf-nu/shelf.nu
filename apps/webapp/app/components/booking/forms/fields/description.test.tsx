/**
 * The booking Description field accepts long text and shows its limit: the
 * textarea carries no browser-enforced `maxLength`, and a live counter under
 * it reports the length against the booking description limit.
 *
 * @see {@link file://./description.tsx}
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { BOOKING_DESCRIPTION_MAX_LENGTH } from "~/utils/constants";
import { DescriptionField } from "./description";

/** The limit as the counter prints it. */
const LIMIT_LABEL = BOOKING_DESCRIPTION_MAX_LENGTH.toLocaleString("en-US");

describe("DescriptionField", () => {
  it("takes a pasted description longer than 250 characters in full", async () => {
    const user = userEvent.setup();
    render(
      <DescriptionField
        description={undefined}
        fieldName="description"
        disabled={false}
      />
    );

    const textarea = screen.getByRole("textbox", { name: "Description" });
    const longText = "x".repeat(300);
    await user.click(textarea);
    await user.paste(longText);

    expect(textarea).toHaveValue(longText);
    expect(textarea).not.toHaveAttribute("maxlength");
  });

  it("keeps a stored 250-character description open for more typing", async () => {
    const user = userEvent.setup();
    render(
      <DescriptionField
        description={"x".repeat(250)}
        fieldName="description"
        disabled={false}
      />
    );

    const textarea = screen.getByRole("textbox", { name: "Description" });
    await user.type(textarea, "y");

    expect(textarea).toHaveValue(`${"x".repeat(250)}y`);
  });

  it("shows the length against the limit under the field", () => {
    render(
      <DescriptionField
        description={"x".repeat(300)}
        fieldName="description"
        disabled={false}
      />
    );

    expect(screen.getByText(new RegExp(`300.*${LIMIT_LABEL}`))).toBeVisible();
  });

  it("shows the validation message it is given", () => {
    render(
      <DescriptionField
        description={undefined}
        fieldName="description"
        disabled={false}
        error={`Description must be ${LIMIT_LABEL} characters or fewer`}
      />
    );

    expect(
      screen.getByText(`Description must be ${LIMIT_LABEL} characters or fewer`)
    ).toBeVisible();
  });
});
