/**
 * Tests for the editor's "@" mention picker, driven the way a person drives
 * it: text in a real ProseMirror view, then keys.
 *
 * Covers what the picker offers, that the keyboard alone can pick someone,
 * what the chip submits, and what a screen reader is told: the editor owns
 * the list, so its ARIA attributes are asserted on the editor's own element.
 *
 * @see {@link file://./use-mention-menu.ts}
 * @see {@link file://../components/mention-menu.tsx}
 */
import { act, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorState, Selection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MENTION_CANDIDATES_FIXTURE } from "@helpers/mention-candidates-fixture";
import useApiQuery from "~/hooks/use-api-query";
import {
  collectMentionUserIds,
  createEditorSchema,
  serializeMarkdoc,
} from "~/modules/editor-v2/markdoc-utils";
import { mentionOptionId, useMentionMenu } from "./use-mention-menu";
import { MentionMenu } from "../components/mention-menu";

// why: the picker reads its people over the network; each test sets the
// answer, in the shape the route test proves the route emits
vi.mock("~/hooks/use-api-query", () => ({ default: vi.fn() }));

const schema = createEditorSchema();
const CONFIG = {
  api: "/api/bookings/b-1/mention-candidates",
  fieldName: "mentions",
  label: "Note",
};
const [SAM, ZOE] = MENTION_CANDIDATES_FIXTURE.users;

let view: EditorView | null = null;

afterEach(() => {
  view?.destroy();
  view = null;
});

/** An editor holding `text`, caret at the end, with the picker attached. */
function setup(
  text: string,
  {
    loading = false,
    enabled = true,
  }: { loading?: boolean; enabled?: boolean } = {}
) {
  vi.mocked(useApiQuery).mockReturnValue({
    data: loading ? undefined : { error: null, ...MENTION_CANDIDATES_FIXTURE },
    isLoading: loading,
  } as never);

  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const editor = new EditorView(mount, {
    state: EditorState.create({
      doc: schema.node("doc", null, [
        schema.node("paragraph", null, text ? [schema.text(text)] : []),
      ]),
    }),
  });
  view = editor;
  editor.dispatch(
    editor.state.tr.setSelection(Selection.atEnd(editor.state.doc))
  );

  const viewRef = { current: editor };
  const hook = renderHook(() =>
    useMentionMenu(enabled ? CONFIG : undefined, schema, viewRef)
  );
  /** Tells the picker the editor changed, as the editor does on every update. */
  const sync = () =>
    act(() => hook.result.current.updateMention(editor.state, editor));
  /** Presses a key the way ProseMirror hands it to the picker. */
  const press = (key: string) => {
    let handled = false;
    act(() => {
      handled = hook.result.current.handleMentionKeyDown(
        new KeyboardEvent("keydown", { key, cancelable: true })
      );
    });
    return handled;
  };
  sync();
  return { editor, hook, sync, press };
}

