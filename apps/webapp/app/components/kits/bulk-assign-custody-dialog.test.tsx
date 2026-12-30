/**
 * The kits index's bulk custody dialog says what it does. It makes no claim
 * about availability: a kit can read Available while a booking has some of its
 * units out, and the server then refuses it.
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

describe("BulkAssignCustodyDialog (kits)", () => {
  it("says what it does and nothing about availability", async () => {
    await openDialog([{ id: "k-1", status: "AVAILABLE" } as ListItemData]);

    expect(
      screen.getByText(
        "You're about to assign custody to one of your team members."
      )
    ).toBeInTheDocument();
  });
});
