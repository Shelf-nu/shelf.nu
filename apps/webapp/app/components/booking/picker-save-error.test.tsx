/**
 * The footer message of a refused Manage assets or Manage kits save.
 *
 * @see {@link file://./picker-save-error.tsx}
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PickerSaveError } from "./picker-save-error";

const mockUseActionData = vi.fn();

// why: the component reads the route's action result; the cases stage it.
vi.mock("react-router", () => ({
  useActionData: () => mockUseActionData(),
}));

describe("PickerSaveError", () => {
  beforeEach(() => {
    mockUseActionData.mockReset();
  });

  it("announces a refused save's message", () => {
    mockUseActionData.mockReturnValue({
      error: {
        message:
          '"ZZ Kit Camera" is checked out on this booking, so it cannot be removed here.',
      },
    });

    render(<PickerSaveError />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      '"ZZ Kit Camera" is checked out on this booking'
    );
  });

  it("renders nothing before a save, or after one that succeeded", () => {
    mockUseActionData.mockReturnValue(undefined);
    const { container, rerender } = render(<PickerSaveError />);
    expect(container).toBeEmptyDOMElement();

    mockUseActionData.mockReturnValue({ error: null });
    rerender(<PickerSaveError />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
