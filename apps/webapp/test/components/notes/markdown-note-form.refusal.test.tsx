/**
 * Tests for a refused comment in `MarkdownNoteForm`.
 *
 * Refused by the server, with or without mentions: the editor stays open
 * with the author's text and the server's message, and closes only once the
 * note is saved. With mentions the picker also loads its list again. Refused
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MENTION_CANDIDATES_FIXTURE } from "@helpers/mention-candidates-fixture";
import { clearMentionCandidateCache } from "~/components/editor-v2/hooks/use-mention-menu";
import { MarkdownNoteForm } from "~/components/notes/markdown-note-form";

// why: the form reads the page navigation through `useDisabled`, and no data
// router is mounted here; the fetcher handed to the form drives its state
vi.mock("react-router", async () => ({
  ...(await vi.importActual<typeof import("react-router")>("react-router")),
  useNavigation: () => ({ state: "idle" }),
}));

const API = "/api/bookings/b-1/mention-candidates";

/** A fetcher in a given state, holding a given answer. */
const fetcherIn = (state: "idle" | "submitting", data?: unknown) =>
  ({
    Form: ({ children, ...props }: { children: React.ReactNode }) => (
      <form {...props}>{children}</form>
    ),
    state,
    data,
    submit: vi.fn(),
  }) as never;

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
      answer: (fetcher: never) => utils.rerender(view(fetcher)),
      isOpen: () => screen.queryByTestId("editor-v2-content") !== null,
    };
  }

  it("keeps the editor open with the server's message and loads the list again", async () => {
    const { answer, isOpen } = renderOpenForm();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    answer(fetcherIn("submitting"));
    expect(isOpen()).toBe(true);
    await act(async () => {
      answer(
        fetcherIn("idle", {
          error: {
            message:
              "Sam Example can no longer be mentioned here. Reload to update the list.",
          },
        })
      );
    });

    expect(isOpen()).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Sam Example can no longer be mentioned here."
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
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

  it("closes once the comment is saved", async () => {
    const { answer, isOpen } = renderOpenForm();

    answer(fetcherIn("submitting"));
    await act(async () => {
      answer(fetcherIn("idle", { error: null, success: true }));
    });

    await waitFor(() => expect(isOpen()).toBe(false));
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

  /** Types into the editor's submitted field and sends the form. */
  const submit = (text: string) => {
    const field = document.querySelector<HTMLTextAreaElement>(
      'textarea[name="content"]'
    );
    if (!field) throw new Error("The note field is not rendered");
    fireEvent.change(field, { target: { value: text } });
    fireEvent.submit(field.form as HTMLFormElement);
  };

  it("keeps the editor open through the save, and on a refusal shows the server's message with the controls enabled", async () => {
    const { answer, isOpen } = renderOpenForm();

    await act(async () => submit("A note worth keeping"));
    expect(isOpen()).toBe(true);

    answer(fetcherIn("submitting"));
    expect(isOpen()).toBe(true);
    await act(async () => {
      answer(fetcherIn("idle", { error: { message: "Too long." } }));
    });

    expect(isOpen()).toBe(true);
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
