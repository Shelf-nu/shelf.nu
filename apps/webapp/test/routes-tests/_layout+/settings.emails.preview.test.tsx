/**
 * The email preview in Settings > Emails shows the email as it is sent, which
 * is always light, so it keeps the light theme on a dark page.
 *
 * @see {@link file://../../../app/routes/_layout+/settings.emails.tsx}
 */
import { render, waitFor } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import EmailSettingsPage from "~/routes/_layout+/settings.emails";

// why: the route module imports server code that loads ~/database/db.server,
// whose module-level connect rejects in a DB-less test run; the page itself
// never touches the db.
vi.mock("~/database/db.server", () => ({ db: {} }));

describe("Settings > Emails preview", () => {
  it("keeps the email preview light on a dark page", async () => {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: EmailSettingsPage,
        loader: () => ({
          organization: { name: "ZZ Test Team", customEmailFooter: "" },
        }),
      },
    ]);
    render(<Stub />);

    await waitFor(() => {
      const preview = document.querySelector(".theme-light");
      expect(preview).not.toBeNull();
      expect(preview).toHaveTextContent("ZZ Test Team");
    });
  });
});
