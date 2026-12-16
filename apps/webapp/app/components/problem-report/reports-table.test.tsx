/**
 * Tests for {@link ProblemReportsTable}: the wiring between the rows, the
 * one report dialog and the status line.
 *
 * The rules themselves are pinned in `list-state.test.tsx`; here the rows'
 * controls are pressed and the result is read off the table, including the
 * case where the answer for one report arrives while another report's
 * dialog is open.
 *
 * @see {@link file://./reports-table.tsx}
 * @see {@link file://./list-state.ts}
 */
import type { ReactNode } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ProblemReportsTable } from "./reports-table";

type Row = {
  id: string;
  content: string;
  createdAt: string;
  resolvedAt: string | null;
  asset: { id: string; title: string; archivedAt: null };
  reporter: null;
  resolvedBy: null;
  photos: { id: string }[];
};

function row(
  id: string,
  content: string,
  assetTitle: string,
  photoCount = 0
): Row {
  return {
    id,
    content,
    createdAt: "2026-12-01T09:00:00.000Z",
    resolvedAt: null,
    asset: { id: `asset-${id}`, title: assetTitle, archivedAt: null },
    reporter: null,
    resolvedBy: null,
    photos: Array.from({ length: photoCount }, (_, index) => ({
      id: `photo-${id}-${index}`,
    })),
  };
}

let loaderData: { status: "open" | "resolved" | "all"; items: Row[] };

// why: the table reads the route's loader data and the URL; no data router
// is mounted here, and link buttons need a router context to render
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useLoaderData: () => loaderData,
    useLocation: () => ({ search: "?status=all" }),
    Link: ({ to, children }: { to: string; children: ReactNode }) => (
      <a href={to}>{children}</a>
    ),
  };
});

