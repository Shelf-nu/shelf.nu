/**
 * Where keyboard focus lands when {@link PutBackInServiceDialog} opens, with
 * the real Radix alert dialog: on Cancel, inside the dialog, so Escape, Tab
 * and Enter act on it and a screen reader starts there.
 *
 * The dialog's posting and refusals are covered with a stand-in modal in
 * `take-out-of-service-dialog.test.tsx`.
 *
 * @see {@link file://./put-back-in-service-dialog.tsx}
 */
import { render, screen, waitFor } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { PutBackInServiceDialog } from "./put-back-in-service-dialog";

describe("PutBackInServiceDialog focus", () => {
  it("moves focus to Cancel when it opens", async () => {
    const Stub = createRoutesStub([
      {
        path: "/assets/:assetId",
        Component: () => (
          <PutBackInServiceDialog
            assetId="asset-1"
            assetTitle="ZZ Camera"
            open
            onOpenChange={vi.fn()}
          />
        ),
      },
    ]);
    render(<Stub initialEntries={["/assets/asset-1"]} />);

    const cancel = await screen.findByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
  });

  it("says only what putting the asset back changes", async () => {
    const Stub = createRoutesStub([
      {
        path: "/assets/:assetId",
        Component: () => (
          <PutBackInServiceDialog
            assetId="asset-1"
            assetTitle="ZZ Camera"
            open
            onOpenChange={vi.fn()}
          />
        ),
      },
    ]);
    render(<Stub initialEntries={["/assets/asset-1"]} />);

    expect(await screen.findByRole("alertdialog")).toHaveAccessibleDescription(
      "ZZ Camera goes back in service. Its reason and expected-back date are cleared."
    );
  });
});
