/**
 * The Appearance card: shows the saved pick, saves a new one at once, and
 * shows the server's validation error when a pick is refused.
 *
 * @see {@link file://./appearance-form.tsx}
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub, Link, Outlet, useFetcher } from "react-router";
import { describe, expect, it } from "vitest";
import { useDocumentTheme } from "~/hooks/use-document-theme";
import { keepAppearanceOnSaveFailure } from "~/utils/appearance-save-failure";
import { APPEARANCE_FETCHER_KEY, type ThemePreference } from "~/utils/theme";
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

  it("says a pick was not confirmed when the server answers with its own error", async () => {
    renderForm("light", { error: { message: "Something went wrong" } });

    await userEvent.click(await screen.findByRole("radio", { name: /Dark/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not confirm that Dark was saved."
    );
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });
});

describe("AppearanceForm after leaving the page", () => {
  /**
   * Renders the app shape that keeps the keyed fetcher alive: a root layout
   * that reads the `appearance` fetcher (as root.tsx does) around the
   * settings page and a second page. Every save is dropped in transit.
   */
  function renderApp() {
    function Layout() {
      useFetcher({ key: APPEARANCE_FETCHER_KEY });
      return <Outlet />;
    }
    function Settings() {
      return (
        <>
          <AppearanceForm />
          <Link to="/assets">Assets</Link>
        </>
      );
    }
    const Stub = createRoutesStub([
      {
        id: "root",
        path: "/",
        loader: () => ({ theme: "dark" as ThemePreference }),
        Component: Layout,
        children: [
          {
            index: true,
            Component: Settings,
            action: ({ request }) =>
              keepAppearanceOnSaveFailure({
                request,
                serverAction: () => {
                  throw new TypeError("Failed to fetch");
                },
              }),
          },
          {
            path: "assets",
            Component: () => <Link to="/">Account details</Link>,
          },
        ],
      },
    ]);
    render(<Stub />);
  }

  it("does not show an earlier visit's failed save again", async () => {
    renderApp();
    await userEvent.click(await screen.findByRole("radio", { name: /Light/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not confirm that Light was saved."
    );

    await userEvent.click(screen.getByRole("link", { name: "Assets" }));
    await userEvent.click(
      await screen.findByRole("link", { name: "Account details" })
    );

    expect(await screen.findByRole("radio", { name: /Dark/ })).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("AppearanceForm when a save gets no answer", () => {
  /**
   * The browser's saved theme, standing in for the cookie: the root loader
   * reads it, and a save that reaches the server writes it.
   */
  const browser = { theme: "dark" as ThemePreference, saveAttempts: 0 };

  /**
   * Renders the settings page as the app does: a root route whose loader
   * reads the saved theme, and the page route whose `clientAction` is
   * `keepAppearanceOnSaveFailure`. The first save is dropped in transit the
   * way `fetch` reports it; later saves reach the server.
   */
  /** The root layout's part: the theme attributes `<html>` would carry. */
  function DocumentProbe() {
    const { htmlProps } = useDocumentTheme("");
    return (
      <div data-testid="document" {...htmlProps}>
        <Outlet />
      </div>
    );
  }

  function renderSettingsPage() {
    const Stub = createRoutesStub([
      {
        id: "root",
        path: "/",
        loader: () => ({ theme: browser.theme }),
        Component: DocumentProbe,
        children: [
          {
            index: true,
            Component: AppearanceForm,
            action: ({ request }) =>
              keepAppearanceOnSaveFailure({
                request,
                serverAction: async () => {
                  browser.saveAttempts += 1;
                  if (browser.saveAttempts === 1) {
                    throw new TypeError("Failed to fetch");
                  }
                  const form = await request.formData();
                  browser.theme = form.get("theme") as ThemePreference;
                  return { error: null };
                },
              }),
          },
        ],
      },
    ]);
    return render(<Stub />);
  }

  it("keeps the card and the saved theme, lets the person retry, and the retry sticks", async () => {
    const page = renderSettingsPage();
    expect(await screen.findByRole("radio", { name: /Dark/ })).toBeChecked();

    // The first save of Light is dropped.
    await userEvent.click(screen.getByRole("radio", { name: /Light/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not confirm that Light was saved. Shelf is showing Dark, your last confirmed choice."
    );
    expect(screen.queryByText(/Unexpected Application Error/)).toBeNull();
    expect(screen.getByRole("group", { name: "Appearance" })).toBeVisible();
    expect(screen.getByRole("radio", { name: /Dark/ })).toBeChecked();
    // The page itself is back on the saved theme, not the unconfirmed pick.
    expect(screen.getByTestId("document")).toHaveAttribute(
      "data-theme",
      "dark"
    );
    expect(document.documentElement).toHaveClass("dark");

    // Try again reaches the server.
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /Light/ })).toBeChecked()
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(browser).toEqual({ theme: "light", saveAttempts: 2 });

    // After a reload the page reads Light back from what was saved.
    page.unmount();
    renderSettingsPage();
    expect(await screen.findByRole("radio", { name: /Light/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Dark/ })).not.toBeChecked();
  });
});
