/**
 * The editor's "@" mention picker.
 *
 * Typing "@" opens a menu of the people and groups the author may mention
 * here, read from the API route the editor was given. Typing narrows it,
 * across spaces for as long as the typed text still names someone, the
 * arrow keys move through it, Enter or Tab inserts the highlighted entry as a
 * chip, and Escape closes it. The chip is one inline node holding a user id
 * or `role:BASE`; the form submits those next to the text (see
 * `serializeEditorDocument`).
 *
 * Modelled on `use-slash-commands.ts`: the ProseMirror keydown handler reads
 * refs, because it runs outside React's render and must see the menu as it is
 * at that keystroke.
 *
 * The list is loaded when the editor opens, once per editor life, and
 * kept for a minute across editors on the same page, so the list is there by
 * the first "@" and reopening the editor for the next comment loads nothing.
 * When it arrives after the author has typed, the picker reads the text before
 * the caret again, so a full name typed ahead of the list still opens it.
 *
 * For screen readers: the editable area is the editor's one textbox, labelled
 * and marked as suggesting from a list from its first render (see
 * `editorDomAttributes`). While the list is open it also points at the list
 * (`aria-controls`) and at the highlighted person (`aria-activedescendant`),
 * and {@link describeMentionMenu} announces the count and the highlighted
 * person in a live region. A textbox takes no `aria-expanded`.
 *
 * @see {@link file://./use-slash-commands.ts}
 * @see {@link file://../components/mention-menu.tsx}
 * @see {@link file://../mention-helpers.ts}
 */
import type { RefObject } from "react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSetAtom } from "jotai";
import type { Schema } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

import { pickedMentionNamesAtom } from "~/atoms/mention-names";
import {
  collectMentionUserIds,
  MENTION_NODE_NAME,
} from "~/modules/editor-v2/markdoc-utils";
import {
  MAX_MENTIONS_PER_NOTE,
  MENTION_ROLE_PICK_PREFIX,
} from "~/utils/mention-markdoc";
import { candidateCache, candidateListeners } from "../mention-candidate-cache";
import type { CandidateListener } from "../mention-candidate-cache";
import {
  describeMentionMenu,
  mentionMenuEmptyText,
  filterMentionCandidates,
  LEAF_PLACEHOLDER,
  readMentionCandidates,
  readMentionQuery,
} from "../mention-helpers";
import type {
  EditorMentionsConfig,
  MentionCandidate,
  MentionState,
} from "../types";

/** How long loaded people are reused by the next editor on the page. */
const CANDIDATES_FRESH_MS = 60_000;

/**
 * The people and groups a picker route offers, loaded once and reused for
 * {@link CANDIDATES_FRESH_MS}. A refused or failed request (an error status,
 * or no answer) is not kept, so the next editor asks again instead of showing
 * an empty list for a minute.
 *
 * @param api - The picker route
 * @param now - The current time; for tests
 * @returns The people and groups, or {@link MENTION_CANDIDATES_FAILED} when
 *   the route refused or failed
 */
export function loadMentionCandidates(
  api: string,
  now: number = Date.now()
): Promise<MentionCandidate[]> {
  const cached = candidateCache.get(api);
  if (cached && now - cached.loadedAt < CANDIDATES_FRESH_MS) {
    return cached.request;
  }
  const forget = () => {
    if (candidateCache.get(api)?.request === request) {
      candidateCache.delete(api);
    }
  };
  const request: Promise<MentionCandidate[]> = fetch(api, {
    headers: { Accept: "application/json" },
  })
    .then(async (response) => {
      if (response.ok) return readMentionCandidates(await response.json());
      forget();
      return MENTION_CANDIDATES_FAILED;
    })
    .catch(() => {
      forget();
      return MENTION_CANDIDATES_FAILED;
    });
  candidateCache.set(api, { loadedAt: now, request });
  return request;
}

/**
 * The empty list a failed load answers with: the one array, so the menu can
 * tell "could not load" from "no one to mention".
 */
export const MENTION_CANDIDATES_FAILED: MentionCandidate[] = Object.freeze(
  []
) as unknown as MentionCandidate[];

/**
 * Drops a picker route's loaded list and has every open editor using it load
 * it again: after the server refused a mention because the list was out of
 * date.
 *
 * @param api - The picker route
 */
