/**
 * Tests for {@link AssetProblemReportsCard}.
 *
 * The card shows an asset's open reports to members the loader sent them to,
 * nothing to everyone else, and keeps the confirmation on screen after the
 * last report is resolved.
 *
 * @see {@link file://./asset-problem-reports-card.tsx}
 */
import type { ReactNode } from "react";
import { act, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AssetProblemReportsCard } from "./asset-problem-reports-card";

type Report = {
  id: string;
  content: string;
  createdAt: string;
  resolvedAt: null;
  reporter: {
    id: string;
    firstName: string;
    lastName: string;
    displayName: string | null;
    profilePicture: null;
  } | null;
  photos: { id: string }[];
};

let loaderData: {
  asset: { id: string; title: string };
  openProblemReports: { reports: Report[]; total: number } | null;
};

/** What the card's report items do with an answer, as last handed over. */
let onChanged: (message: string) => void = () => {};
let onRefused: (message: string) => void = () => {};

// why: the card reads the asset overview's loader data; no data router is
// mounted here, and link buttons need a router context to render
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useLoaderData: () => loaderData,
    Link: ({ to, children }: { to: string; children: ReactNode }) => (
      <a href={to}>{children}</a>
    ),
  };
});

// why: the request state and the button are pinned in
// `status-button.test.tsx`; here each report only needs a button, and the
// test plays the server by calling what the card would be told
vi.mock("../problem-report/status-request", () => ({
  useProblemReportStatusRequest: (callbacks: {
    onChanged: (message: string) => void;
    onRefused: (message: string) => void;
  }) => {
    onChanged = callbacks.onChanged;
    onRefused = callbacks.onRefused;
    return {};
  },
}));
vi.mock("../problem-report/status-button", () => ({
  ProblemReportStatusButton: ({ reportId }: { reportId: string }) => (
    <button type="button">Mark resolved {reportId}</button>
  ),
}));

// why: dates render through the member's format preferences, read from the
// root loader; the date text is not under test
vi.mock("../shared/date", () => ({
  DateS: ({ date }: { date: string }) => <time>{date}</time>,
}));

function report(
  id: string,
  content: string,
  reporter = true,
  photoIds: string[] = []
): Report {
  return {
    id,
    content,
    createdAt: "2026-12-01T09:00:00.000Z",
    resolvedAt: null,
    reporter: reporter
      ? {
          id: "user-base",
          firstName: "Bea",
          lastName: "Base",
          displayName: "Bea B.",
          profilePicture: null,
        }
      : null,
    photos: photoIds.map((photoId) => ({ id: photoId })),
  };
}

beforeEach(() => {
  loaderData = {
    asset: { id: "asset-1", title: "ZZ Camera" },
    openProblemReports: null,
  };
});

