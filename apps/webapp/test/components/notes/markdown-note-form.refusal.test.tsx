/**
 * Tests for a comment the server refuses in `MarkdownNoteForm` with mentions:
 * the editor stays open with the author's text and the server's message, and
 * the picker loads its list again. A form without mentions keeps closing at
 * once on submit.
 *
 * @see {@link file://../../../app/components/notes/markdown-note-form.tsx}
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { atom, createStore, Provider } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MENTION_CANDIDATES_FIXTURE } from "@helpers/mention-candidates-fixture";
import { clearMentionCandidateCache } from "~/components/editor-v2/hooks/use-mention-menu";
import { MarkdownNoteForm } from "~/components/notes/markdown-note-form";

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

  it("closes once the comment is saved", async () => {
    const { answer, isOpen } = renderOpenForm();

    answer(fetcherIn("submitting"));
    await act(async () => {
      answer(fetcherIn("idle", { error: null, success: true }));
    });

    await waitFor(() => expect(isOpen()).toBe(false));
  });
});
