/**
 * Tests for the notice the complete-audit dialog shows when a completion got
 * no answer.
 *
 * The dialog opens on top of the audit scanner's drawer, whose own notice is
 * then behind the overlay. The dialog has to carry it, or the operator can
 * confirm a second time without being told to check first.
 *
 * @see {@link file://./complete-audit-dialog.tsx}
 */
import type { ComponentProps } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { summarizeAudit } from "~/modules/audit/quantity";
import CompleteAuditDialog from "./complete-audit-dialog";

// why: the notice reads the route's action data and the dialog its submission
// state, which only exist inside a mounted data router. `Form` is reduced to a
// plain form for the same reason.
const mockActionData = vi.fn();

vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return {
    ...actual,
    useActionData: () => mockActionData(),
    useNavigation: () => ({ state: "idle" }),
    Form: ({ children, ...props }: ComponentProps<"form">) => (
      <form {...props}>{children}</form>
    ),
  };
});

// why: the photo picker uploads through fetchers and object URLs, neither of
// which this test exercises.
vi.mock("~/components/audit/audit-image-upload-box", () => ({
  AuditImageUploadSection: () => null,
}));

const RESULT = summarizeAudit({
  isAuditCompleted: true,
  lines: { expected: 3, found: 2, missing: 1, unexpected: 0 },
  rows: [],
});

function openDialog() {
  render(<CompleteAuditDialog auditName="ZZ Test Audit" result={RESULT} />);
  fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));
  return screen.getByRole("alertdialog");
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("CompleteAuditDialog", () => {
  it("shows the save-not-confirmed notice inside the dialog", () => {
    mockActionData.mockReturnValue({
      scanSubmitFailure: { kind: "timeout", status: 524 },
    });

    const dialog = openDialog();

    const alert = screen.getByRole("alert");
    expect(dialog).toContainElement(alert);
    expect(alert.textContent).toContain("The save took too long to answer.");
  });

  it("shows no notice when the last completion had an answer", () => {
    mockActionData.mockReturnValue(undefined);

    openDialog();

    expect(screen.queryByRole("alert")).toBeNull();
  });

  /**
   * The scan route's client action reads the intent from the URL, so it does
   * not have to parse the photos in the multipart body to find it.
   */
  it("puts the intent in the form's action URL for the audit scanner", () => {
    mockActionData.mockReturnValue(undefined);
    render(
      <CompleteAuditDialog
        auditName="ZZ Test Audit"
        result={RESULT}
        intentInActionUrl
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));

    const form = screen.getByRole("alertdialog").querySelector("form");
    expect(form?.getAttribute("action")).toBe("?intent=complete-audit");
  });

  /**
   * A search-only action resolves against the page the form is on. On the
   * audit page that is whichever tab is open, and not every tab has an action
   * that can complete the audit. Left off, the form keeps the default action:
   * the route that renders it.
   */
  it("keeps the default form action everywhere else", () => {
    mockActionData.mockReturnValue(undefined);

    const dialog = openDialog();

    expect(dialog.querySelector("form")?.hasAttribute("action")).toBe(false);
  });

  it("reads a pool not scanned yet as short, as completing will record it", () => {
    mockActionData.mockReturnValue(undefined);
    render(
      <CompleteAuditDialog
        auditName="ZZ Test Audit"
        result={summarizeAudit({
          isAuditCompleted: true,
          lines: { expected: 1, found: 0, missing: 1, unexpected: 0 },
          rows: [
            {
              expected: true,
              status: "PENDING",
              expectedQuantity: 2,
              foundQuantity: null,
            },
          ],
        })}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));

    expect(screen.getByRole("alertdialog").textContent).toContain(
      "Units: 0 of 2 found, 2 short."
    );
  });

  it("tells its owner when it opens, so the scanner can refresh the result", () => {
    mockActionData.mockReturnValue(undefined);
    // why: the scanner's refresh is a router call; a spy shows the dialog
    // reports opening, and nothing before it.
    const onOpenChange = vi.fn();
    render(
      <CompleteAuditDialog
        auditName="ZZ Test Audit"
        result={RESULT}
        onOpenChange={onOpenChange}
      />
    );
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));

    expect(onOpenChange).toHaveBeenCalledWith(true);

    // Closing with the header's X reports it too.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("holds its trigger with the reason when completion is disabled", () => {
    mockActionData.mockReturnValue(undefined);
    render(
      <CompleteAuditDialog
        auditName="ZZ Test Audit"
        result={RESULT}
        disabled
        disabledReason="Saving 1 scan. You can complete the audit once it is saved."
      />
    );

    const trigger = screen.getByRole("button", { name: "Complete Audit" });
    // The reason is on the trigger itself, not only inside the open dialog.
    expect(trigger.getAttribute("aria-disabled")).toBe("true");
    const reasonId = trigger.getAttribute("aria-describedby");
    expect(reasonId).toBeTruthy();
    expect(document.getElementById(reasonId!)?.textContent).toBe(
      "Saving 1 scan. You can complete the audit once it is saved."
    );
    // And it does not open the dialog.
    fireEvent.click(trigger);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  /**
   * The drawer can disable completion while the dialog is already open (a
   * scan removal was refused, so the list is stale). The open dialog's own
   * submit must follow, or the operator confirms the stale summary.
   */
  it("disables its submit when completion is disabled while it is open", () => {
    mockActionData.mockReturnValue(undefined);
    const { rerender } = render(
      <CompleteAuditDialog auditName="ZZ Test Audit" result={RESULT} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));
    const dialog = screen.getByRole("alertdialog");
    const submit = () =>
      [...dialog.querySelectorAll("button")].find(
        (button) => button.getAttribute("type") === "submit"
      );
    expect(submit()?.hasAttribute("disabled")).toBe(false);

    rerender(
      <CompleteAuditDialog
        auditName="ZZ Test Audit"
        result={RESULT}
        disabled
        disabledReason="Reload to see the audit as it is."
      />
    );

    expect(submit()?.hasAttribute("disabled")).toBe(true);
    // The reason shows inside the dialog, not only behind its overlay.
    expect(dialog.textContent).toContain("Reload to see the audit as it is.");
  });
});