export function forgetMentionCandidates(api: string) {
  candidateCache.delete(api);
  for (const reload of candidateListeners.get(api) ?? []) reload();
}

/** Forgets every loaded list; for tests. */
export function clearMentionCandidateCache() {
  candidateCache.clear();
}

/** A character after a chip that needs no space of its own before it. */
const SPACE_OR_PUNCTUATION = /^[\s\p{P}]/u;

/**
 * Where the menu goes for an "@" at a document position.
 *
 * @param view - The editor
 * @param from - The position of the "@"
 * @returns The place, or null when the position cannot be measured
 */
function measureMenuPosition(
  view: EditorView,
  from: number
): Pick<MentionState, "left" | "top" | "caretTop"> | null {
  try {
    const coords = view.coordsAtPos(from);
    return {
      left: coords.left,
      top: coords.bottom + 6,
      caretTop: coords.top,
    };
  } catch {
    return null;
  }
}

/** The DOM id of one option, for `aria-activedescendant`. */
export function mentionOptionId(menuId: string, userId: string): string {
  return `${menuId}-option-${userId}`;
}

/**
 * Drives the mention picker of one editor.
 *
 * @param config - Where to read who can be mentioned; undefined turns the
 *   picker off, and every returned handler then does nothing
 * @param schema - The editor schema
 * @param viewRef - The editor view
 * @returns The menu state and the handlers the editor wires in
 */
