/**
 * Tests for the editor's "@" mention picker, driven the way a person drives
 * it: text in a real ProseMirror view, then keys.
 *
 * Covers what the picker offers, that the keyboard alone can pick someone,
 * what the chip submits, how the people are loaded, and what the list adds
 * to the editor for a screen reader while it is open. The attributes the
 * editor has from its first render are covered on the real editor in
 * `test/components/editor-v2/editor-v2.test.tsx`.
 *
 * @see {@link file://./use-mention-menu.ts}
 * @see {@link file://../components/mention-menu.tsx}
 */
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorState, Selection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MENTION_CANDIDATES_FIXTURE } from "@helpers/mention-candidates-fixture";
import {
  collectMentionUserIds,
  createEditorSchema,
  serializeEditorDocument,
} from "~/modules/editor-v2/markdoc-utils";
import { MAX_MENTIONS_PER_NOTE } from "~/utils/mention-markdoc";
import {
  clearMentionCandidateCache,
  forgetMentionCandidates,
  loadMentionCandidates,
  MENTION_CANDIDATES_FAILED,
  mentionOptionId,
  useMentionMenu,
} from "./use-mention-menu";
import { MentionMenu } from "../components/mention-menu";
import { keepMentionCandidatesFor } from "../mention-candidate-cache";
import { ROLE_MENTION_DESCRIPTION } from "../mention-helpers";

const schema = createEditorSchema();
const CONFIG = {
  api: "/api/bookings/b-1/mention-candidates",
  fieldName: "mentions",
};

