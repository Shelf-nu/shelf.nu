/**
 * The root document carries the theme: `<html>` gets the theme attributes and
 * the head gets the Auto script, which applies the system setting before the
 * first paint.
 *
 * @see {@link file://../../app/root.tsx}
 * @see {@link file://../../app/utils/theme.ts}
 */
import { render, waitFor } from "@testing-library/react";
import { createRoutesStub, Outlet } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Layout } from "~/root";
import { THEME_AUTO_SCRIPT } from "~/utils/theme";
import { NonceProvider } from "~/utils/nonce-provider";

// why: importing root loads ~/database/db.server, whose module-level connect
// rejects in a DB-less test run; the Layout never touches the db.
vi.mock("~/database/db.server", () => ({ db: {} }));

/** The CSP nonce the server hands the document for this request. */
const TEST_NONCE = "test-nonce";

/** Renders the root layout with the given saved theme from the root loader. */
function renderLayout(theme: "light" | "dark" | "auto") {
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      Component: () => (
        <Layout>
          <Outlet />
        </Layout>
      ),
      loader: () => ({ theme }),
    },
  ]);
  render(
    <NonceProvider value={TEST_NONCE}>
      <Stub initialEntries={["/"]} />
    </NonceProvider>
  );
}

describe("root document", () => {
  afterEach(() => {
    // `<html>` is the one document element; reset what the layout put on it.
    document.documentElement.removeAttribute("class");
    document.documentElement.removeAttribute("data-theme");
  });

  it("puts the Dark theme on <html>: the data-theme attribute and the dark class", async () => {
    renderLayout("dark");

    await waitFor(() => {
      const html = document.documentElement;
      expect(html).toHaveAttribute("data-theme", "dark");
      expect(html).toHaveClass("dark");
      // The layout's own base class arrives with the theme attributes.
      expect(html).toHaveClass("overflow-hidden");
    });
  });

  it("renders the Auto script so the system setting applies before paint", async () => {
    renderLayout("auto");

    await waitFor(() => {
      const autoScript = [...document.querySelectorAll("script")].find(
        (script) => script.innerHTML === THEME_AUTO_SCRIPT
      );
      expect(autoScript).toBeDefined();
      // The Content-Security-Policy runs only inline scripts carrying the nonce.
      expect(autoScript?.getAttribute("nonce")).toBe(TEST_NONCE);
    });
  });
});
