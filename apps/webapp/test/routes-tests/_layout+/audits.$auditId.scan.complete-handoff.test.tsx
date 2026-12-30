/**
 * What the audit scanner hands its drawer from the audit layout's loader:
 * whether the caller may complete the audit, whether it is shared, and who has
 * no recorded scan. Without it the drawer would offer Complete Audit to a
 * member the server refuses.
 *
 * The page and the drawer are both real; only the layout's data is given.
 *
 * @see {@link file://../../../app/routes/_layout+/audits.$auditId.scan.tsx}
 * @see {@link file://../../../app/components/audit/audit-drawer.tsx}
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { Outlet, createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SHARED_AUDIT_COMPLETION_MESSAGE } from "~/modules/audit/completion-policy";
import { summarizeAudit } from "~/modules/audit/quantity";
import AuditScanPage from "~/routes/_layout+/audits.$auditId.scan";

// why: the route module imports the real Prisma client; its loader is not run
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the scanner opens the camera, which the test browser does not have
vi.mock("~/components/scanner/code-scanner", () => ({
  CodeScanner: () => null,
  useGlobalModeViaObserver: () => "scanner",
}));

// why: the sidebars read the app shell's provider and layout data
vi.mock("~/components/layout/sidebar/sidebar", () => ({
  useSidebar: () => ({ state: "expanded" }),
}));
vi.mock("~/components/layout/contextual-sidebar", () => ({
  default: () => null,
}));

// why: the page's title bar reads the app shell; it is not under test
vi.mock("~/components/layout/header", () => ({ default: () => null }));

// why: the photo picker uploads through fetchers and object URLs, neither of
// which this test exercises
vi.mock("~/components/audit/audit-image-upload-box", () => ({
  AuditImageUploadSection: () => null,
}));

/** Opens the scanner under an audit layout whose loader returned `layout`. */
async function renderScanner(layout: {
  canComplete: boolean;
  isShared: boolean;
  assigneesWithoutScans: string[];
}) {
  const Stub = createRoutesStub([
    {
      // The id the scan page reads the layout's data by.
      id: "routes/_layout+/audits.$auditId",
      path: "/audits/:auditId",
      Component: Outlet,
      loader: () => ({
        ...layout,
        auditResult: summarizeAudit({
          isAuditCompleted: false,
          lines: { expected: 3, found: 2, missing: 1, unexpected: 0 },
          rows: [],
        }),
      }),
      children: [
        {
          path: "scan",
          Component: AuditScanPage,
          loader: () => ({
            session: {
              id: "audit-1",
              name: "ZZ Test Audit",
              status: "ACTIVE",
              scopeMeta: null,
              expectedAssetCount: 3,
              foundAssetCount: 2,
              missingAssetCount: 1,
              unexpectedAssetCount: 0,
            },
            expectedAssets: [],
            existingScans: [],
          }),
        },
      ],
    },
  ]);
  render(<Stub initialEntries={["/audits/audit-1/scan"]} />);
  await screen.findByRole("link", { name: "Close" });
}

const completeButton = () =>
  screen.queryByRole("button", { name: "Complete Audit" });

describe("the audit scanner's Complete Audit button", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("is not offered to a member the layout says may not complete", async () => {
    await renderScanner({
      canComplete: false,
      isShared: true,
      assigneesWithoutScans: [],
    });

    expect(completeButton()).toBeNull();
    expect(screen.getByText(SHARED_AUDIT_COMPLETION_MESSAGE)).toBeVisible();
  });

  it("opens with the open work the layout names", async () => {
    await renderScanner({
      canComplete: true,
      isShared: true,
      assigneesWithoutScans: ["ZZ Ann"],
    });
    fireEvent.click(completeButton()!);

    const dialog = await screen.findByRole("alertdialog");
    await vi.waitFor(() => {
      expect(dialog).toHaveTextContent(
        "1 of 3 expected assets has no recorded scan yet."
      );
      expect(dialog).toHaveTextContent("No scans recorded for ZZ Ann.");
    });
  });
});
