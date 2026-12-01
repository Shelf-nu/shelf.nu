/**
 * Tests for {@link ProblemReportDetailsDialog}.
 *
 * The dialog is a named modal that shows the whole report, hands focus back
 * to the control that opened it on an ordinary close, and leaves focus alone
 * when it closes because the report's status changed.
 *
 * @see {@link file://./report-details-dialog.tsx}
 */
import type { ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ProblemReportDetailsDialog } from "./report-details-dialog";

/** The callbacks the dialog handed to its status button. */
let statusChanged: (message: string) => void = () => {};
let statusRefused: (message: string) => void = () => {};
let statusBusy: (busy: boolean) => void = () => {};

// why: the button's own behaviour is pinned in `status-button.test.tsx`;
// here it only has to hand back its success callback
vi.mock("./status-button", () => ({
  ProblemReportStatusButton: ({
    onChanged,
    onRefused,
    onBusyChange,
  }: {
    onChanged: (message: string) => void;
    onRefused: (message: string) => void;
    onBusyChange: (busy: boolean) => void;
  }) => {
    statusChanged = onChanged;
    statusRefused = onRefused;
    statusBusy = onBusyChange;
    return <button type="button">Mark resolved</button>;
  },
}));

// why: dates render through the member's format preferences, read from the
// root loader; the date text is not under test
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: string }) => <time>{date}</time>,
}));

// why: link buttons need a router context to render; no router is mounted
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    Link: ({ to, children }: { to: string; children: ReactNode }) => (
      <a href={to}>{children}</a>
    ),
  };
});

const report = {
  id: "report-1",
  content: "The lens is cracked\nSecond line",
  createdAt: "2026-12-01T09:00:00.000Z",
  resolvedAt: null,
  asset: { id: "asset-1", title: "ZZ Camera", archivedAt: null },
  reporter: {
    id: "user-base",
    firstName: "Bea",
    lastName: "Base",
    displayName: "Bea B.",
    profilePicture: null,
  },
  resolvedBy: null,
};

const onClose = vi.fn();
const onChanged = vi.fn();
const onRefused = vi.fn();

function Harness({ open }: { open: boolean }) {
  return (
    <>
      <button type="button" id="opener">
        Open report
      </button>
      <ProblemReportDetailsDialog
        report={report as never}
        open={open}
        onClose={onClose}
        returnFocusTo={() => document.getElementById("opener")}
        onChanged={onChanged}
        onRefused={onRefused}
      />
    </>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ProblemReportDetailsDialog", () => {
  it("is a named modal showing the whole report", () => {
    render(<Harness open />);

    const dialog = screen.getByRole("alertdialog", { name: "Problem report" });
    expect(dialog).toHaveTextContent("The lens is cracked Second line");
    expect(dialog).toHaveTextContent("Bea B.");
    expect(screen.getByText(/The lens is cracked/).textContent).toBe(
      "The lens is cracked\nSecond line"
    );
  });

  it("closes from its Close button", () => {
    render(<Harness open />);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("gives focus back to its opener on an ordinary close", async () => {
    const { rerender } = render(<Harness open />);

    rerender(<Harness open={false} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    expect(document.getElementById("opener")).toHaveFocus();
  });

  it("leaves focus alone when it closes because the status changed", async () => {
    const { rerender } = render(<Harness open />);

    act(() => statusChanged("Report marked resolved."));
    rerender(<Harness open={false} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    expect(onChanged).toHaveBeenCalledWith("Report marked resolved.");
    expect(document.getElementById("opener")).not.toHaveFocus();
  });

  it("hands a refusal to its owner and leaves focus alone on that close", async () => {
    const { rerender } = render(<Harness open />);

    act(() => statusRefused("This problem report no longer exists."));
    rerender(<Harness open={false} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    expect(onRefused).toHaveBeenCalledWith(
      "This problem report no longer exists."
    );
    expect(document.getElementById("opener")).not.toHaveFocus();
  });

  it("stays open while a status change is on its way", () => {
    render(<Harness open />);

    act(() => statusBusy(true));
    const close = screen.getByRole("button", { name: "Close" });
    fireEvent.keyDown(close, { key: "Escape" });

    expect(close).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
