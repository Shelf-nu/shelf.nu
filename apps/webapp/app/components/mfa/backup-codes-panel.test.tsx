/**
 * The one-time backup codes panel shows every code and only lets the user
 * close it once they confirm they saved the codes.
 *
 * @see {@link file://./backup-codes-panel.tsx}
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { BackupCodesPanel } from "./backup-codes-panel";

const CODES = ["AAAAA-11111", "BBBBB-22222", "CCCCC-33333"];

describe("BackupCodesPanel", () => {
  it("shows the codes and enables Done only after the saved checkbox is ticked", async () => {
    const onDone = vi.fn();
    render(<BackupCodesPanel codes={CODES} onDone={onDone} />);

    for (const code of CODES) {
      expect(screen.getByText(code)).toBeInTheDocument();
    }
    const done = screen.getByRole("button", { name: "Done" });
    expect(done).toBeDisabled();

    await userEvent.click(
      screen.getByRole("checkbox", { name: "I have saved these codes" })
    );
    expect(done).toBeEnabled();

    await userEvent.click(done);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("says so when the codes could not be copied", async () => {
    // why: the browser refuses clipboard writes without permission, and has
    // no Clipboard API at all outside a secure context
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    try {
      render(<BackupCodesPanel codes={CODES} onDone={vi.fn()} />);
      await userEvent.click(screen.getByRole("button", { name: "Copy" }));

      expect(await screen.findByRole("status")).toHaveTextContent(
        "Could not copy. Use Download to save your codes."
      );
      expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