describe("AssetProblemReportsCard", () => {
  it("renders nothing for a member the loader sent no reports to", () => {
    const { container } = render(<AssetProblemReportsCard />);

    expect(container).toBeEmptyDOMElement();
  });

  it("shows no card when the asset has no open reports", () => {
    loaderData.openProblemReports = { reports: [], total: 0 };

    render(<AssetProblemReportsCard />);

    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    expect(screen.queryByText(/Open issues/)).not.toBeInTheDocument();
  });

  it("lists each open report with its text, reporter and a resolve button", () => {
    loaderData.openProblemReports = {
      reports: [
        report("report-2", "The lens is cracked\nSecond line"),
        report("report-1", "Battery door is loose", false),
      ],
      total: 2,
    };

    render(<AssetProblemReportsCard />);

    expect(
      screen.getByRole("region", { name: "Open issues" })
    ).toBeInTheDocument();
    expect(screen.getByText("Open issues (2)")).toBeInTheDocument();
    expect(screen.getByText(/The lens is cracked/)).toBeInTheDocument();
    expect(screen.getByText("Battery door is loose")).toBeInTheDocument();
    // The name the reporter goes by, and words for an account that is gone.
    expect(screen.getByText("Bea B.")).toBeInTheDocument();
    expect(screen.getByText("Former member")).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });

  it("shows a report's photos as thumbnails that open the full photo, and none for a report without", () => {
    loaderData.openProblemReports = {
      reports: [
        report("report-2", "The lens is cracked", true, ["photo-a", "photo-b"]),
        report("report-1", "Battery door is loose"),
      ],
      total: 2,
    };

    render(<AssetProblemReportsCard />);

    const withPhotos = screen.getByText("The lens is cracked").closest("li")!;
    const withoutPhotos = screen
      .getByText("Battery door is loose")
      .closest("li")!;
    expect(
      within(withPhotos)
        .getAllByRole("link", { name: /^Issue on ZZ Camera, / })
        .map((link) => link.getAttribute("href"))
    ).toEqual([
      "/api/problem-reports/report-2/photos/photo-a",
      "/api/problem-reports/report-2/photos/photo-b",
    ]);
    expect(
      within(withPhotos)
        .getAllByRole("img", { name: /^Issue on ZZ Camera, / })
        .map((img) => [img.getAttribute("alt"), img.getAttribute("src")])
    ).toEqual([
      [
        "Issue on ZZ Camera, 1 of 2",
        "/api/problem-reports/report-2/photos/photo-a?size=thumbnail",
      ],
      [
        "Issue on ZZ Camera, 2 of 2",
        "/api/problem-reports/report-2/photos/photo-b?size=thumbnail",
      ],
    ]);
    expect(
      within(withoutPhotos).queryAllByRole("link", {
        name: /^Issue on ZZ Camera, /,
      })
    ).toHaveLength(0);
  });

  it("says how many open reports it is not showing", () => {
    loaderData.openProblemReports = {
      reports: [report("report-1", "Battery door is loose")],
      total: 4,
    };

    render(<AssetProblemReportsCard />);

    expect(screen.getByText(/3 more open issues on this/)).toBeInTheDocument();
    // The link opens the list searched for this asset's exact name.
    expect(screen.getByRole("link", { name: "Issues" })).toHaveAttribute(
      "href",
      "/issues?s=%22ZZ%20Camera%22"
    );
  });

  it("keeps the confirmation, with focus, after the last report is resolved", () => {
    loaderData.openProblemReports = {
      reports: [report("report-1", "Battery door is loose")],
      total: 1,
    };
    const { rerender } = render(<AssetProblemReportsCard />);

    act(() => onChanged("Issue marked resolved."));
    // The page reloads its data: the asset has no open reports left.
    loaderData = {
      ...loaderData,
      openProblemReports: { reports: [], total: 0 },
    };
    rerender(<AssetProblemReportsCard />);

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Issue marked resolved.");
    expect(status).toHaveFocus();
    expect(screen.queryByText("Battery door is loose")).not.toBeInTheDocument();
  });

  it("does not carry the confirmation over to another asset", () => {
    loaderData.openProblemReports = {
      reports: [report("report-1", "Battery door is loose")],
      total: 1,
    };
    const { rerender } = render(<AssetProblemReportsCard />);
    act(() => onChanged("Issue marked resolved."));

    // The member moves on to an asset with no open reports.
    loaderData = {
      asset: { id: "asset-2", title: "ZZ Tripod" },
      openProblemReports: { reports: [], total: 0 },
    };
    rerender(<AssetProblemReportsCard />);

    expect(
      screen.queryByText("Issue marked resolved.")
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Open issues/)).not.toBeInTheDocument();
  });

  it("keeps the refusal on screen when the refused report is gone", () => {
    loaderData.openProblemReports = {
      reports: [report("report-1", "Battery door is loose")],
      total: 1,
    };
    const { rerender } = render(<AssetProblemReportsCard />);

    act(() => onRefused("This issue no longer exists."));
    // The reload after the refusal: the report was deleted elsewhere.
    loaderData = {
      ...loaderData,
      openProblemReports: { reports: [], total: 0 },
    };
    rerender(<AssetProblemReportsCard />);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("This issue no longer exists.");
    expect(alert).toHaveFocus();
  });
});