// why: the shared list renders pagination, titles and empty states from
// layout data; here it only has to render one row component per report
vi.mock("~/components/list", () => ({
  List: ({
    ItemComponent,
    headerChildren,
    extraItemComponentProps,
  }: {
    ItemComponent: (props: { item: Row; extraProps: unknown }) => ReactNode;
    headerChildren: ReactNode;
    extraItemComponentProps: unknown;
  }) => (
    <table>
      <thead>
        <tr>{headerChildren}</tr>
      </thead>
      <tbody>
        {loaderData.items.map((item) => (
          <tr key={item.id} data-testid={`row-${item.id}`}>
            <ItemComponent item={item} extraProps={extraItemComponentProps} />
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));
// why: the list wrapper, the shared filter bar and the status filter read
// search params and navigation that no data router provides here; this suite
// covers the rows, the dialog and the status line, not the filter controls
vi.mock("~/components/list/content-wrapper", () => ({
  ListContentWrapper: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("~/components/list/filters", () => ({ Filters: () => null }));
vi.mock("./status-filter", () => ({ ProblemReportStatusFilter: () => null }));

// why: dates render through the member's format preferences, read from the
// root loader; the date text is not under test
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: string }) => <time>{date}</time>,
}));

// why: the request state is pinned in `status-button.test.tsx`; here each
// row's status control is two test buttons that play the server's answer
vi.mock("./status-request", () => ({
  useProblemReportStatusRequest: (callbacks: unknown) => callbacks,
}));
vi.mock("./status-button", () => ({
  ProblemReportStatusButton: ({
    reportId,
    request,
  }: {
    reportId: string;
    request: {
      onChanged: (message: string) => void;
      onRefused: (message: string) => void;
    };
  }) => (
    <span data-testid={`status-control-${reportId}`}>
      <button
        type="button"
        onClick={() => request.onChanged("Issue marked resolved.")}
      >
        accept {reportId}
      </button>
      <button
        type="button"
        onClick={() => request.onRefused("This issue no longer exists.")}
      >
        refuse {reportId}
      </button>
    </span>
  ),
}));

/** What the table last told each report's dialog about focus on close. */
const focusOnClose = new Map<string, () => HTMLElement | null>();

// why: the dialog is pinned in `report-details-dialog.test.tsx`; here it
// only has to show whether the table opened it, and let the test close it
vi.mock("./report-details-dialog", () => ({
  ProblemReportDetailsDialog: ({
    report,
    open,
    onClose,
    returnFocusTo,
  }: {
    report: Row;
    open: boolean;
    onClose: () => void;
    returnFocusTo: () => HTMLElement | null;
  }) => {
    focusOnClose.set(report.id, returnFocusTo);
    return open ? (
      <div role="alertdialog" aria-label={`dialog ${report.id}`}>
        <button type="button" onClick={onClose}>
          close dialog
        </button>
      </div>
    ) : null;
  },
}));

function openReport(assetTitle: string) {
  fireEvent.click(
    screen.getByRole("button", {
      description: `Opens the full issue on ${assetTitle}`,
    })
  );
}

beforeEach(() => {
  focusOnClose.clear();
  loaderData = {
    status: "all",
    items: [
      row("a", "The lens is cracked", "ZZ Camera"),
      row("b", "Battery door is loose", "ZZ Tripod"),
    ],
  };
});

describe("ProblemReportsTable", () => {
  it("heads the columns it shows", () => {
    render(<ProblemReportsTable />);

    expect(
      screen.getAllByRole("columnheader").map((cell) => cell.textContent)
    ).toEqual([
      "Issue",
      "Asset",
      "Reported by",
      "Reported",
      "Status",
      "Action",
    ]);
  });

  it("names each row's open button with the text it shows and describes what it opens", () => {
    render(<ProblemReportsTable />);

    const open = screen.getByRole("button", { name: "The lens is cracked" });

    expect(open).toHaveAccessibleDescription(
      "Opens the full issue on ZZ Camera"
    );
  });

  it("says how many photos a report has, and nothing for one without", () => {
    loaderData.items = [
      row("a", "The lens is cracked", "ZZ Camera", 2),
      row("b", "Battery door is loose", "ZZ Tripod", 1),
      row("c", "Strap is frayed", "ZZ Bag"),
    ];

    render(<ProblemReportsTable />);

    expect(
      within(screen.getByTestId("row-a")).getByText("2 photos")
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("row-b")).getByText("1 photo")
    ).toBeInTheDocument();
    expect(screen.getByTestId("row-c")).not.toHaveTextContent(/photo/);
  });

  it("renders one status control per report, at every width", () => {
    render(<ProblemReportsTable />);

    expect(screen.getAllByTestId(/^status-control-/)).toHaveLength(2);
  });

  it("opens the dialog of the report that was clicked, and only that one", () => {
    render(<ProblemReportsTable />);

    openReport("ZZ Tripod");

    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    expect(
      screen.getByRole("alertdialog", { name: "dialog b" })
    ).toBeInTheDocument();
  });

  it("gives focus back to the row on an ordinary close", () => {
    render(<ProblemReportsTable />);
    openReport("ZZ Camera");

    fireEvent.click(screen.getByRole("button", { name: "close dialog" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(focusOnClose.get("a")?.()).toBe(
      screen.getByRole("button", { name: "The lens is cracked" })
    );
  });

  it("closes the open dialog and says the answer when a row is answered", () => {
    render(<ProblemReportsTable />);
    openReport("ZZ Camera");

    fireEvent.click(screen.getByRole("button", { name: "accept a" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    const line = screen.getByRole("status");
    expect(line).toHaveTextContent("Issue marked resolved.");
    expect(line).toHaveFocus();
    // The row may be about to leave the list: focus is not sent back to it.
    expect(focusOnClose.get("a")?.()).toBeNull();
  });

  it("closes another report's dialog when the answer is for a different row", () => {
    // Report A was acted on from its row; B's dialog was opened before the
    // answer came. The line that reports it is behind that dialog.
    render(<ProblemReportsTable />);
    openReport("ZZ Tripod");

    fireEvent.click(
      within(screen.getByTestId("row-a")).getByRole("button", {
        name: "accept a",
      })
    );

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Issue marked resolved."
    );
  });

  it("shows a refusal in the line as an alert, with focus", () => {
    render(<ProblemReportsTable />);
    openReport("ZZ Camera");

    fireEvent.click(screen.getByRole("button", { name: "refuse a" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    const line = screen.getByRole("alert");
    expect(line).toHaveTextContent("This issue no longer exists.");
    expect(line).toHaveFocus();
  });

  it("closes a dialog whose report left the list and keeps it closed", () => {
    const { rerender } = render(<ProblemReportsTable />);
    openReport("ZZ Camera");
    const both = loaderData.items;

    loaderData = { ...loaderData, items: [both[1]] };
    rerender(<ProblemReportsTable />);
    loaderData = { ...loaderData, items: both };
    rerender(<ProblemReportsTable />);

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});
