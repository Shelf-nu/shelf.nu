/**
 * Tests for {@link ProblemReportDetailsDialog}.
 *
 * The dialog is a named modal that shows the whole report with its photos,
 * can always be closed, sends focus where its owner says on close, and
 * submits through the request state its owner keeps.
 *
 * @see {@link file://./report-details-dialog.tsx}
 */
import type { ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ProblemReportDetailsDialog } from "./report-details-dialog";

/** The request state the dialog handed to its status button. */
let handedRequest: unknown = null;

// why: the button's own behaviour is pinned in `status-button.test.tsx`;
// here it only has to show which request state it was given
vi.mock("./status-button", () => ({
  ProblemReportStatusButton: ({ request }: { request: unknown }) => {
    handedRequest = request;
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
  photos: [] as { id: string }[],
};

const onClose = vi.fn();
/** The row's request state; the dialog only passes it on. */
const request = { marker: "the row's request state" } as never;

/**
 * The row around the dialog. `answered` stands for the server having
 * answered: the row then keeps focus for its confirmation line.
 */
function Harness({
  open,
  answered = false,
  photos = report.photos,
}: {
  open: boolean;
  answered?: boolean;
  photos?: { id: string }[];
}) {
  return (
    <>
      <button type="button" id="opener">
        Open report
      </button>
      <ProblemReportDetailsDialog
        report={{ ...report, photos } as never}
        open={open}
        onClose={onClose}
        returnFocusTo={() =>
          answered ? null : document.getElementById("opener")
        }
        request={request}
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

    const dialog = screen.getByRole("alertdialog", { name: "Issue" });
    expect(dialog).toHaveTextContent("The lens is cracked Second line");
    expect(dialog).toHaveTextContent("Bea B.");
    expect(screen.getByText(/The lens is cracked/).textContent).toBe(
      "The lens is cracked\nSecond line"
    );
  });

  it("shows each photo as a thumbnail that opens the full photo in a new tab", () => {
    render(<Harness open photos={[{ id: "photo-a" }, { id: "photo-b" }]} />);

    const dialog = screen.getByRole("alertdialog", { name: "Issue" });
    expect(
      within(dialog).getByRole("heading", { name: "Photos" })
    ).toBeInTheDocument();
    const links = within(dialog).getAllByRole("link", {
      name: /^Issue on ZZ Camera, /,
    });
    expect(
      links.map((link) => [
        link.getAttribute("href"),
        link.getAttribute("target"),
        link.getAttribute("rel"),
      ])
    ).toEqual([
      ["/api/problem-reports/report-1/photos/photo-a", "_blank", "noreferrer"],
      ["/api/problem-reports/report-1/photos/photo-b", "_blank", "noreferrer"],
    ]);
    expect(
      within(dialog)
        .getAllByRole("img", { name: /^Issue on ZZ Camera, / })
        .map((img) => [img.getAttribute("alt"), img.getAttribute("src")])
    ).toEqual([
      [
        "Issue on ZZ Camera, 1 of 2",
        "/api/problem-reports/report-1/photos/photo-a?size=thumbnail",
      ],
      [
        "Issue on ZZ Camera, 2 of 2",
        "/api/problem-reports/report-1/photos/photo-b?size=thumbnail",
      ],
    ]);
    expect(links[0]).toHaveAccessibleName(
      "Issue on ZZ Camera, 1 of 2 (opens full size in a new tab)"
    );
  });

  it("shows no photos for a report without any", () => {
    render(<Harness open />);

    const dialog = screen.getByRole("alertdialog", { name: "Issue" });
    expect(
      within(dialog).queryByRole("heading", { name: "Photos" })
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryAllByRole("img", { name: /^Issue on ZZ Camera, / })
    ).toHaveLength(0);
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

  it("leaves focus alone when its owner asks for that on close", async () => {
    const { rerender } = render(<Harness open />);

    // The server answered: the row closes the dialog and keeps focus for
    // the line that says what happened.
    rerender(<Harness open={false} answered />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    expect(document.getElementById("opener")).not.toHaveFocus();
  });

  it("submits through the row's request state, not one of its own", () => {
    render(<Harness open />);

    expect(handedRequest).toBe(request);
  });

  it("can be closed with Escape at any time", () => {
    render(<Harness open />);

    fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), {
      key: "Escape",
    });

    expect(onClose).toHaveBeenCalled();
  });
});
