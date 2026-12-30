/**
 * The audit page's header: the Complete Audit button, or the sentence that
 * says who completes the audit in its place. An assignee is never left with a
 * missing button and no reason.
 *
 * @see {@link file://../../../app/routes/_layout+/audits.$auditId.tsx}
 * @see {@link file://../../../app/modules/audit/completion-policy.ts}
 */
import { render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { SHARED_AUDIT_COMPLETION_MESSAGE } from "~/modules/audit/completion-policy";
import { summarizeAudit } from "~/modules/audit/quantity";
import AuditDetailsPage from "~/routes/_layout+/audits.$auditId";

// why: the actions menu reads more of the page's data and of the app layout;
// it is not under test
vi.mock("~/components/audit/actions-dropdown", () => ({
  ActionsDropdown: () => null,
}));

/** Renders the page of an audit "me" is assigned to. */
async function renderPage({
  canComplete,
  status = "ACTIVE",
}: {
  canComplete: boolean;
  status?: string;
}) {
  const Stub = createRoutesStub([
    {
      path: "/audits/audit-1",
      Component: AuditDetailsPage,
      loader: () => ({
        header: { title: "ZZ Test Audit" },
        session: {
          id: "audit-1",
          name: "ZZ Test Audit",
          description: null,
          status,
          createdById: "someone-else",
          assignments: [{ userId: "me" }, { userId: "someone-else" }],
        },
        canSeeAllAudits: false,
        canManageOthersAudits: false,
        hasScans: true,
        canComplete,
        isShared: true,
        assigneesWithoutScans: [],
        auditResult: summarizeAudit({
          isAuditCompleted: false,
          lines: { expected: 2, found: 1, missing: 1, unexpected: 0 },
          rows: [],
        }),
        userId: "me",
        teamMembers: [],
      }),
    },
  ]);
  render(<Stub initialEntries={["/audits/audit-1"]} />);
  await screen.findByRole("heading", { name: "ZZ Test Audit" });
}

// The header renders its buttons twice: one row for phones, one for desktop.
const completeButtons = () =>
  screen.queryAllByRole("button", { name: "Complete Audit" });
const scanLinks = () =>
  screen.queryAllByRole("link", { name: "Continue scanning" });

describe("the audit page's Complete Audit button", () => {
  it("is offered to someone who may complete the audit", async () => {
    await renderPage({ canComplete: true });

    expect(completeButtons()).toHaveLength(2);
    expect(screen.queryByText(SHARED_AUDIT_COMPLETION_MESSAGE)).toBeNull();
  });

  it("gives way to who completes the audit, and scanning stays", async () => {
    await renderPage({ canComplete: false });

    expect(completeButtons()).toHaveLength(0);
    expect(scanLinks()).toHaveLength(2);
    expect(screen.getByText(SHARED_AUDIT_COMPLETION_MESSAGE)).toBeVisible();
  });

  it("a completed audit shows neither", async () => {
    await renderPage({ canComplete: false, status: "COMPLETED" });

    expect(completeButtons()).toHaveLength(0);
    expect(screen.queryByText(SHARED_AUDIT_COMPLETION_MESSAGE)).toBeNull();
  });
});
