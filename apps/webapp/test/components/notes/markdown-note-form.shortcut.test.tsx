/**
 * Cmd/Ctrl+Enter in `MarkdownNoteForm`, on a real fetcher and the real
 * editor: however fast it is pressed twice, one note is saved, and the
 * shortcut works again for the next note.
 *
 * @see {@link file://../../../app/components/notes/markdown-note-form.tsx}
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { atom, createStore, Provider } from "jotai";
import type { EditorView } from "prosemirror-view";
import { createRoutesStub, data, useFetcher } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { MarkdownNoteForm } from "~/components/notes/markdown-note-form";

const wait = (ms: number) =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Opens the form with a note typed in; `save` answers each save. */
async function openWithNote(save: () => unknown) {
  const editing = atom(true);
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: function Page() {
        const fetcher = useFetcher({ key: "note" });
        return (
          <MarkdownNoteForm
            fetcher={fetcher as never}
            editingAtom={editing}
            action="/note"
            formId="ShortcutNote"
          />
        );
      },
    },
    { path: "/note", action: save },
  ]);
  render(
    <Provider store={createStore()}>
      <Stub initialEntries={["/"]} />
    </Provider>
  );
  const box: HTMLElement & { __editorView?: EditorView } =
    await screen.findByTestId("editor-v2-content");
  await waitFor(() => expect(box.__editorView).toBeTruthy());
  const editor = box.__editorView as EditorView;
  act(() => editor.dispatch(editor.state.tr.insertText("hello there")));
  await waitFor(() =>
    expect(
      screen.getByTestId<HTMLTextAreaElement>("editor-v2-input").value
    ).toContain("hello there")
  );
  return () =>
    editor.dom.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
}

describe("MarkdownNoteForm, Cmd/Ctrl+Enter", () => {
  it.each([[null], [0], [20], [60]])(
    "saves one note when pressed twice, %s ms apart",
    async (gap) => {
      const save = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { success: true };
      });
      const press = await openWithNote(save);

      if (gap === null) {
        act(() => {
          press();
          press();
        });
      } else {
        act(() => void press());
        await wait(gap);
        act(() => void press());
      }
      await wait(300);

      expect(save).toHaveBeenCalledTimes(1);
    }
  );

  it("saves again after a refusal", async () => {
    const save = vi.fn(() =>
      data({ error: { message: "Not saved." } }, { status: 400 })
    );
    const press = await openWithNote(save);

    act(() => void press());
    expect(await screen.findByText("Not saved.")).toBeInTheDocument();
    act(() => void press());

    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  });
});
