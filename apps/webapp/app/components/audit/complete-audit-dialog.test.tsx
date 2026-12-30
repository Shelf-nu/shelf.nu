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
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { summarizeAudit } from "~/modules/audit/quantity";
import { RESULT_UPDATING_REASON } from "./audit-count-flow";
import CompleteAuditDialog, {
  CompleteAuditDialogWithRefresh,
} from "./complete-audit-dialog";

// why: the notice reads the route's action data and the dialog its submission
// state, which only exist inside a mounted data router. `Form` is reduced to a
// plain form for the same reason.
const mockActionData = vi.fn();
// why: the header dialog reads the saved result again through the router's
// revalidation, a network round trip; each case settles it by hand.
const mockRevalidate = vi.fn<() => Promise<void>>();

vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return {
    ...actual,
    useActionData: () => mockActionData(),
    useNavigation: () => ({ state: "idle" }),
    useRevalidator: () => ({ revalidate: mockRevalidate, state: "idle" }),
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

  /** A saved result read before any scan: everything still to be found. */
  const BEFORE_THE_SCANS = summarizeAudit({
    isAuditCompleted: true,
    lines: { expected: 10, found: 0, missing: 10, unexpected: 0 },
    rows: [],
  });

  /**
   * Opens the dialog, then gives it `props`: completion is held while it is
   * open (the scanner opens it, then holds it for the read), and a held
   * trigger cannot be clicked.
   */
  function openThenRender(
    props: Partial<ComponentProps<typeof CompleteAuditDialog>>
  ) {
    const { rerender } = render(
      <CompleteAuditDialog auditName="ZZ Test Audit" result={RESULT} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));
    rerender(
      <CompleteAuditDialog
        auditName="ZZ Test Audit"
        result={RESULT}
        {...props}
      />
    );
    return screen.getByRole("alertdialog");
  }

  it("shows no figures from before the scans while it reads the result again", () => {
    mockActionData.mockReturnValue(undefined);
    const dialog = openThenRender({
      result: BEFORE_THE_SCANS,
      isResultUpdating: true,
      disabled: true,
      disabledReason: RESULT_UPDATING_REASON,
    });

    expect(dialog).not.toHaveTextContent("No assets were scanned");
    expect(dialog).not.toHaveTextContent("Audit Summary");
    expect(screen.getByRole("status")).toHaveTextContent(
      RESULT_UPDATING_REASON
    );
    // Said once, in place of the figures, not again as an alert.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the figures once the read is back", () => {
    mockActionData.mockReturnValue(undefined);
    const dialog = openThenRender({ result: BEFORE_THE_SCANS });

    expect(dialog).toHaveTextContent("No assets were scanned");
    expect(dialog).toHaveTextContent("Audit Summary");
    expect(screen.queryByRole("status")).toBeNull();
  });

  /**
   * Opens the dialog on an audit shared by several assignees and expecting 40
   * assets, `found` of them found.
   */
  function openWith(
    found: number,
    assigneesWithoutScans: string[],
    { isShared = true } = {}
  ) {
    mockActionData.mockReturnValue(undefined);
    render(
      <CompleteAuditDialog
        auditName="ZZ Test Audit"
        result={summarizeAudit({
          isAuditCompleted: true,
          lines: { expected: 40, found, missing: 40 - found, unexpected: 0 },
          rows: [],
        })}
        isShared={isShared}
        assigneesWithoutScans={assigneesWithoutScans}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));
    return screen.getByRole("alertdialog");
  }

  it("says how many expected assets have no scan and who has none recorded", () => {
    const dialog = openWith(28, ["ZZ Ann", "ZZ Bo"]);

    expect(dialog).toHaveTextContent(
      "12 of 40 expected assets have no recorded scan yet. Completing now marks them as missing."
    );
    // Only an asset's first scan is recorded, so the names prove no idleness.
    expect(dialog).toHaveTextContent(
      "No scans recorded for ZZ Ann, ZZ Bo. Only the first scan of each asset is recorded, so they may have scanned or counted too."
    );
  });

  it("says so for a single asset, and names nobody when everyone has a scan", () => {
    const dialog = openWith(39, []);

    expect(dialog).toHaveTextContent(
      "1 of 40 expected assets has no recorded scan yet. Completing now marks it as missing."
    );
    expect(dialog).not.toHaveTextContent("No scans recorded for");
  });

  it("adds nothing on an audit with one assignee or none", () => {
    const dialog = openWith(28, [], { isShared: false });

    // The summary already says how many are missing.
    expect(dialog).toHaveTextContent("Missing:12");
    expect(dialog).not.toHaveTextContent("no recorded scan");
  });

  it("shows no warning when every asset has a scan and everyone recorded one", () => {
    const dialog = openWith(40, []);

    expect(dialog).toHaveTextContent("Audit Summary");
    expect(dialog).not.toHaveTextContent("recorded");
  });

  it("does not list the assignees when nobody scanned anything", () => {
    const dialog = openWith(0, ["ZZ Ann", "ZZ Bo"]);

    expect(dialog).toHaveTextContent(
      "No assets were scanned. Completing now marks all 40 expected assets as missing."
    );
    expect(dialog).not.toHaveTextContent("ZZ Ann");
  });

  it("keeps a different reason that holds completion while it reads", () => {
    mockActionData.mockReturnValue(undefined);
    openThenRender({
      isResultUpdating: true,
      disabled: true,
      disabledReason:
        "Saving 1 scan. You can complete the audit once it is saved.",
    });

    expect(screen.getByRole("alert")).toHaveTextContent("Saving 1 scan.");
  });
});

describe("CompleteAuditDialogWithRefresh", () => {
  it("reads the saved result again when it opens and waits for it", async () => {
    mockActionData.mockReturnValue(undefined);
    let settle: () => void = () => {};
    mockRevalidate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        })
    );
    render(
      <CompleteAuditDialogWithRefresh
        auditName="ZZ Test Audit"
        result={RESULT}
        isShared
        assigneesWithoutScans={["ZZ Ann"]}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));

    expect(mockRevalidate).toHaveBeenCalledTimes(1);
    // The names wait for the read too: a scan may just have been recorded.
    expect(screen.getByRole("alertdialog")).not.toHaveTextContent("ZZ Ann");
    expect(screen.getByRole("alertdialog")).not.toHaveTextContent(
      "Audit Summary"
    );
    const submit = [
      ...screen.getByRole("alertdialog").querySelectorAll("button"),
    ].find((button) => button.getAttribute("type") === "submit");
    expect(submit?.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      settle();
      await Promise.resolve();
    });

    expect(screen.getByRole("alertdialog")).toHaveTextContent("Audit Summary");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("ZZ Ann");
    expect(screen.queryByRole("status")).toBeNull();
  });
});
