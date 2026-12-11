/**
 * Tests for the form fields that carry an editor's mentions, read the way
 * the comment action reads them: through the form parser and the schema.
 *
 * @see {@link file://./mention-inputs.tsx}
 */
import { render } from "@testing-library/react";
import { parseFormAny } from "react-zorm";
import { describe, expect, it } from "vitest";
import {
  MarkdownNoteWithMentionsSchema,
  NOTE_MENTIONS_FIELD,
} from "~/components/notes/markdown-note-form";
import { MentionInputs } from "./mention-inputs";

/** Renders a comment form and parses it as the action does. */
function submitted(userIds: string[], disabled = false) {
  const { container } = render(
    <form>
      <textarea name="content" defaultValue="hi @[0] and @[1]" />
      <MentionInputs
        fieldName={NOTE_MENTIONS_FIELD}
        userIds={userIds}
        disabled={disabled}
      />
    </form>
  );
  const form = container.querySelector("form")!;
  return MarkdownNoteWithMentionsSchema.parse(parseFormAny(new FormData(form)));
}

describe("MentionInputs", () => {
  it("submits the ids as one array, in the order of the placeholders", () => {
    expect(submitted(["user-b", "user-a"])).toEqual({
      content: "hi @[0] and @[1]",
      mentions: ["user-b", "user-a"],
    });
  });

  it("submits a person mentioned twice twice, so every placeholder has an id", () => {
    expect(submitted(["user-a", "user-a"]).mentions).toEqual([
      "user-a",
      "user-a",
    ]);
  });

  it("submits no ids for a comment without mentions or a disabled editor", () => {
    expect(submitted([]).mentions).toBeUndefined();
    expect(submitted(["user-a"], true).mentions).toBeUndefined();
  });
});
