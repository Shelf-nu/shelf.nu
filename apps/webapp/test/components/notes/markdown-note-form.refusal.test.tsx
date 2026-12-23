/**
 * Tests for a refused comment in `MarkdownNoteForm`.
 *
 * Refused by the server, with or without mentions: the editor stays open
 * with the author's text and the server's message, and closes only once the
 * note is saved. "The author's text" is checked in the editor itself: the
 * text is typed into the ProseMirror document, and the same editor must
 * still hold it after the refusal. With mentions the picker also loads its list again. Refused
 * by the form's own check: the editor stays open and editable with the error,
 * and Save and Cancel work.
 *
 * @see {@link file://../../../app/components/notes/markdown-note-form.tsx}
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { atom, createStore, Provider } from "jotai";
import type { EditorView } from "prosemirror-view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MENTION_CANDIDATES_FIXTURE } from "@helpers/mention-candidates-fixture";
import { clearMentionCandidateCache } from "~/components/editor-v2/hooks/use-mention-menu";
import { pickedMentionNamesAtom } from "~/atoms/mention-names";
import { MarkdownNoteForm } from "~/components/notes/markdown-note-form";

// why: the form reads the page navigation through `useDisabled`, and no data
// router is mounted here; the fetcher handed to the form drives its state
vi.mock("react-router", async () => ({
  ...(await vi.importActual<typeof import("react-router")>("react-router")),
  useNavigation: () => ({ state: "idle" }),
}));

const API = "/api/bookings/b-1/mention-candidates";

/**
 * The fetcher's form. One component for every fetcher state, as a real
 * fetcher's is: a new component per state would remount the editor on each
 * answer and hand the test an empty one.
 */
const FetcherForm = ({ children, ...props }: { children: React.ReactNode }) => (
  <form {...props}>{children}</form>
);

/** A fetcher in a given state, holding a given answer. */
const fetcherIn = (state: "idle" | "submitting", data?: unknown) =>
  ({
    Form: FetcherForm,
    state,
    data,
    submit: vi.fn(),
  }) as never;

/** The mounted editor's ProseMirror view, which the editor hangs on its box. */
async function editorView(): Promise<EditorView> {
  const box: HTMLElement & { __editorView?: EditorView } =
    await screen.findByTestId("editor-v2-content");
  await waitFor(() => expect(box.__editorView).toBeTruthy());
  if (!box.__editorView) throw new Error("The editor has no view");
  return box.__editorView;
}

/** What the form would submit: the hidden field the editor keeps in step. */
const submittedText = () =>
  screen.getByTestId<HTMLTextAreaElement>("editor-v2-input").value;

/**
 * Types into the editor's document, as the author does, and waits for the
 * form's submitted field to follow.
 *
 * @returns The editor the text went into
 */
async function typeInEditor(text: string): Promise<EditorView> {
  const view = await editorView();
  act(() => {
    view.dispatch(view.state.tr.insertText(text));
  });
  await waitFor(() => expect(submittedText()).toContain(text));
  return view;
}

/** Expects the same editor to be mounted still, holding the author's text. */
async function expectDraftKept(view: EditorView, text: string) {
  expect(await editorView()).toBe(view);
  expect(view.state.doc.textContent).toBe(text);
  expect(submittedText()).toContain(text);
}

const fetchMock = vi.fn();

