/**
 * What `<html>` carries for each theme, and that a pick in the Appearance
 * card switches the page before the server answers.
 *
 * @see {@link file://./use-document-theme.ts}
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppearanceForm } from "~/components/user/appearance-form";
import type { ThemePreference } from "~/utils/theme";
import { useDocumentTheme } from "./use-document-theme";

/** Shows the attributes the root layout would put on `<html>`. */
function HtmlProbe() {
  const { htmlProps } = useDocumentTheme("overflow-hidden");
  return <div data-testid="html" {...htmlProps} />;
}

/**
 * Renders the probe and the Appearance card under a root route whose loader
 * holds the saved theme. The card's save never gets an answer, so anything
 * the page shows comes from the pick alone.
 */
function renderPage(saved: ThemePreference) {
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      loader: () => ({ theme: saved }),
      Component: () => (
        <>
          <HtmlProbe />
          <AppearanceForm />
        </>
      ),
      action: () => new Promise(() => {}),
    },
  ]);
  render(<Stub />);
}

afterEach(() => {
  document.documentElement.className = "";
  vi.unstubAllGlobals();
});

describe("useDocumentTheme", () => {
  it("renders Dark as the dark class on <html>, from the first paint", async () => {
    renderPage("dark");

    const html = await screen.findByTestId("html");
    expect(html).toHaveAttribute("data-theme", "dark");
    expect(html).toHaveClass("overflow-hidden", "dark");
    expect(document.documentElement).toHaveClass("dark");
  });

  it("leaves Auto to the browser: no server dark class, data-theme for the head script", async () => {
    // why: happy-dom has no colour-scheme media query; Auto follows this one.
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );
    renderPage("auto");

    const html = await screen.findByTestId("html");
    expect(html).toHaveAttribute("data-theme", "auto");
    expect(html).not.toHaveClass("dark");
    // The system is dark, so the client adds the class itself.
    expect(document.documentElement).toHaveClass("dark");
  });

  it("switches to a pick while it is still being saved", async () => {
    renderPage("light");
    expect(await screen.findByTestId("html")).toHaveAttribute(
      "data-theme",
      "light"
    );
    expect(document.documentElement).not.toHaveClass("dark");

    await userEvent.click(screen.getByRole("radio", { name: /Dark/ }));

    await waitFor(() =>
      expect(screen.getByTestId("html")).toHaveAttribute("data-theme", "dark")
    );
    expect(document.documentElement).toHaveClass("dark");
  });
});
