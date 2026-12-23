/**
 * Where the add-barcode form sits in a host that scrolls.
 *
 * @see {@link file://./add-barcode-form.tsx}
 */
import { BarcodeType } from "@prisma/client";
import { render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { AddBarcodeForm } from "./add-barcode-form";

/** Renders the form as the scan tab does, with or without pinning. */
function renderForm(stickyActions: boolean) {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <AddBarcodeForm
          action="/assets/asset-1"
          onCancel={vi.fn()}
          onSuccess={vi.fn()}
          hideFields
          initialBarcodeType={BarcodeType.Code128}
          initialBarcodeValue="ABC-1234"
          stickyActions={stickyActions}
        />
      ),
    },
  ]);
  render(<Stub />);
}

describe("AddBarcodeForm", () => {
  // The form is the sticky box, never the button row: a sticky element only
  // travels inside its parent, and the row's parent is the form itself.
  it("pins the whole form when asked to", () => {
    renderForm(true);

    const form = screen
      .getByRole("button", { name: "Add Barcode" })
      .closest("form");
    expect(form?.className).toContain("sticky");
  });

  it("leaves the form in the flow by default", () => {
    renderForm(false);

    const form = screen
      .getByRole("button", { name: "Add Barcode" })
      .closest("form");
    expect(form?.className).not.toContain("sticky");
  });
});
