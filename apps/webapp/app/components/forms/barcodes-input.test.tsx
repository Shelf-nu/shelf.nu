/**
 * `BarcodesInput` at the barcode limit: it stops offering another row once
 * the filled rows reach {@link MAX_BARCODES_PER_ITEM}, and shows a refusal the
 * server attached to the barcode list as a whole.
 *
 * @see {@link file://./barcodes-input.tsx}
 */
import { BarcodeType } from "@prisma/client";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BARCODES_PER_ITEM } from "~/modules/barcode/constants";
import BarcodesInput from "./barcodes-input";

const mockUseActionData = vi.fn();

// why: the component reads server errors with useActionData, which needs a
// running router.
vi.mock("react-router", async () => {
  const actual = (await vi.importActual("react-router")) as Record<
    string,
    unknown
  >;
  return { ...actual, useActionData: () => mockUseActionData() };
});

function filledRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `bc-${index}`,
    type: BarcodeType.Code128,
    value: `CODE-${index}`,
  }));
}

function renderInput(barcodes: ReturnType<typeof filledRows>) {
  return render(
    <BarcodesInput
      barcodes={barcodes}
      typeName={(i) => `barcodes[${i}].type`}
      valueName={(i) => `barcodes[${i}].value`}
      idName={(i) => `barcodes[${i}].id`}
    />
  );
}

describe("BarcodesInput barcode limit", () => {
  beforeEach(() => {
    mockUseActionData.mockReturnValue(undefined);
  });

  it("offers another row below the limit", () => {
    renderInput(filledRows(MAX_BARCODES_PER_ITEM - 1));

    expect(
      screen.getByRole("button", { name: /add another barcode/i })
    ).toBeEnabled();
    expect(screen.queryByText(/can have up to/i)).toBeNull();
  });

  it("stops offering rows at the limit and says why", () => {
    renderInput(filledRows(MAX_BARCODES_PER_ITEM));

    const add = screen.getByRole("button", { name: /add another barcode/i });
    expect(add).toBeDisabled();
    const hint = screen.getByText(
      `An item can have up to ${MAX_BARCODES_PER_ITEM} barcodes.`
    );
    expect(add).toHaveAttribute("aria-describedby", hint.id);
  });

  it("shows the server's refusal for the barcode list", () => {
    mockUseActionData.mockReturnValue({
      error: {
        message: "An item can have up to 100 barcodes.",
        additionalData: {
          validationErrors: {
            barcodes: { message: "An item can have up to 100 barcodes." },
          },
        },
      },
    });

    renderInput(filledRows(3));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("An item can have up to 100 barcodes.");
    expect(
      screen.getByRole("button", { name: /add another barcode/i })
    ).toHaveAttribute("aria-describedby", alert.id);
  });
});
