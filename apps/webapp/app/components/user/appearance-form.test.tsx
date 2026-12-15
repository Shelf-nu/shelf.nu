/**
 * The Appearance card: shows the saved pick, saves a new one at once, and
 * shows the server's validation error when a pick is refused.
 *
 * @see {@link file://./appearance-form.tsx}
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { ThemePreference } from "~/utils/theme";
import { AppearanceForm } from "./appearance-form";

/**
 * Renders the card under a root route holding the saved preference, with an
 * action that records what it receives and answers with `actionResult`.
 */
function renderForm(saved: ThemePreference, actionResult: unknown = null) {
  const received: Record<string, string>[] = [];
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      loader: () => ({ theme: saved }),
      Component: AppearanceForm,
      action: async ({ request }) => {
        received.push(
          Object.fromEntries(await request.formData()) as Record<string, string>
        );
        return actionResult;
      },
    },
  ]);
  render(<Stub />);
  return { received };
}

describe("AppearanceForm", () => {
  it("offers Light, Dark and Auto with the saved one checked", async () => {
    renderForm("dark");

    const dark = await screen.findByRole("radio", { name: /Dark/ });
    expect(dark).toBeChecked();
    expect(screen.getByRole("radio", { name: /Light/ })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: /Auto/ })).not.toBeChecked();
  });

  it("saves a pick as soon as it is made", async () => {
    const { received } = renderForm("light", { error: null });

    await userEvent.click(await screen.findByRole("radio", { name: /Auto/ }));

    await waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({
      intent: "updateAppearance",
      type: "updateAppearance",
      theme: "auto",
    });
  });

  it("shows the server's validation error for a refused pick", async () => {
    renderForm("light", {
      error: {
        message: "Validation error",
        additionalData: {
          validationErrors: {
            theme: { message: "Pick Light, Dark or Auto" },
          },
        },
      },
    });

    await userEvent.click(await screen.findByRole("radio", { name: /Dark/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Pick Light, Dark or Auto"
    );
    expect(screen.getByRole("group", { name: "Appearance" })).toHaveAttribute(
      "aria-describedby",
      "appearance-description appearance-error"
    );
  });
});
