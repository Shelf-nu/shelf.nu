/**
 * The assets index's bulk custody dialog calls the selection available only
 * when it is: a selection holding an out-of-service asset is not, and the
 * server refuses it by name.
 *
 * @see {@link file://./bulk-assign-custody-dialog.tsx}
 */
import type { PropsWithChildren } from "react";
import { OrganizationRoles } from "@prisma/client";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Provider, createStore } from "jotai";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";
import { bulkDialogAtom } from "~/atoms/bulk-update-dialog";
import { selectedBulkItemsAtom } from "~/atoms/list";
import type { ListItemData } from "~/components/list/list-item";
import { ALL_SELECTED_KEY } from "~/utils/list";
import BulkAssignCustodyDialog, {
  selectionKnownAvailable,
} from "./bulk-assign-custody-dialog";

// why: the dialog's text is under test, not a submission; a plain form keeps
// it free of a route action
vi.mock("~/hooks/use-fetcher-with-reset", () => ({
  default: () => ({
    state: "idle" as const,
    data: undefined,
    reset: vi.fn(),
    Form: ({
      children,
      ...props
    }: PropsWithChildren<Record<string, unknown>>) => (
      <form {...props}>{children}</form>
    ),
  }),
}));

// why: the org/cookie-aware wrapper reads the `_layout` loader, which is not
// mounted
vi.mock("~/hooks/search-params", () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()] as const,
}));

// why: the member's custody reach comes from the `_layout` loader; an admin
// assigns to anyone
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => accessFor([OrganizationRoles.ADMIN]),
}));

// why: the team member picker loads its options through its own fetcher
vi.mock("../dynamic-select/dynamic-select", () => ({
  default: () => <div>team member picker</div>,
}));

/** Opens the dialog on `selection`, as the assets index does. */
async function openDialog(selection: ListItemData[]) {
  const store = createStore();
  const Stub = createRoutesStub([
    {
      path: "/assets",
      Component: () => (
        <Provider store={store}>
          <span>route rendered</span>
          <BulkAssignCustodyDialog />
        </Provider>
      ),
      loader: () => ({ currentUserTeamMember: null }),
    },
  ]);
  render(<Stub initialEntries={["/assets"]} />);
  await screen.findByText("route rendered");
  await waitFor(() => {
    act(() => {
      store.set(bulkDialogAtom, (prev) => ({
        ...prev,
        "assign-custody": true,
      }));
      store.set(selectedBulkItemsAtom, selection);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
}

/** An available index row, in service unless given an out-of-service date. */
function row(id: string, outOfServiceAt: string | null = null): ListItemData {
  return {
    id,
    type: "INDIVIDUAL",
    status: "AVAILABLE",
    outOfServiceAt,
  } as ListItemData;
}

describe("BulkAssignCustodyDialog", () => {
  it("calls an in-service selection available", async () => {
    await openDialog([row("a-1"), row("a-2")]);

    expect(
      screen.getByText(
        "These assets are currently available. You're about to assign custody to one of your team members."
      )
    ).toBeInTheDocument();
  });

  it("does not call a selection holding an out-of-service asset available", async () => {
    await openDialog([row("a-1"), row("a-2", "2026-11-30T09:00:00.000Z")]);

    expect(
      screen.getByText(
        "You're about to assign custody to one of your team members."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/currently available/)).not.toBeInTheDocument();
  });

  it("says a quantity-tracked asset in custody is skipped, and does not call it available", async () => {
    await openDialog([
      row("a-1"),
      { ...row("a-2"), type: "QUANTITY_TRACKED", status: "IN_CUSTODY" },
    ]);

    expect(
      screen.getByText(
        "1 quantity-tracked asset(s) in your selection will be skipped. Quantity-tracked assets must be assigned custody individually with a specific quantity."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/currently available/)).not.toBeInTheDocument();
  });
});

describe("selectionKnownAvailable", () => {
  const BROKEN_SINCE = "2026-11-30T09:00:00.000Z";

  it("knows a selection of available, in-service assets is available", () => {
    expect(
      selectionKnownAvailable([
        { id: "a1", status: "AVAILABLE", outOfServiceAt: null },
        { id: "a2", status: "AVAILABLE", outOfServiceAt: null },
      ])
    ).toBe(true);
  });

  it("does not, once one selected asset is out of service", () => {
    expect(
      selectionKnownAvailable([
        { id: "a1", status: "AVAILABLE", outOfServiceAt: null },
        { id: "a2", status: "AVAILABLE", outOfServiceAt: BROKEN_SINCE },
      ])
    ).toBe(false);
  });

  it("does not for a row that carries no out-of-service state", () => {
    expect(selectionKnownAvailable([{ id: "a1", status: "AVAILABLE" }])).toBe(
      false
    );
  });

  it("does not, once one selected asset is in use, also under select all", () => {
    expect(
      selectionKnownAvailable([
        { id: ALL_SELECTED_KEY },
        { id: "a1", status: "AVAILABLE", outOfServiceAt: null },
        { id: "a2", status: "CHECKED_OUT", outOfServiceAt: null },
      ])
    ).toBe(false);
  });

  it("does not for a row that carries no status", () => {
    expect(selectionKnownAvailable([{ id: "a1", outOfServiceAt: null }])).toBe(
      false
    );
  });

  it("skips the select-all marker, which is not an asset", () => {
    expect(
      selectionKnownAvailable([
        { id: ALL_SELECTED_KEY },
        { id: "a1", status: "AVAILABLE", outOfServiceAt: null },
      ])
    ).toBe(true);
    expect(
      selectionKnownAvailable([
        { id: ALL_SELECTED_KEY },
        { id: "a2", status: "AVAILABLE", outOfServiceAt: BROKEN_SINCE },
      ])
    ).toBe(false);
  });
});