export function useMentionMenu(
  config: EditorMentionsConfig | undefined,
  schema: Schema,
  viewRef: RefObject<EditorView | null>
) {
  const enabled = Boolean(config);
  const menuId = useId();
  const setPickedNames = useSetAtom(pickedMentionNamesAtom);

  const api = config?.api;
  const [loaded, setLoaded] = useState<{
    api: string;
    candidates: MentionCandidate[];
  } | null>(null);
  // Bumped when the list is forgotten, to load it again.
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    if (!api) return;
    const listeners = candidateListeners.get(api) ?? new Set();
    const reload: CandidateListener = ({ dropList } = { dropList: false }) => {
      if (dropList) setLoaded(null);
      setReloads((count) => count + 1);
    };
    listeners.add(reload);
    candidateListeners.set(api, listeners);
    return () => {
      listeners.delete(reload);
    };
  }, [api]);
  useEffect(() => {
    if (!api) return;
    let current = true;
    void loadMentionCandidates(api).then((candidates) => {
      if (current) setLoaded({ api, candidates });
    });
    return () => {
      current = false;
    };
  }, [api, reloads]);
  const isLoading = Boolean(api) && loaded?.api !== api;
  const loadFailed =
    loaded !== null &&
    loaded.api === api &&
    loaded.candidates === MENTION_CANDIDATES_FAILED;
  const candidates = useMemo(
    () => (loaded && loaded.api === api ? loaded.candidates : []),
    [loaded, api]
  );
  const candidateIdsRef = useRef<ReadonlySet<string>>(new Set());
  candidateIdsRef.current = new Set(candidates.map(({ id }) => id));
  // Read by `updateMention`, which runs outside React's render.
  const candidatesRef = useRef<readonly MentionCandidate[]>([]);
  candidatesRef.current = candidates;
  /** Whether a pasted chip for this person may stay a chip here. */
  const canKeepMention = useCallback(
    (userId: string) => candidateIdsRef.current.has(userId),
    []
  );

  const [mentionState, setMentionState] = useState<MentionState | null>(null);
  const mentionStateRef = useRef<MentionState | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionIndexRef = useRef(0);
  const optionsRef = useRef<MentionCandidate[]>([]);
  // Who the comment mentions already, read when the menu opens or moves.
  const [mentionedUserIds, setMentionedUserIds] = useState<string[]>([]);
  // The "@" the person closed the menu on with Escape. It stays closed for
  // that "@" until they type a new one.
  const dismissedFromRef = useRef<number | null>(null);

  /** Closes the menu. State and refs together: see `clearSlash`. */
  const clearMention = useCallback(() => {
    mentionStateRef.current = null;
    mentionIndexRef.current = 0;
    setMentionState(null);
    setMentionIndex(0);
  }, []);

  const updateMention = useCallback(
    (state: EditorState, view: EditorView) => {
      if (!enabled) return;
      const { selection } = state;
      const { $from } = selection;
      // No picker over a selection, or in a code block: a code block holds
      // plain text only, so a chip cannot go there.
      if (!selection.empty || $from.parent.type.spec.code) {
        if (mentionStateRef.current) clearMention();
        return;
      }

      const mentioned = collectMentionUserIds(state.doc);
      // A query that holds a space keeps the menu open only while the menu
      // would still list someone for it: the same filter the list uses.
      const query = readMentionQuery(
        $from.parent.textBetween(
          0,
          $from.parentOffset,
          undefined,
          LEAF_PLACEHOLDER
        ),
        (typed) =>
          filterMentionCandidates({
            candidates: candidatesRef.current,
            query: typed,
            mentionedUserIds: mentioned,
          }).length > 0
      );
      if (query === null) {
        dismissedFromRef.current = null;
        if (mentionStateRef.current) clearMention();
        return;
      }

      const from = selection.from - query.length - 1;
      if (dismissedFromRef.current === from) return;
      dismissedFromRef.current = null;

      const next: MentionState = {
        active: true,
        query,
        from,
        to: selection.from,
        ...(measureMenuPosition(view, from) ?? {
          left: 0,
          top: 0,
          caretTop: 0,
        }),
      };

      // The highlight restarts whenever the query changes the list.
      if (mentionStateRef.current?.query !== query) {
        mentionIndexRef.current = 0;
        setMentionIndex(0);
      }
      mentionStateRef.current = next;
      setMentionState(next);
      setMentionedUserIds(mentioned);
    },
    [clearMention, enabled]
  );

  // The list can arrive, or be loaded again, after the text it is asked
  // about was typed. No editor update follows that, so the text before the
  // caret is read again here: a query that holds a space opens the menu once
  // it names someone. Only in the focused editor, since blur closes the menu.
  useEffect(() => {
    const view = viewRef.current;
    if (view?.hasFocus()) updateMention(view.state, view);
  }, [candidates, updateMention, viewRef]);

  // Rebuilt for a new query, not for a new position: a rebuilt list scrolls
  // back to its highlighted row.
  const openQuery = mentionState?.query;
  const options = useMemo(
    () =>
      openQuery === undefined
        ? []
        : filterMentionCandidates({
            candidates,
            query: openQuery,
            mentionedUserIds,
          }),
    [candidates, openQuery, mentionedUserIds]
  );

  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  // The highlighted row, kept inside the list: a list that reloads at the
  // same query can come back shorter than the row that was highlighted.
  const shownIndex = Math.min(mentionIndex, Math.max(options.length - 1, 0));
  useEffect(() => {
    mentionIndexRef.current = shownIndex;
    if (shownIndex !== mentionIndex) setMentionIndex(shownIndex);
  }, [shownIndex, mentionIndex]);

  const applyMention = useCallback(
    (candidate: MentionCandidate) => {
      const view = viewRef.current;
      const current = mentionStateRef.current;
      const nodeType = schema.nodes[MENTION_NODE_NAME];
      if (!view || !current || !nodeType) return;

      const { state } = view;
      const to = Math.min(state.selection.from, state.doc.content.size);
      // Only replace what is still the "@query" the menu was opened on.
      const typed = state.doc.textBetween(
        current.from,
        to,
        undefined,
        LEAF_PLACEHOLDER
      );
      clearMention();
      if (!typed.startsWith("@")) return;

      setPickedNames((names) => ({ ...names, [candidate.id]: candidate.name }));
      // The chip carries no marks, so it never lands inside inline code.
      const chip = nodeType.create({ id: candidate.id, name: candidate.name });
      const tr = state.tr.replaceWith(current.from, to, chip);
      // One plain space after the chip, so the stored text keeps the mention
      // apart from the next word, unless a space or punctuation already
      // follows it. The caret lands after the space.
      const after = current.from + chip.nodeSize;
      const next = tr.doc.textBetween(
        after,
        Math.min(after + 1, tr.doc.content.size),
        undefined,
        LEAF_PLACEHOLDER
      );
      if (!SPACE_OR_PUNCTUATION.test(next)) tr.insertText(" ", after);
      view.dispatch(tr.scrollIntoView());
      view.focus();
    },
    [clearMention, schema, setPickedNames, viewRef]
  );

  const handleMentionKeyDown = useCallback(
    (event: KeyboardEvent) => {
      const state = mentionStateRef.current;
      if (!state?.active) return false;
      // Keys that confirm or move through an IME composition belong to it.
      if (event.isComposing || event.keyCode === 229) return false;

      if (event.key === "Escape") {
        event.preventDefault();
        dismissedFromRef.current = state.from;
        clearMention();
        return true;
      }

      const list = optionsRef.current;
      if (list.length === 0) return false;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((index) => (index + 1) % list.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((index) => (index - 1 + list.length) % list.length);
        return true;
      }
      if (
        (event.key === "Enter" || event.key === "Tab") &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        event.preventDefault();
        applyMention(list[mentionIndexRef.current] ?? list[0]);
        return true;
      }
      return false;
    },
    [applyMention, clearMention]
  );

  const open = Boolean(mentionState?.active);

  // The menu follows the caret when it moves without an editor update: the
  // page scrolls, an on-screen keyboard opens, or the phone turns.
  useEffect(() => {
    if (!open) return;
    const viewport = window.visualViewport;
    const follow = () => {
      const view = viewRef.current;
      const current = mentionStateRef.current;
      const position =
        view && current && measureMenuPosition(view, current.from);
      if (!position) return;
      mentionStateRef.current = { ...current, ...position };
      setMentionState(mentionStateRef.current);
    };
    // A scroll event does not bubble, so it is caught on its way down. Only a
    // scroll that moves the editor counts, not one of the menu's own list.
    const scrolled = ({ target }: Event) => {
      const dom = viewRef.current?.dom;
      if (dom && target instanceof Node && target.contains(dom)) follow();
    };
    const resized = () => {
      const view = viewRef.current;
      // Part of the window is covered: keep the caret in the part that is not.
      if (view && viewport && viewport.height < window.innerHeight) {
        view.dispatch(view.state.tr.scrollIntoView());
      }
      follow();
    };
    document.addEventListener("scroll", scrolled, true);
    viewport?.addEventListener("resize", resized);
    viewport?.addEventListener("scroll", follow);
    return () => {
      document.removeEventListener("scroll", scrolled, true);
      viewport?.removeEventListener("resize", resized);
      viewport?.removeEventListener("scroll", follow);
    };
  }, [open, viewRef]);

  // A list that failed to load is asked for again each time the menu opens,
  // once per opening, so closing the list and typing "@" again retries.
  useEffect(() => {
    if (open && loadFailed) setReloads((count) => count + 1);
  }, [open, loadFailed]);
  const activeOption = open ? options[shownIndex] ?? options[0] : undefined;
  const activeOptionId = activeOption
    ? mentionOptionId(menuId, activeOption.id)
    : undefined;

  // The editor keeps focus while the list is open, so it points at the list
  // and at the highlighted person instead of moving focus. Its other
  // attributes are set when the editor is created.
  useEffect(() => {
    const dom = viewRef.current?.dom;
    if (!dom || !enabled) return;
    if (open) {
      dom.setAttribute("aria-controls", menuId);
    } else {
      dom.removeAttribute("aria-controls");
    }
    if (activeOptionId) {
      dom.setAttribute("aria-activedescendant", activeOptionId);
    } else {
      dom.removeAttribute("aria-activedescendant");
    }
  }, [activeOptionId, enabled, menuId, open, viewRef]);

  const emptyText = mentionMenuEmptyText({
    loading: isLoading,
    failed: loadFailed,
    offered: candidates.length,
    // Distinct people: two chips for one person count once, as the server
    // counts them.
    atLimit:
      new Set(
        mentionedUserIds.filter(
          (id) => !id.startsWith(MENTION_ROLE_PICK_PREFIX)
        )
      ).size >= MAX_MENTIONS_PER_NOTE,
  });
  const announcement = describeMentionMenu({
    open,
    emptyText,
    options,
    index: shownIndex,
  });

  return {
    menuId,
    mentionState,
    mentionIndex: shownIndex,
    mentionOptions: options,
    mentionEmptyText: emptyText,
    mentionAnnouncement: announcement,
    updateMention,
    applyMention,
    handleMentionKeyDown,
    setMentionIndex,
    clearMention,
    canKeepMention,
  };
}