describe("useMentionMenu", () => {
  it("opens on @ and offers the people the route sent", () => {
    const { hook } = setup("hi @");

    expect(hook.result.current.mentionState?.active).toBe(true);
    expect(hook.result.current.mentionOptions).toEqual([SAM, ZOE]);
    expect(useApiQuery).toHaveBeenCalledWith({
      api: CONFIG.api,
      enabled: true,
    });
  });

  it("narrows the list as the person types", () => {
    const { hook } = setup("hi @zo");

    expect(hook.result.current.mentionOptions).toEqual([ZOE]);
  });

  it("stays closed without an @ and inside an email address", () => {
    expect(setup("hello").hook.result.current.mentionState).toBeNull();
    view?.destroy();
    expect(setup("sam@example").hook.result.current.mentionState).toBeNull();
  });

  it("does nothing when the editor has no picker", () => {
    const { hook, press } = setup("hi @", { enabled: false });

    expect(hook.result.current.mentionState).toBeNull();
    expect(press("Enter")).toBe(false);
    expect(useApiQuery).toHaveBeenCalledWith({ api: "", enabled: false });
  });

  it("picks a person with the keyboard alone: arrow down, then Enter", () => {
    const { editor, hook, press } = setup("hi @");

    expect(press("ArrowDown")).toBe(true);
    expect(hook.result.current.mentionIndex).toBe(1);
    expect(press("Enter")).toBe(true);

    // The "@" is replaced by one chip that submits Zoe's id as a placeholder.
    expect(collectMentionUserIds(editor.state.doc)).toEqual([ZOE.id]);
    expect(serializeMarkdoc(editor.state.doc, schema).trim()).toBe("hi @[0]");
    // Nothing follows the chip: the person types their own space.
    expect(editor.state.doc.textContent).toBe(`hi @${ZOE.name}`);
    expect(hook.result.current.mentionState).toBeNull();
  });

  it("wraps around with the arrow keys and picks with Tab", () => {
    const { editor, hook, press } = setup("@");

    press("ArrowUp");
    expect(hook.result.current.mentionIndex).toBe(1);
    press("ArrowDown");
    expect(hook.result.current.mentionIndex).toBe(0);
    press("Tab");

    expect(collectMentionUserIds(editor.state.doc)).toEqual([SAM.id]);
  });

  it("replaces the typed query with the chip", () => {
    const { editor, press } = setup("ask @zo");

    press("Enter");

    expect(serializeMarkdoc(editor.state.doc, schema).trim()).toBe("ask @[0]");
  });

  it("closes on Escape and stays closed for that @", () => {
    const { hook, press, sync } = setup("hi @");

    expect(press("Escape")).toBe(true);
    expect(hook.result.current.mentionState).toBeNull();

    sync();
    expect(hook.result.current.mentionState).toBeNull();
    // Enter is the editor's again.
    expect(press("Enter")).toBe(false);
  });

  it("leaves Enter to the editor when nobody matches", () => {
    const { hook, press } = setup("hi @zzz");

    expect(hook.result.current.mentionOptions).toEqual([]);
    expect(press("Enter")).toBe(false);
  });

  it("tells a screen reader the editor has a list, whether it is open, and which person is highlighted", () => {
    const { editor, hook, press } = setup("hi @");
    const { menuId } = hook.result.current;

    expect(editor.dom.getAttribute("role")).toBe("textbox");
    expect(editor.dom.getAttribute("aria-multiline")).toBe("true");
    expect(editor.dom.getAttribute("aria-autocomplete")).toBe("list");
    expect(editor.dom.getAttribute("aria-label")).toBe("Note");
    expect(editor.dom.getAttribute("aria-haspopup")).toBe("listbox");
    expect(editor.dom.getAttribute("aria-expanded")).toBe("true");
    expect(editor.dom.getAttribute("aria-controls")).toBe(menuId);
    expect(editor.dom.getAttribute("aria-activedescendant")).toBe(
      mentionOptionId(menuId, SAM.id)
    );
    expect(hook.result.current.mentionAnnouncement).toBe(
      "2 people. Sam Example, 1 of 2."
    );

    press("ArrowDown");
    expect(editor.dom.getAttribute("aria-activedescendant")).toBe(
      mentionOptionId(menuId, ZOE.id)
    );
    expect(hook.result.current.mentionAnnouncement).toBe(
      "2 people. Zoe Example, 2 of 2."
    );

    press("Escape");
    expect(editor.dom.getAttribute("aria-expanded")).toBe("false");
    expect(editor.dom.hasAttribute("aria-controls")).toBe(false);
    expect(editor.dom.hasAttribute("aria-activedescendant")).toBe(false);
    expect(hook.result.current.mentionAnnouncement).toBe("");
  });

  it("announces that people are loading", () => {
    const { hook } = setup("hi @", { loading: true });

    expect(hook.result.current.mentionAnnouncement).toBe("Loading people.");
  });
});

describe("MentionMenu", () => {
  const state = { active: true, query: "", from: 1, to: 2, left: 10, top: 20 };

  it("is a labelled listbox whose options carry the ids the editor points at", () => {
    render(
      <MentionMenu
        id="menu"
        state={state}
        options={[SAM, ZOE]}
        loading={false}
        selectedIndex={1}
        onSelect={vi.fn()}
        onPick={vi.fn()}
      />
    );

    const list = screen.getByRole("listbox", {
      name: "People you can mention",
    });
    expect(list.id).toBe("menu");
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      SAM.name,
      ZOE.name,
    ]);
    expect(options[1].id).toBe(mentionOptionId("menu", ZOE.id));
    expect(options[0]).toHaveAttribute("aria-selected", "false");
    expect(options[1]).toHaveAttribute("aria-selected", "true");
  });

  it("picks the clicked person", async () => {
    const onPick = vi.fn();
    render(
      <MentionMenu
        id="menu"
        state={state}
        options={[SAM, ZOE]}
        loading={false}
        selectedIndex={0}
        onSelect={vi.fn()}
        onPick={onPick}
      />
    );

    await userEvent.click(screen.getByRole("option", { name: ZOE.name }));

    expect(onPick).toHaveBeenCalledWith(ZOE);
  });

  it("says so when nobody matches, and renders nothing while closed", () => {
    const { rerender } = render(
      <MentionMenu
        id="menu"
        state={state}
        options={[]}
        loading={false}
        selectedIndex={0}
        onSelect={vi.fn()}
        onPick={vi.fn()}
      />
    );
    expect(screen.getByText("No one to mention matches.")).toBeInTheDocument();

    rerender(
      <MentionMenu
        id="menu"
        state={null}
        options={[SAM]}
        loading={false}
        selectedIndex={0}
        onSelect={vi.fn()}
        onPick={vi.fn()}
      />
    );
    expect(document.getElementById("menu")).toBeNull();
  });
});
