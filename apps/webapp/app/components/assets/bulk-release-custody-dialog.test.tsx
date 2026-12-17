/**
 * The assets index's bulk release custody dialog warns about the
 * quantity-tracked assets the server will skip, under "select all" too. The
 * route expands "select all" to every asset the filters match, so the rows in
 * memory are only one page of what is released.
 *
 * @see {@link file://./bulk-release-custody-dialog.tsx}
 */
import type { PropsWithChildren } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Provider, createStore } from "jotai";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { bulkDialogAtom } from "~/atoms/bulk-update-dialog";
import { selectedBulkItemsAtom } from "~/atoms/list";
import type { ListItemData } from "~/components/list/list-item";
import { ALL_SELECTED_KEY } from "~/utils/list";
import BulkReleaseCustodyDialog from "./bulk-release-custody-dialog";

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

/** Opens the dialog on `selection`, as the assets index does. */
async function openDialog(selection: ListItemData[]) {
  const store = createStore();
  const Stub = createRoutesStub([
    {
      path: "/assets",
      Component: () => (
        <Provider store={store}>
          <span>route rendered</span>
          <BulkReleaseCustodyDialog />
        </Provider>
      ),
    },
  ]);
  render(<Stub initialEntries={["/assets"]} />);
  await screen.findByText("route rendered");
  await waitFor(() => {
    act(() => {
      store.set(bulkDialogAtom, (prev) => ({
        ...prev,
        "release-custody": true,
      }));
      store.set(selectedBulkItemsAtom, selection);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
}

/** An index row of the given type. */
function row(
  id: string,
  type: "INDIVIDUAL" | "QUANTITY_TRACKED" = "INDIVIDUAL"
): ListItemData {
  return { id, type } as ListItemData;
}

/** The select-all marker the index puts in the selection. */
const allSelected = { id: ALL_SELECTED_KEY } as ListItemData;

describe("BulkReleaseCustodyDialog", () => {
  it("counts the quantity-tracked assets in a hand-picked selection", async () => {
    await openDialog([row("a-1"), row("p-1", "QUANTITY_TRACKED")]);

    expect(
      screen.getByText(
        "1 quantity-tracked asset(s) in your selection will be skipped. Quantity-tracked assets must have custody released individually."
      )
    ).toBeInTheDocument();
  });

  it("says nothing for a hand-picked selection with no quantity-tracked asset", async () => {
    await openDialog([row("a-1"), row("a-2")]);

    expect(screen.queryByText(/will be skipped/)).not.toBeInTheDocument();
  });

  it("warns under select all even when the loaded page holds no quantity-tracked asset", async () => {
    await openDialog([allSelected, row("a-1"), row("a-2")]);

    expect(
      screen.getByText(
        "Any quantity-tracked assets in your selection will be skipped. Quantity-tracked assets must have custody released individually."
      )
    ).toBeInTheDocument();
  });

  it("gives the page's count as a floor under select all", async () => {
    await openDialog([allSelected, row("a-1"), row("p-1", "QUANTITY_TRACKED")]);

    expect(
      screen.getByText(
        "Quantity-tracked assets in your selection will be skipped (1 on this page, and any on others). Quantity-tracked assets must have custody released individually."
      )
    ).toBeInTheDocument();
  });
});