beforeEach(() => {
  clearMentionCandidateCache();
  // why: the picker reads its people over the network
  fetchMock
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ error: null, ...MENTION_CANDIDATES_FIXTURE }),
          { status: 200 }
        )
      )
    );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MarkdownNoteForm with mentions, when the server refuses", () => {
  /** The form, opened, with mentions on, and a way to change its fetcher. */
  function renderOpenForm() {
    const editing = atom(true);
    const store = createStore();
    const view = (fetcher: never) => (
      <Provider store={store}>
        <MarkdownNoteForm
          fetcher={fetcher}
          editingAtom={editing}
          action="/bookings/b-1/activity"
          formId="RefusedNote"
          mentionsApi={API}
        />
      </Provider>
    );
    const utils = render(view(fetcherIn("idle")));
    return {
      ...utils,
      store,
      answer: (fetcher: never) => utils.rerender(view(fetcher)),
      isOpen: () => screen.queryByTestId("editor-v2-content") !== null,
    };
  }

  it("keeps the editor open with the server's message and loads the list again", async () => {
    const { answer, isOpen } = renderOpenForm();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const view = await typeInEditor("Ask Sam about the lens");

    answer(fetcherIn("submitting"));
    expect(isOpen()).toBe(true);
    await expectDraftKept(view, "Ask Sam about the lens");
    await act(async () => {
      answer(
        fetcherIn("idle", {
          error: {
            message:
              "Sam Example can no longer be mentioned here. Remove the mention and send again.",
          },
        })
      );
    });

    expect(isOpen()).toBe(true);
    await expectDraftKept(view, "Ask Sam about the lens");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Sam Example can no longer be mentioned here."
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("steps the editor aside while the comment is sending, then brings it back on a refusal", async () => {
    const { answer } = renderOpenForm();
    const view = await typeInEditor("Ask Sam about the lens");
    /** The editor's box: hidden by class while sending, still mounted. */
    const editorBox = () => screen.getByTestId("note-editor-box");

    answer(fetcherIn("submitting"));
    // The notes list shows the comment being sent; the form must not show
    // the same text a second time.
    expect(editorBox()).toHaveClass("hidden");
    expect(screen.getByLabelText("Sending your note")).toBeDisabled();
    await act(async () => {
      answer(fetcherIn("idle", { error: { message: "Too long." } }));
    });

    expect(editorBox()).not.toHaveClass("hidden");
    expect(screen.queryByLabelText("Sending your note")).toBeNull();
    await expectDraftKept(view, "Ask Sam about the lens");
    // Focus is back in the editor, ready for the fix.
    await waitFor(() => expect(view.hasFocus()).toBe(true));
  });

  it("names a refused person as their chip does, not as the server could", async () => {
    const { answer, store } = renderOpenForm();
    // The author picked them by this name; they have since left the
    // workspace, so the server can only call them a former member.
    act(() => {
      store.set(pickedMentionNamesAtom, { "user-gone": "ZZ Max Example" });
    });

    answer(fetcherIn("submitting"));
    await act(async () => {
      answer(
        fetcherIn("idle", {
          error: {
            message:
              "Former member can no longer be mentioned here. Remove the mention and send again.",
            additionalData: { refusedUserIds: ["user-gone"] },
          },
        })
      );
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "ZZ Max Example can no longer be mentioned here. Remove the mention and send again."
    );
  });

  it("enables the controls again once the refusal arrives", async () => {
    const { answer } = renderOpenForm();

    answer(fetcherIn("submitting"));
    expect(screen.getByRole("button", { name: "Create note" })).toBeDisabled();
    await act(async () => {
      answer(fetcherIn("idle", { error: { message: "Too long." } }));
    });

    expect(screen.getByRole("button", { name: "Create note" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("hides the last refusal while the corrected comment is sending", async () => {
    const { answer } = renderOpenForm();
    answer(fetcherIn("submitting"));
    await act(async () => {
      answer(fetcherIn("idle", { error: { message: "Too long." } }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Too long.");

    answer(fetcherIn("submitting", { error: { message: "Too long." } }));

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closes once the comment is saved", async () => {
    const { answer, isOpen } = renderOpenForm();

    answer(fetcherIn("submitting"));
    await act(async () => {
      answer(fetcherIn("idle", { error: null, success: true }));
    });

    await waitFor(() => expect(isOpen()).toBe(false));
  });
});

describe("MarkdownNoteForm, when it goes away", () => {
  it("leaves no editor marked open for the next form that shares the flag", () => {
    const editing = atom(true);
    const store = createStore();
    const { unmount } = render(
      <Provider store={store}>
        <MarkdownNoteForm
          fetcher={fetcherIn("idle")}
          editingAtom={editing}
          action="/bookings/b-1/activity"
          formId="LeavingNote"
        />
      </Provider>
    );
    expect(store.get(editing)).toBe(true);

    unmount();

    expect(store.get(editing)).toBe(false);
  });
});

describe("MarkdownNoteForm without mentions, when the server answers", () => {
  /** The form, opened, with no picker, and a way to change its fetcher. */
  function renderOpenForm() {
    const editing = atom(true);
    const store = createStore();
    const view = (fetcher: never) => (
      <Provider store={store}>
        <MarkdownNoteForm
          fetcher={fetcher}
          editingAtom={editing}
          action="/assets/a-1/note"
          formId="PlainNote"
        />
      </Provider>
    );
    const utils = render(view(fetcherIn("idle")));
    return {
      answer: (fetcher: never) => utils.rerender(view(fetcher)),
      isOpen: () => screen.queryByTestId("editor-v2-content") !== null,
    };
  }

  /** Sends the form with what the editor holds. */
  const submit = () => {
    const { form } = screen.getByTestId<HTMLTextAreaElement>("editor-v2-input");
    if (!form) throw new Error("The note field is not in a form");
    fireEvent.submit(form);
  };

  it("keeps the editor open through the save, and on a refusal shows the server's message with the controls enabled", async () => {
    const { answer, isOpen } = renderOpenForm();

    const view = await typeInEditor("A note worth keeping");
    await act(async () => submit());
    expect(isOpen()).toBe(true);

    answer(fetcherIn("submitting"));
    expect(isOpen()).toBe(true);
    await expectDraftKept(view, "A note worth keeping");
    await act(async () => {
      answer(fetcherIn("idle", { error: { message: "Too long." } }));
    });

    expect(isOpen()).toBe(true);
    await expectDraftKept(view, "A note worth keeping");
    expect(screen.getByRole("alert")).toHaveTextContent("Too long.");
    expect(screen.getByRole("button", { name: "Create note" })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("closes once the note is saved", async () => {
    const { answer, isOpen } = renderOpenForm();

    answer(fetcherIn("submitting"));
    await act(async () => {
      answer(fetcherIn("idle", { error: null, note: { id: "n-1" } }));
    });

    await waitFor(() => expect(isOpen()).toBe(false));
  });
});

describe("MarkdownNoteForm, when its own check refuses the text", () => {
  /** The form, opened, holding no text: too short to save. */
  function renderOpenForm({ mentions }: { mentions: boolean }) {
    const editing = atom(true);
    render(
      <Provider store={createStore()}>
        <MarkdownNoteForm
          fetcher={fetcherIn("idle")}
          editingAtom={editing}
          action="/bookings/b-1/activity"
          formId="ShortNote"
          mentionsApi={mentions ? API : undefined}
        />
      </Provider>
    );
  }

  it.each([
    ["with mentions", true],
    ["without mentions", false],
  ])(
    "shows the error and leaves the editor open and editable, %s",
    async (_case, mentions) => {
      renderOpenForm({ mentions });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Create note" }));
      });

      expect(screen.getByText("Content is required")).toBeInTheDocument();
      const editor = screen.getByTestId("editor-v2-content");
      expect(editor.querySelector('[contenteditable="true"]')).not.toBeNull();
      expect(screen.getByRole("button", { name: "Create note" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    }
  );
});
