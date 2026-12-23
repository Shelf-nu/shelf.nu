/**
 * The kits index's bulk custody dialog calls the selected kits available only
 * when they are: a kit holding an out-of-service asset, or one with units in
 * use, is not, and the server may refuse it.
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
import BulkAssignCustodyDialog from "./bulk-assign-custody-dialog";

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

/** Opens the dialog on `selection`, as the kits index does. */
async function openDialog(selection: ListItemData[]) {
  const store = createStore();
  const Stub = createRoutesStub([
    {
      path: "/kits",
      Component: () => (
        <Provider store={store}>
          <span>route rendered</span>
          <BulkAssignCustodyDialog />
        </Provider>
      ),
      loader: () => ({ currentUserTeamMember: null }),
    },
  ]);
  render(<Stub initialEntries={["/kits"]} />);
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

/**
 * An available kits index row holding one member, in service unless given a
 * date and available unless given a status.
 */
function kit(
  id: string,
  outOfServiceAt: string | null = null,
  memberStatus = "AVAILABLE"
): ListItemData {
  return {
    id,
    status: "AVAILABLE",
    assetKits: [
      {
        asset: {
          id: `${id}-member`,
          title: "Lens",
          archivedAt: null,
          outOfServiceAt,
          availableToBook: true,
          status: memberStatus,
        },
      },
    ],
  } as ListItemData;
}

describe("BulkAssignCustodyDialog (kits)", () => {
  it("calls in-service kits available", async () => {
    await openDialog([kit("k-1"), kit("k-2")]);

    expect(
      screen.getByText(
        "These kits are currently available. You're about to assign custody to one of your team members."
      )
    ).toBeInTheDocument();
  });

  it("does not call kits available when one holds an out-of-service asset", async () => {
    await openDialog([kit("k-1"), kit("k-2", "2026-11-30T09:00:00.000Z")]);

    expect(
      screen.getByText(
        "You're about to assign custody to one of your team members."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/currently available/)).not.toBeInTheDocument();
  });

  it("does not call a kit available when units of a member are in use", async () => {
    await openDialog([kit("k-1"), kit("k-2", null, "CHECKED_OUT")]);

    expect(
      screen.getByText(
        "You're about to assign custody to one of your team members."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/currently available/)).not.toBeInTheDocument();
  });
});
