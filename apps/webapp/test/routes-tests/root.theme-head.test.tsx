/**
 * The root document head carries the Auto script, which applies the system
 * setting before the first paint.
 *
 * @see {@link file://../../app/root.tsx}
 * @see {@link file://../../app/utils/theme.ts}
 */
import { render, waitFor } from "@testing-library/react";
import { createRoutesStub, Outlet } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { Layout } from "~/root";
import { THEME_AUTO_SCRIPT } from "~/utils/theme";

// why: importing root loads ~/database/db.server, whose module-level connect
// rejects in a DB-less test run; the Layout never touches the db.
vi.mock("~/database/db.server", () => ({ db: {} }));

describe("root document head", () => {
  it("renders the Auto script so the system setting applies before paint", async () => {
    const Stub = createRoutesStub([
      {
        id: "root",
        path: "/",
        Component: () => (
          <Layout>
            <Outlet />
          </Layout>
        ),
        loader: () => ({ theme: "auto" }),
      },
    ]);
    render(<Stub initialEntries={["/"]} />);

    await waitFor(() => {
      const scripts = [...document.querySelectorAll("script")].map(
        (script) => script.innerHTML
      );
      expect(scripts).toContain(THEME_AUTO_SCRIPT);
    });
  });
});
