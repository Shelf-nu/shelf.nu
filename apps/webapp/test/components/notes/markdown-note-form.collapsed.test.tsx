/**
 * Tests for the collapsed comment box of `MarkdownNoteForm`: it says how to
 * mention someone where the editor offers mentions, and nowhere else.
 *
 * @see {@link file://../../../app/components/notes/markdown-note-form.tsx}
 */
import { render, screen } from "@testing-library/react";
import { atom } from "jotai";
import { describe, expect, it, vi } from "vitest";
import { MarkdownNoteForm } from "~/components/notes/markdown-note-form";

// why: the form reads the page navigation through `useDisabled`, and no data
// router is mounted here
vi.mock("react-router", async () => ({
  ...(await vi.importActual<typeof import("react-router")>("react-router")),
  useNavigation: () => ({ state: "idle" }),
}));

/** A fetcher that is idle and has never answered. */
const fetcher = {
  Form: ({ children, ...props }: { children: React.ReactNode }) => (
    <form {...props}>{children}</form>
  ),
  state: "idle",
  data: undefined,
  submit: () => {},
} as never;

/** Renders the collapsed form, with or without mentions. */
const renderForm = (mentionsApi?: string) =>
  render(
    <MarkdownNoteForm
      fetcher={fetcher}
      editingAtom={atom(false)}
      action="/bookings/b-1/activity"
      formId="TestNote"
      mentionsApi={mentionsApi}
    />
  );

describe("MarkdownNoteForm collapsed box", () => {
  it("says how to mention someone where mentions are on", () => {
    renderForm("/api/bookings/b-1/mention-candidates");

    expect(
      screen.getByPlaceholderText("Leave a note, type @ to mention someone")
    ).toBeInTheDocument();
  });

  it("stays as it was in an editor without mentions", () => {
    renderForm();

    expect(screen.getByPlaceholderText("Leave a note")).toBeInTheDocument();
  });
});