/** The route's answer, in the shape the route test proves it emits. */
const answer = () =>
  Promise.resolve(
    new Response(
      JSON.stringify({ error: null, ...MENTION_CANDIDATES_FIXTURE }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )
  );

const fetchMock = vi.fn();

beforeEach(() => {
  clearMentionCandidateCache();
  // why: the picker reads its people over the network; each test sets the
  // answer
  fetchMock.mockReset().mockImplementation(answer);
  vi.stubGlobal("fetch", fetchMock);
});

/** The text an editor with mentions submits for a document. */
const submitted = (doc: EditorState["doc"]) =>
  serializeEditorDocument(doc, schema).text.trim();
const [SAM, ZOE] = MENTION_CANDIDATES_FIXTURE.users;
/** The Base users role as the picker lists it. */
const BASE_USERS = {
  ...MENTION_CANDIDATES_FIXTURE.roles[0],
  description: ROLE_MENTION_DESCRIPTION,
};

let view: EditorView | null = null;

afterEach(() => {
  view?.destroy();
  view = null;
  vi.unstubAllGlobals();
});

/** An editor holding `text`, caret at the end, with the picker attached. */
async function setup(
  text: string,
  {
    loading = false,
    enabled = true,
  }: { loading?: boolean; enabled?: boolean } = {}
) {
  if (loading) fetchMock.mockImplementation(() => new Promise(() => {}));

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
  const press = (key: string, init: KeyboardEventInit = {}) => {
    let handled = false;
    act(() => {
      handled = hook.result.current.handleMentionKeyDown(
        new KeyboardEvent("keydown", { key, cancelable: true, ...init })
      );
    });
    return handled;
  };
  // Let the people arrive, as they do between opening the editor and "@".
  await act(async () => {});
  sync();
  return { editor, hook, sync, press };
}

describe("useMentionMenu", () => {
  it("places the open menu again when the visible area resizes or scrolls", async () => {
    // why: happy-dom has no visual viewport and measures nothing
    const viewport = Object.assign(new EventTarget(), {
      height: 397,
      offsetTop: 0,
      pageTop: 0,
    });
    vi.stubGlobal("visualViewport", viewport);
    vi.stubGlobal("innerHeight", 746);
    const { editor, hook, press } = await setup("hi @");
    let caretTop = 0;
    vi.spyOn(editor, "coordsAtPos").mockImplementation(() => ({
      left: 0,
      right: 0,
      top: caretTop,
      bottom: caretTop + 20,
    }));
    const dispatch = vi.spyOn(editor, "dispatch");

    caretTop = 300;
    act(() => void viewport.dispatchEvent(new Event("scroll")));
    expect(hook.result.current.mentionState?.caretTop).toBe(300);
    expect(dispatch).not.toHaveBeenCalled();

    // The keyboard covers part of the window: the caret is kept in view.
    caretTop = 200;
    act(() => void viewport.dispatchEvent(new Event("resize")));
    expect(hook.result.current.mentionState?.caretTop).toBe(200);
    expect(dispatch.mock.calls[0][0].scrolledIntoView).toBe(true);

    // Nothing is covered, as on a desktop: the page is not scrolled.
    dispatch.mockClear();
    viewport.height = 746;
    act(() => void viewport.dispatchEvent(new Event("resize")));
    expect(dispatch).not.toHaveBeenCalled();

    // A closed menu stays closed.
    press("Escape");
    act(() => void viewport.dispatchEvent(new Event("scroll")));
    expect(hook.result.current.mentionState).toBeNull();
  });

  it("follows the caret when what holds the editor scrolls, and nothing else", async () => {
    const { editor, hook, press } = await setup("hi @");
    const page = document.createElement("main");
    const list = document.createElement("ul");
    document.body.append(page, list);
    page.append(editor.dom);
    let caretTop = 300;
    vi.spyOn(editor, "coordsAtPos").mockImplementation(() => ({
      left: 0,
      right: 0,
      top: caretTop,
      bottom: caretTop + 20,
    }));
    const listed = hook.result.current.mentionOptions;

    act(() => void page.dispatchEvent(new Event("scroll")));
    expect(hook.result.current.mentionState?.caretTop).toBe(300);
    // The same list, so one the reader scrolled does not jump back.
    expect(hook.result.current.mentionOptions).toBe(listed);

    // The menu's own list, or any other part of the page, moves no caret.
    caretTop = 200;
    act(() => void list.dispatchEvent(new Event("scroll")));
    expect(hook.result.current.mentionState?.caretTop).toBe(300);

    // A closed menu no longer listens.
    const removed = vi.spyOn(document, "removeEventListener");
    press("Escape");
    expect(removed).toHaveBeenCalledWith("scroll", expect.any(Function), true);
    expect(hook.result.current.mentionState).toBeNull();
    removed.mockRestore();
    page.remove();
    list.remove();
  });

  it("says the list could not be loaded when the route keeps failing", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    const { hook } = await setup("hi @");
    await act(async () => {});

    // The load, then one retry as the menu opened: never a loop.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(hook.result.current.mentionOptions).toEqual([]);
    expect(hook.result.current.mentionEmptyText).toBe(
      "Who you can mention could not be loaded. Close this list and type @ again."
    );
  });

  it("keeps the highlighted row inside a list that reloads shorter", async () => {
    const { hook, press } = await setup("hi @");
    press("ArrowDown");
    press("ArrowDown");
    expect(hook.result.current.mentionIndex).toBe(2);
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: null, users: [SAM], roles: [] }), {
          status: 200,
        })
      )
    );

    act(() => {
      forgetMentionCandidates(CONFIG.api);
    });
    await act(async () => {});

    expect(hook.result.current.mentionOptions).toEqual([SAM]);
    expect(hook.result.current.mentionIndex).toBe(0);
    expect(hook.result.current.mentionAnnouncement).toBe(
      `1 suggestion. ${SAM.name}, 1 of 1.`
    );
  });

  it("counts a person named twice once toward the limit", async () => {
    const mount = document.createElement("div");
    document.body.appendChild(mount);
    const sameTwice = Array.from({ length: MAX_MENTIONS_PER_NOTE }, () =>
      schema.node("mention", { id: "user-1", name: "ZZ One" })
    );
    const editor = new EditorView(mount, {
      state: EditorState.create({
        doc: schema.node("doc", null, [
          schema.node("paragraph", null, [...sameTwice, schema.text(" @zz")]),
        ]),
      }),
    });
    view = editor;
    editor.dispatch(
      editor.state.tr.setSelection(Selection.atEnd(editor.state.doc))
    );
    const hook = renderHook(() =>
      useMentionMenu(CONFIG, schema, { current: editor })
    );
    await act(async () => {});
    act(() => hook.result.current.updateMention(editor.state, editor));

    expect(hook.result.current.mentionEmptyText).toBe("No one matches.");
  });

  it("asks for a failed list again when the menu opens", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    // The editor opens without "@": the first load fails.
    const { editor, hook, sync } = await setup("hi ");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      editor.dispatch(editor.state.tr.insertText("@"));
    });
    sync();
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(hook.result.current.mentionOptions).toEqual([SAM, ZOE, BASE_USERS]);
  });

  it("says there is no one to mention when the route offers nobody", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: null, users: [], roles: [] }), {
        status: 200,
      })
    );
    const { hook } = await setup("hi @");

    expect(hook.result.current.mentionEmptyText).toBe(
      "There is no one you can mention here."
    );
  });

  it("says the comment is at its limit once it names the most people, roles aside", async () => {
    /** An editor whose comment names `people` people and one role. */
    async function withChips(people: number) {
      const mount = document.createElement("div");
      document.body.appendChild(mount);
      const chips = Array.from({ length: people }, (_, i) =>
        schema.node("mention", { id: `user-${i}`, name: `ZZ ${i}` })
      );
      const editor = new EditorView(mount, {
        state: EditorState.create({
          doc: schema.node("doc", null, [
            schema.node("paragraph", null, [
              ...chips,
              schema.node("mention", { id: "role:BASE", name: "Base users" }),
              schema.text(" @zz"),
            ]),
          ]),
        }),
      });
      view = editor;
      editor.dispatch(
        editor.state.tr.setSelection(Selection.atEnd(editor.state.doc))
      );
      const hook = renderHook(() =>
        useMentionMenu(CONFIG, schema, { current: editor })
      );
      await act(async () => {});
      act(() => hook.result.current.updateMention(editor.state, editor));
      return hook;
    }

    const atLimit = await withChips(MAX_MENTIONS_PER_NOTE);
    expect(atLimit.result.current.mentionEmptyText).toBe(
      `A comment can mention up to ${MAX_MENTIONS_PER_NOTE} people.`
    );
    view?.destroy();

    // The role chip does not count toward the limit.
    const belowLimit = await withChips(MAX_MENTIONS_PER_NOTE - 1);
    expect(belowLimit.result.current.mentionEmptyText).toBe("No one matches.");
  });

  it("opens on @ and offers the people the route sent", async () => {
    const { hook } = await setup("hi @");

    expect(hook.result.current.mentionState?.active).toBe(true);
    // The people, then the Base users role as one entry.
    expect(hook.result.current.mentionOptions).toEqual([SAM, ZOE, BASE_USERS]);
    expect(fetchMock).toHaveBeenCalledWith(CONFIG.api, expect.anything());
  });

  it("leaves Enter, arrows and Escape to an IME composition", async () => {
    const { hook, press } = await setup("hi @");

    expect(press("Enter", { isComposing: true })).toBe(false);
    expect(press("ArrowDown", { isComposing: true })).toBe(false);
    expect(press("Escape", { keyCode: 229 })).toBe(false);
    expect(hook.result.current.mentionState?.active).toBe(true);
    expect(hook.result.current.mentionIndex).toBe(0);
  });

  it("loads the people once, when the editor opens, and reuses them for the next editor", async () => {
    await setup("hi");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view?.destroy();

    const { hook } = await setup("@");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hook.result.current.mentionEmptyText).toBe("No one matches.");
    expect(hook.result.current.mentionOptions).toEqual([SAM, ZOE, BASE_USERS]);
  });

  it("loads the people again after a minute", async () => {
    await loadMentionCandidates(CONFIG.api, 0);
    await loadMentionCandidates(CONFIG.api, 59_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await loadMentionCandidates(CONFIG.api, 61_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not keep a refused or failed answer, so the next editor asks again", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "Not allowed" } }), {
        status: 403,
      })
    );

    expect(await loadMentionCandidates(CONFIG.api, 0)).toEqual([]);
    expect(await loadMentionCandidates(CONFIG.api, 1)).toEqual([
      SAM,
      ZOE,
      BASE_USERS,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("loads the list again in an open editor when it is forgotten", async () => {
    const { hook } = await setup("hi");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: null, users: [SAM], roles: [] }), {
          status: 200,
        })
      )
    );

    act(() => {
      forgetMentionCandidates(CONFIG.api);
    });
    // Let the reloaded list arrive.
    await act(() => Promise.resolve());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(hook.result.current.canKeepMention(ZOE.id)).toBe(false);
    expect(hook.result.current.canKeepMention(SAM.id)).toBe(true);
  });

  it("offers an open editor the new list once someone else is signed in", async () => {
    keepMentionCandidatesFor("user-a");
    const { hook } = await setup("hi @");
    expect(hook.result.current.mentionOptions).toEqual([SAM, ZOE, BASE_USERS]);
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );

    // Their first page load in this tab, while the editor stays open.
    act(() => keepMentionCandidatesFor("user-b"));
    // The list of the person before them is gone before theirs arrives.
    expect(hook.result.current.mentionOptions).toEqual([]);

    await act(async () => {
      answer(
        new Response(JSON.stringify({ error: null, users: [ZOE], roles: [] }), {
          status: 200,
        })
      );
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(hook.result.current.mentionOptions).toEqual([ZOE])
    );
  });

  it("asks again next time when the request failed", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));

    // The failed answer is the one marker list, so the menu can say so.
    expect(await loadMentionCandidates(CONFIG.api, 0)).toBe(
      MENTION_CANDIDATES_FAILED
    );
    expect(await loadMentionCandidates(CONFIG.api, 1)).toEqual([
      SAM,
      ZOE,
      BASE_USERS,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("narrows the list as the person types", async () => {
    const { hook } = await setup("hi @zo");

    expect(hook.result.current.mentionOptions).toEqual([ZOE]);
  });

  it("stays open across the space of a full name, keeps narrowing, and picks on Enter", async () => {
    const { editor, hook, press } = await setup("hi @zoe ex");
    const { menuId } = hook.result.current;

    expect(hook.result.current.mentionState?.query).toBe("zoe ex");
    expect(hook.result.current.mentionOptions).toEqual([ZOE]);
    expect(editor.dom.getAttribute("aria-activedescendant")).toBe(
      mentionOptionId(menuId, ZOE.id)
    );
    expect(hook.result.current.mentionAnnouncement).toBe(
      "1 suggestion. Zoe Example, 1 of 1."
    );

    expect(press("Enter")).toBe(true);
    expect(submitted(editor.state.doc)).toBe("hi @[0]");
  });

  describe("when the people arrive after the text was typed", () => {
    /** An editor holding `text`, focused, whose people have not arrived. */
    async function setupBeforeArrival(text: string) {
      let arrive: () => void = () => {};
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            arrive = () => void answer().then(resolve);
          })
      );
      const utils = await setup(text);
      utils.editor.focus();
      return {
        ...utils,
        /** Delivers the route's answer, with no editor update after it. */
        arrive: () =>
          act(async () => {
            arrive();
            await Promise.resolve();
          }),
      };
    }

    it("opens for a full name typed ahead of the list, and picks on Enter", async () => {
      const { editor, hook, press, arrive } =
        await setupBeforeArrival("hi @zoe ex");
      expect(hook.result.current.mentionState).toBeNull();

      await arrive();

      expect(hook.result.current.mentionState?.query).toBe("zoe ex");
      expect(hook.result.current.mentionOptions).toEqual([ZOE]);
      expect(press("Enter")).toBe(true);
      expect(submitted(editor.state.doc)).toBe("hi @[0]");
    });

    it("stays closed for the rest of a sentence", async () => {
      const { hook, press, arrive } = await setupBeforeArrival("hi @zoe is");

      await arrive();

      expect(hook.result.current.mentionState).toBeNull();
      expect(press("Enter")).toBe(false);
    });

    it("stays closed for an @ the person closed with Escape", async () => {
      const { hook, press, arrive } = await setupBeforeArrival("hi @zoe");
      expect(press("Escape")).toBe(true);

      await arrive();

      expect(hook.result.current.mentionState).toBeNull();
    });

    it("stays closed in an editor that does not have focus", async () => {
      const { editor, hook, arrive } = await setupBeforeArrival("hi @zoe ex");
      editor.dom.blur();

      await arrive();

      expect(hook.result.current.mentionState).toBeNull();
    });
  });

  it("closes at the space when the text after @ is the rest of a sentence", async () => {
    const { editor, hook, press } = await setup("hi @zoe is");

    expect(hook.result.current.mentionState).toBeNull();
    expect(editor.dom.hasAttribute("aria-activedescendant")).toBe(false);
    expect(press("Enter")).toBe(false);
  });

  it("stays closed without an @ and inside an email address", async () => {
    expect((await setup("hello")).hook.result.current.mentionState).toBeNull();
    view?.destroy();
    expect(
      (await setup("sam@example")).hook.result.current.mentionState
    ).toBeNull();
  });

  it("does nothing when the editor has no picker", async () => {
    const { hook, press } = await setup("hi @", { enabled: false });

    expect(hook.result.current.mentionState).toBeNull();
    expect(press("Enter")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("picks a person with the keyboard alone: arrow down, then Enter", async () => {
    const { editor, hook, press } = await setup("hi @");

    expect(press("ArrowDown")).toBe(true);
    expect(hook.result.current.mentionIndex).toBe(1);
    expect(press("Enter")).toBe(true);

    // The "@" is replaced by one chip that submits Zoe's id as a placeholder.
    expect(collectMentionUserIds(editor.state.doc)).toEqual([ZOE.id]);
    expect(submitted(editor.state.doc)).toBe("hi @[0]");
    // One plain space follows the chip, and the caret is after it.
    expect(editor.state.doc.textContent).toBe(`hi @${ZOE.name} `);
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
    expect(hook.result.current.mentionState).toBeNull();
  });

  it("picks a role as one chip that submits the role, not its members", async () => {
    const { editor, hook, press } = await setup("ask @bas");

    expect(hook.result.current.mentionOptions).toEqual([BASE_USERS]);
    expect(hook.result.current.mentionAnnouncement).toBe(
      `1 suggestion. Base users, ${ROLE_MENTION_DESCRIPTION}, 1 of 1.`
    );
    press("Enter");

    expect(editor.state.doc.textContent).toBe("ask @Base users ");
    expect(serializeEditorDocument(editor.state.doc, schema)).toEqual({
      text: "ask @[0] \n",
      mentionUserIds: ["role:BASE"],
    });
  });

  it("finds a person by a name the picker does not show", async () => {
    const { hook } = await setup("ping @samuel");

    expect(hook.result.current.mentionOptions).toEqual([SAM]);
  });

  it("stores the space after a chip, so the next word stays apart", async () => {
    const { editor, press } = await setup("ask @");
    press("Enter");

    act(() => {
      editor.dispatch(editor.state.tr.insertText("can you check"));
    });

    expect(submitted(editor.state.doc)).toBe("ask @[0] can you check");
  });

  it.each([
    ["a comma", ", thanks", "ask @[0], thanks"],
    ["a space", " thanks", "ask @[0] thanks"],
  ])(
    "adds no space when %s already follows the chip",
    async (_case, after, expected) => {
      const { editor, press, sync } = await setup("ask @");
      // Text after the "@", then the caret back right after it.
      act(() => {
        editor.dispatch(editor.state.tr.insertText(after));
        editor.dispatch(
          editor.state.tr.setSelection(
            Selection.near(editor.state.doc.resolve(6))
          )
        );
      });
      sync();
      press("Enter");

      expect(submitted(editor.state.doc)).toBe(expected);
    }
  );

  it("wraps around with the arrow keys and picks with Tab", async () => {
    const { editor, hook, press } = await setup("@");

    press("ArrowUp");
    expect(hook.result.current.mentionIndex).toBe(2);
    press("ArrowDown");
    expect(hook.result.current.mentionIndex).toBe(0);
    press("Tab");

    expect(collectMentionUserIds(editor.state.doc)).toEqual([SAM.id]);
  });

  it("replaces the typed query with the chip", async () => {
    const { editor, press } = await setup("ask @zo");

    press("Enter");

    expect(submitted(editor.state.doc)).toBe("ask @[0]");
  });

  it("closes on Escape and stays closed for that @", async () => {
    const { hook, press, sync } = await setup("hi @");

    expect(press("Escape")).toBe(true);
    expect(hook.result.current.mentionState).toBeNull();

    sync();
    expect(hook.result.current.mentionState).toBeNull();
    // Enter is the editor's again.
    expect(press("Enter")).toBe(false);
  });

  it("leaves Enter to the editor when nobody matches", async () => {
    const { hook, press } = await setup("hi @zzz");

    expect(hook.result.current.mentionOptions).toEqual([]);
    expect(press("Enter")).toBe(false);
  });

  it("points the editor at the open list and the highlighted person, and never sets aria-expanded on it", async () => {
    const { editor, hook, press } = await setup("hi @");
    const { menuId } = hook.result.current;

    expect(editor.dom.getAttribute("aria-controls")).toBe(menuId);
    expect(editor.dom.getAttribute("aria-activedescendant")).toBe(
      mentionOptionId(menuId, SAM.id)
    );
    expect(hook.result.current.mentionAnnouncement).toBe(
      "3 suggestions. Sam Example, 1 of 3."
    );

    press("ArrowDown");
    expect(editor.dom.getAttribute("aria-activedescendant")).toBe(
      mentionOptionId(menuId, ZOE.id)
    );
    expect(hook.result.current.mentionAnnouncement).toBe(
      "3 suggestions. Zoe Example, 2 of 3."
    );

    press("Escape");
    expect(editor.dom.hasAttribute("aria-controls")).toBe(false);
    expect(editor.dom.hasAttribute("aria-activedescendant")).toBe(false);
    expect(editor.dom.hasAttribute("aria-expanded")).toBe(false);
    expect(hook.result.current.mentionAnnouncement).toBe("");
  });

  it("announces that people are loading", async () => {
    const { hook } = await setup("hi @", { loading: true });

    expect(hook.result.current.mentionAnnouncement).toBe(
      "Loading who you can mention."
    );
  });
});

describe("MentionMenu", () => {
  const state = {
    active: true,
    query: "",
    from: 1,
    to: 2,
    left: 10,
    top: 20,
    caretTop: 0,
  };

  it("is a labelled listbox whose options carry the ids the editor points at", () => {
    render(
      <MentionMenu
        id="menu"
        state={state}
        options={[SAM, ZOE]}
        emptyText="No one matches."
        selectedIndex={1}
        onSelect={vi.fn()}
        onPick={vi.fn()}
      />
    );

    const list = screen.getByRole("listbox", {
      name: "People and groups you can mention",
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

  it("scrolls the highlighted option into view as it moves", () => {
    const scrolled: string[] = [];
    // why: happy-dom does not lay out, so scrolling is observed, not measured
    const spy = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this.id);
      });
    const props = {
      id: "menu",
      state,
      options: [SAM, ZOE],
      emptyText: "No one matches.",
      onSelect: vi.fn(),
      onPick: vi.fn(),
    };
    const { rerender } = render(<MentionMenu {...props} selectedIndex={0} />);
    rerender(<MentionMenu {...props} selectedIndex={1} />);

    expect(scrolled.at(-1)).toBe(mentionOptionId("menu", ZOE.id));
    spy.mockRestore();
  });

  it("picks the clicked person", async () => {
    const onPick = vi.fn();
    render(
      <MentionMenu
        id="menu"
        state={state}
        options={[SAM, ZOE]}
        emptyText="No one matches."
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
        emptyText="No one matches."
        selectedIndex={0}
        onSelect={vi.fn()}
        onPick={vi.fn()}
      />
    );
    expect(screen.getByText("No one matches.")).toBeInTheDocument();

    rerender(
      <MentionMenu
        id="menu"
        state={null}
        options={[SAM]}
        emptyText="No one matches."
        selectedIndex={0}
        onSelect={vi.fn()}
        onPick={vi.fn()}
      />
    );
    expect(document.getElementById("menu")).toBeNull();
  });
});
