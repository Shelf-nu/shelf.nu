/**
 * Bulk form validation belongs to one opening. Exercises real Zorm validation,
 * the shared dialog and its close controls with a local form owner.
 */
import { forwardRef } from "react";
import type { ComponentProps } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { useZorm } from "react-zorm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { openBulkDialogAtom } from "~/atoms/bulk-update-dialog";
import { selectedBulkItemsAtom } from "~/atoms/list";
import { BulkDialogSession } from "./bulk-dialog-session";
import { BulkUpdateDialogContent } from "./bulk-update-dialog";

const transport = vi.hoisted(() => ({
  data: undefined as { success: boolean } | undefined,
  onSuccess: vi.fn(),
}));

// why: validation is real; server replies are controlled to test completion
// after closing without sending a network request.
vi.mock("~/hooks/use-fetcher-with-reset", () => {
  const Form = forwardRef<HTMLFormElement, ComponentProps<"form">>(
    function Form(props, ref) {
      return <form {...props} ref={ref} />;
    }
  );
  return {
    default: () => ({
      state: "idle",
      data: transport.data,
      reset: vi.fn(),
      Form,
    }),
  };
});

// why: the shared form forwards URL filters, which need no router here.
vi.mock("~/hooks/search-params", () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

const schema = z.object({ model: z.string().min(1, "Please select a model") });

/** Keeps validation in the parent of the dialog, like the production forms. */
function FormOwner() {
  const zo = useZorm("session-test", schema);
  return (
    <BulkUpdateDialogContent
      type="asset-model"
      arrayFieldId="assetIds"
      ref={zo.ref}
      onSuccess={transport.onSuccess}
    >
      {({ handleCloseDialog }) => (
        <>
          <label>
            Model
            <input name="model" />
          </label>
          {zo.errors.model()?.message ? (
            <p role="alert">{zo.errors.model()?.message}</p>
          ) : null}
          <button type="button" onClick={handleCloseDialog}>
            Cancel
          </button>
          <button type="submit">Confirm</button>
        </>
      )}
    </BulkUpdateDialogContent>
  );
}

/** Mounts a persistent form owner and opens it through the real dialog atom. */
async function setup() {
  const store = createStore();
  render(
    <Provider store={store}>
      <BulkDialogSession type="asset-model">
        <FormOwner />
      </BulkDialogSession>
    </Provider>
  );
  const open = () => act(() => store.set(openBulkDialogAtom, "asset-model"));
  await open();
  return { store, open };
}

describe("bulk dialog form sessions", () => {
  beforeEach(() => {
    transport.data = undefined;
    transport.onSuccess.mockClear();
  });
  it.each(["Cancel", "Close dialog", "Escape"])(
    "clears validation after closing with %s and reopening",
    async (close) => {
      const { open } = await setup();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Please select a model"
      );
      if (close === "Escape") fireEvent.keyDown(window, { key: "Escape" });
      else fireEvent.click(screen.getByRole("button", { name: close }));
      expect(
        screen.queryByRole("button", { name: "Confirm" })
      ).not.toBeInTheDocument();
      await open();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      // Changing an untouched fresh form must not validate the previous submit.
      fireEvent.change(screen.getByLabelText("Model"), {
        target: { value: "" },
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Please select a model"
      );
    }
  );

  it("keeps the form's input and validation across updates while open", async () => {
    const { store } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    act(() => store.set(selectedBulkItemsAtom, []));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Please select a model"
    );
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "Camera" },
    });
    act(() => store.set(selectedBulkItemsAtom, []));
    expect(screen.getByLabelText("Model")).toHaveValue("Camera");
  });

  it("still handles a response that arrives after closing", async () => {
    const { store } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    transport.data = { success: true };
    act(() => {
      // The form's fetcher normally causes this update when its reply lands.
      store.set(selectedBulkItemsAtom, []);
    });
    expect(transport.onSuccess).toHaveBeenCalledOnce();
  });
});
