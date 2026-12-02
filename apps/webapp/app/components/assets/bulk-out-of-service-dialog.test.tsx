/**
 * The bulk out-of-service dialogs post what `/api/assets/bulk-out-of-service`
 * reads: the `intent`, the selection under `assetIds[i]` (the select-all
 * marker included) with the list's `currentSearchParams`, and for taking out
 * one `reason` and `until` for every asset. The route's side of these names is
 * its `BulkOutOfServiceSchema`.
 *
 * @see {@link file://./bulk-out-of-service-dialog.tsx}
 * @see {@link file://../../routes/api+/assets.bulk-out-of-service.ts}
 */
import type { PropsWithChildren } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Provider, createStore, useAtomValue } from "jotai";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { bulkDialogAtom } from "~/atoms/bulk-update-dialog";
import { selectedBulkItemsAtom } from "~/atoms/list";
import type { ListItemData } from "~/components/list/list-item";
import { ALL_SELECTED_KEY } from "~/utils/list";
import BulkOutOfServiceDialog, {
  type BulkOutOfServiceDialogType,
} from "./bulk-out-of-service-dialog";

// why: the form is what is under test, not a submission; a plain form keeps
// the fields readable without a route action behind it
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
// mounted; the dialog only copies the current params into a hidden input
vi.mock("~/hooks/search-params", () => ({
  useSearchParams: () =>
    [new URLSearchParams("status=OUT_OF_SERVICE&s=lens"), vi.fn()] as const,
}));

// why: the real picker formats through the root loader's date prefs, which
// are not mounted; a plain field posting the wire string stands in for it
vi.mock("~/components/shared/date-time-picker", () => ({
  DateTimePicker: ({ name, label }: { name: string; label?: string }) => (
    <input name={name} aria-label={label} />
  ),
}));

/** The index list's hold on the selection: it reads it for as long as it shows. */
function SelectedCount() {
  const selected = useAtomValue(selectedBulkItemsAtom);
  return <span>{selected.length} selected</span>;
}

/**
 * Renders the dialog, opens it on `selection`, and returns its form.
 *
 * The dialog and selection atoms reset themselves when first subscribed, so
 * the seed is repeated until the dialog is on screen. The selection is held
 * by {@link SelectedCount}, as the index list holds it on the page.
 */
async function openDialog(
  type: BulkOutOfServiceDialogType,
  selection: string[]
) {
  const store = createStore();
  const Stub = createRoutesStub([
    {
      path: "/assets",
      Component: () => (
        <Provider store={store}>
          <span>route rendered</span>
          <SelectedCount />
          <BulkOutOfServiceDialog type={type} />
        </Provider>
      ),
      loader: () => ({ totalItems: 3 }),
    },
  ]);
  render(<Stub initialEntries={["/assets"]} />);
  await screen.findByText("route rendered");
  await waitFor(() => {
    act(() => {
      store.set(bulkDialogAtom, (prev) => ({ ...prev, [type]: true }));
      store.set(
        selectedBulkItemsAtom,
        selection.map((id) => ({ id }) as ListItemData)
      );
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  const form = screen.getByRole("dialog").querySelector("form");
  if (!form) throw new Error("The dialog rendered no form");
  return { form, store };
}

describe("bulk out-of-service dialogs", () => {
  it("Take out of service posts one reason and date for a select-all, with the list's filters", async () => {
    const { form } = await openDialog("take-out-of-service", [
      ALL_SELECTED_KEY,
    ]);
    fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), {
      target: { value: "Yearly calibration" },
    });
    fireEvent.change(
      screen.getByRole("textbox", { name: "Expected back (optional)" }),
      { target: { value: "2026-12-20" } }
    );

    expect(form).toHaveAttribute("action", "/api/assets/bulk-out-of-service");
    expect(Object.fromEntries(new FormData(form))).toEqual({
      currentSearchParams: "status=OUT_OF_SERVICE&s=lens",
      "assetIds[0]": ALL_SELECTED_KEY,
      intent: "take-out-of-service",
      reason: "Yearly calibration",
      until: "2026-12-20",
    });
  });

  it("Put back in service says only what it changes", async () => {
    await openDialog("put-back-in-service", ["a-1", "a-2"]);

    expect(
      screen.getByText(
        "Put the selected assets back in service. Their reasons and expected-back dates are cleared. Assets that are archived or not out of service are skipped."
      )
    ).toBeInTheDocument();
  });

  it("Put back in service posts the picked assets and nothing else", async () => {
    const { form } = await openDialog("put-back-in-service", ["a-1", "a-2"]);

    expect(screen.queryByRole("textbox", { name: "Reason" })).toBeNull();
    expect(Object.fromEntries(new FormData(form))).toEqual({
      currentSearchParams: "status=OUT_OF_SERVICE&s=lens",
      "assetIds[0]": "a-1",
      "assetIds[1]": "a-2",
      intent: "put-back-in-service",
    });
  });

  it("opens again without the error an earlier opening was refused with", async () => {
    const type = "take-out-of-service";
    const { form, store } = await openDialog(type, ["a-1"]);
    fireEvent.submit(form);
    expect(
      await screen.findByText("Give a reason of at least 3 characters.")
    ).toBeInTheDocument();

    act(() => {
      store.set(bulkDialogAtom, (prev) => ({ ...prev, [type]: false }));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => {
      store.set(bulkDialogAtom, (prev) => ({ ...prev, [type]: true }));
    });

    expect(screen.getByRole("textbox", { name: "Reason" })).toBeInTheDocument();
    expect(
      screen.queryByText("Give a reason of at least 3 characters.")
    ).toBeNull();
  });
});
